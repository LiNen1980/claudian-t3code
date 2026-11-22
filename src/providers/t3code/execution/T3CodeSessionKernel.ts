import {
  PendingInteractionLedger,
  type ProviderInteractionPort,
  type RequestedRunEvent,
} from '@/core/execution';
import type { ApprovalDecision } from '@/core/types';

import {
  T3CodeHTTPError,
} from '../rpc/T3CodeAuth';
import type { T3CodeServerService } from '../rpc/T3CodeServerService';
import type { T3StreamSubscription } from '../rpc/T3CodeWSClient';
import type {
  T3CodeConnectionConfig,
  T3InteractionMode,
  T3ModelSelection,
  T3OutgoingAttachment,
  T3RuntimeMode,
  T3WireRun,
  T3WireRuntimeRequest,
  T3WireTurnItem,
} from '../types';
import {
  isT3TerminalRunStatus,
  isT3ToolTurnItem,
  T3CodeStreamTranslator,
} from './T3CodeStreamTranslator';

export class T3CodeSessionMissingError extends Error {
  constructor(threadId: string) {
    super(`T3 Code thread ${threadId} was not found.`);
    this.name = 'T3CodeSessionMissingError';
  }
}

export interface T3CodeTurnExecutionParams {
  readonly connection: T3CodeConnectionConfig;
  readonly workingDirectory: string;
  readonly turnId: string;
  readonly inputId?: string;
  readonly text: string;
  readonly attachments: T3OutgoingAttachment[];
  readonly modelSelection: T3ModelSelection;
  readonly runtimeMode: T3RuntimeMode;
  readonly interactionMode: T3InteractionMode;
  readonly passiveOnly: boolean;
  readonly signal: AbortSignal;
  readonly emit: (event: RequestedRunEvent) => void;
  readonly onThreadReady: (info: { threadId: string; projectId: string }) => void;
}

export interface T3CodeTurnResult {
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly errorMessage?: string;
  readonly nativeUserMessageId?: string;
  readonly nativeTurnId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mapApprovalDecisionToT3(decision: ApprovalDecision): string {
  if (typeof decision === 'object' && decision !== null && decision.type === 'select-option') {
    return decision.value;
  }
  switch (decision) {
    case 'allow':
      return 'accept';
    case 'allow-always':
      return 'acceptForSession';
    case 'deny':
      return 'decline';
    case 'cancel':
    default:
      return 'cancel';
  }
}

export class T3CodeSessionKernel {
  private readonly serverService: T3CodeServerService;
  private readonly interactionPort: ProviderInteractionPort;
  private readonly sessionInstanceId: string;
  private readonly interactions: PendingInteractionLedger;
  private readonly isEphemeral: boolean;

  private threadId: string | null;
  private projectId: string | null;
  private lastConnection: T3CodeConnectionConfig | null = null;
  private appliedModelKey: string | null = null;
  private appliedRuntimeMode: T3RuntimeMode | null = null;
  private appliedInteractionMode: T3InteractionMode | null = null;
  private activeSubscription: T3StreamSubscription | null = null;
  private activeRunId: string | null = null;
  private disposed = false;

  constructor(options: {
    serverService: T3CodeServerService;
    interactionPort: ProviderInteractionPort;
    sessionInstanceId: string;
    threadId?: string | null;
    projectId?: string | null;
    isEphemeral?: boolean;
  }) {
    this.serverService = options.serverService;
    this.interactionPort = options.interactionPort;
    this.sessionInstanceId = options.sessionInstanceId;
    this.interactions = new PendingInteractionLedger(options.interactionPort);
    this.threadId = options.threadId ?? null;
    this.projectId = options.projectId ?? null;
    this.isEphemeral = Boolean(options.isEphemeral);
  }

  getThreadId(): string | null {
    return this.threadId;
  }

  getProjectId(): string | null {
    return this.projectId;
  }

  async runTurn(params: T3CodeTurnExecutionParams): Promise<T3CodeTurnResult> {
    if (this.disposed) {
      return { status: 'cancelled' };
    }

    this.lastConnection = params.connection;
    const { threadId, projectId } = await this.ensureThread(params);
    params.onThreadReady({ threadId, projectId });

    await this.syncThreadSettings(params, threadId);

    const messageId = crypto.randomUUID();
    let outgoingAttachments: unknown[] = params.attachments;
    if (params.attachments.length > 0) {
      const persisted = await this.serverService.persistAttachments(
        params.connection,
        {
          threadId,
          messageId,
          attachments: params.attachments,
        },
        params.signal,
      );
      if (Array.isArray(persisted.attachments)) {
        outgoingAttachments = persisted.attachments;
      }
    }

    const translator = new T3CodeStreamTranslator();
    const turnItemsByRequestId = new Map<string, T3WireTurnItem>();
    const runtimeRequestsById = new Map<string, T3WireRuntimeRequest>();
    const handledRequestIds = new Set<string>();
    const hydratedToolItemIds = new Set<string>();
    const pendingHydrations = new Set<Promise<void>>();

    let targetRunId: string | null = null;
    let baselineRunIds = new Set<string>();
    let snapshotReceived = false;
    let lastErrorMessage: string | undefined;

    let resolveTurn: (result: T3CodeTurnResult) => void = () => {};
    let turnSettled = false;
    const turnPromise = new Promise<T3CodeTurnResult>((resolve) => {
      resolveTurn = (result) => {
        if (turnSettled) return;
        turnSettled = true;
        resolve(result);
      };
    });

    const settleWithHydrations = (result: T3CodeTurnResult) => {
      if (pendingHydrations.size === 0) {
        resolveTurn(result);
        return;
      }
      void Promise.allSettled([...pendingHydrations]).then(() => {
        resolveTurn(result);
      });
    };

    const maybeResolveInteraction = (requestId: string) => {
      if (turnSettled || this.disposed) return;
      const runtimeReq = runtimeRequestsById.get(requestId);
      const turnItem = turnItemsByRequestId.get(requestId);
      if (!runtimeReq) return;

      if (runtimeReq.status !== 'pending' || runtimeReq.responseCapability?.type === 'not_resumable') {
        if (this.interactions.has(requestId)) {
          this.interactions.abort(requestId, 'resolved');
        }
        return;
      }

      if (!turnItem || handledRequestIds.has(requestId)) {
        return;
      }
      if (targetRunId && turnItem.runId && turnItem.runId !== targetRunId) {
        return;
      }

      handledRequestIds.add(requestId);

      // Passive-only auxiliary runs (e.g. title generation) deny interactive tool requests immediately.
      if (params.passiveOnly && turnItem.type === 'approval_request') {
        void this.serverService.dispatchCommand(params.connection, {
          type: 'runtime-request.respond',
          commandId: crypto.randomUUID(),
          threadId,
          requestId,
          decision: 'decline',
        }).catch(() => {});
        return;
      }

      // In YOLO / full-access mode, auto-approve any residual approval prompts without blocking the user.
      if (params.runtimeMode === 'full-access' && turnItem.type === 'approval_request') {
        void this.serverService.dispatchCommand(params.connection, {
          type: 'runtime-request.respond',
          commandId: crypto.randomUUID(),
          threadId,
          requestId,
          decision: 'accept',
        }).catch(() => {});
        return;
      }

      const pending = this.interactions.begin(requestId, params.signal);
      if (!pending || pending.signal.aborted) {
        return;
      }

      if (turnItem.type === 'approval_request') {
        const description = turnItem.prompt
          || turnItem.title
          || `Approve ${turnItem.requestKind || 'action'} in T3 Code`;
        const decisionOptions = Array.isArray(turnItem.options)
          ? turnItem.options.map(option => ({
            label: option.label,
            description: option.warning,
            value: option.decision,
          }))
          : undefined;

        void this.interactionPort.requestApproval({
          kind: 'approval',
          interactionId: requestId,
          sessionInstanceId: this.sessionInstanceId,
          turnId: params.turnId,
          toolName: turnItem.appName || turnItem.requestKind || 'T3CodeAction',
          input: {
            requestKind: turnItem.requestKind,
            prompt: turnItem.prompt,
          },
          description,
          ...(decisionOptions && decisionOptions.length > 0 ? { decisionOptions } : {}),
        }, pending.signal).then(async (response) => {
          if (this.interactions.isStaleResponse(pending, response)) {
            return;
          }
          this.interactions.release(pending);
          await this.serverService.dispatchCommand(params.connection, {
            type: 'runtime-request.respond',
            commandId: crypto.randomUUID(),
            threadId,
            requestId,
            decision: mapApprovalDecisionToT3(response.decision),
          });
        }).catch(() => {
          this.interactions.settle(pending, 'cancelled');
        });
        return;
      }

      if (turnItem.type === 'user_input_request') {
        void this.interactionPort.askUserQuestion({
          kind: 'question',
          interactionId: requestId,
          sessionInstanceId: this.sessionInstanceId,
          turnId: params.turnId,
          input: {
            questions: turnItem.questions ?? [],
          },
        }, pending.signal).then(async (response) => {
          if (this.interactions.isStaleResponse(pending, response)) {
            return;
          }
          this.interactions.release(pending);
          if (!response.answers) {
            await this.serverService.dispatchCommand(params.connection, {
              type: 'thread.user-input.dismiss',
              commandId: crypto.randomUUID(),
              threadId,
              requestId,
            });
            return;
          }
          await this.serverService.dispatchCommand(params.connection, {
            type: 'runtime-request.respond',
            commandId: crypto.randomUUID(),
            threadId,
            requestId,
            answers: response.answers,
          });
        }).catch(() => {
          this.interactions.settle(pending, 'cancelled');
        });
      }
    };

    const handleTurnItem = (item: T3WireTurnItem) => {
      if (item.requestId && (item.type === 'approval_request' || item.type === 'user_input_request')) {
        turnItemsByRequestId.set(item.requestId, item);
        maybeResolveInteraction(item.requestId);
        return;
      }

      if (!targetRunId || item.runId !== targetRunId) {
        return;
      }

      if (item.type === 'error' && item.failure?.message) {
        lastErrorMessage = item.failure.message;
        return;
      }

      if (
        isT3ToolTurnItem(item)
        && item.outputOmitted
        && (item.status === 'completed' || item.status === 'failed' || item.status === 'error')
        && !hydratedToolItemIds.has(item.id)
      ) {
        hydratedToolItemIds.add(item.id);
        const hydration = this.serverService.getTurnItem(
          params.connection,
          { threadId, itemId: item.id, revision: item.updatedAt },
          params.signal,
        ).then((fullItem) => {
          const targetItem = fullItem ?? item;
          for (const ev of translator.translateTurnItem(targetItem)) {
            params.emit(ev);
          }
        }).catch(() => {
          for (const ev of translator.translateTurnItem(item)) {
            params.emit(ev);
          }
        }).finally(() => {
          pendingHydrations.delete(hydration);
        });
        pendingHydrations.add(hydration);
        return;
      }

      for (const ev of translator.translateTurnItem(item)) {
        params.emit(ev);
      }
    };

    const handleRun = (run: T3WireRun) => {
      if (!targetRunId) {
        if (run.userMessageId === messageId || (snapshotReceived && !baselineRunIds.has(run.id))) {
          targetRunId = run.id;
          this.activeRunId = run.id;
          params.emit({
            type: 'turn_started',
            accepted: true,
            nativeUserMessageId: messageId,
            nativeTurnId: run.id,
          });
        } else {
          return;
        }
      }

      if (run.id !== targetRunId) {
        return;
      }

      if (isT3TerminalRunStatus(run.status)) {
        if (run.status === 'completed') {
          settleWithHydrations({
            status: 'completed',
            nativeUserMessageId: messageId,
            nativeTurnId: run.id,
          });
        } else if (run.status === 'interrupted' || run.status === 'cancelled') {
          settleWithHydrations({
            status: 'cancelled',
            nativeUserMessageId: messageId,
            nativeTurnId: run.id,
          });
        } else {
          settleWithHydrations({
            status: 'failed',
            errorMessage: lastErrorMessage || `T3 Code run ended with status "${run.status}".`,
            nativeUserMessageId: messageId,
            nativeTurnId: run.id,
          });
        }
      }
    };

    const handleStreamItem = (raw: Record<string, unknown>) => {
      if (turnSettled || this.disposed) return;

      if (raw.kind === 'snapshot' && isRecord(raw.projection)) {
        const projection = raw.projection;
        if (!snapshotReceived) {
          snapshotReceived = true;
          const runs = Array.isArray(projection.runs) ? projection.runs as T3WireRun[] : [];
          baselineRunIds = new Set(runs.map(run => run.id));
        }
        return;
      }

      if (raw.kind !== 'event' || !isRecord(raw.event)) {
        return;
      }

      const eventType = typeof raw.event.type === 'string' ? raw.event.type : '';
      const payload = isRecord(raw.event.payload) ? raw.event.payload : null;
      if (!payload) return;

      if (eventType === 'run.created' || eventType === 'run.updated') {
        const run = (isRecord(payload.run) ? payload.run : payload) as unknown as T3WireRun;
        if (typeof run.id === 'string' && typeof run.status === 'string') {
          handleRun(run);
        }
        return;
      }

      if (eventType === 'turn-item.updated') {
        const item = (isRecord(payload.item) ? payload.item : payload) as unknown as T3WireTurnItem;
        if (typeof item.id === 'string' && typeof item.type === 'string') {
          handleTurnItem(item);
        }
        return;
      }

      if (eventType === 'message.updated') {
        const msg = (isRecord(payload.message) ? payload.message : payload) as {
          id?: string;
          role?: string;
          text?: string;
          runId?: string | null;
          streaming?: boolean;
        };
        if (typeof msg.id === 'string' && (!targetRunId || msg.runId === targetRunId)) {
          for (const ev of translator.translateMessageUpdate({
            id: msg.id,
            role: msg.role,
            text: msg.text,
            streaming: msg.streaming,
          })) {
            params.emit(ev);
          }
        }
        return;
      }

      if (eventType === 'runtime-request.updated') {
        const runtimeReq = (
          isRecord(payload.runtimeRequest) ? payload.runtimeRequest : payload
        ) as unknown as T3WireRuntimeRequest;
        if (typeof runtimeReq.id === 'string' && typeof runtimeReq.status === 'string') {
          runtimeRequestsById.set(runtimeReq.id, runtimeReq);
          maybeResolveInteraction(runtimeReq.id);
        }
      }
    };

    const subscription = await this.serverService.subscribeThread(
      params.connection,
      { threadId },
      handleStreamItem,
      params.signal,
    );
    this.activeSubscription = subscription;

    const onAbort = () => {
      void this.interruptActiveRun(params.connection, threadId, targetRunId);
      resolveTurn({ status: 'cancelled', nativeUserMessageId: messageId, nativeTurnId: targetRunId ?? undefined });
    };
    params.signal.addEventListener('abort', onAbort, { once: true });

    subscription.done.then(
      () => {
        if (!turnSettled) {
          resolveTurn({
            status: 'failed',
            errorMessage: 'T3 Code thread stream closed before the turn completed.',
          });
        }
      },
      (error: unknown) => {
        if (!turnSettled) {
          resolveTurn({
            status: 'failed',
            errorMessage: error instanceof Error ? error.message : 'T3 Code thread stream failed.',
          });
        }
      },
    );

    try {
      await this.serverService.dispatchCommand(
        params.connection,
        {
          type: 'message.dispatch',
          commandId: crypto.randomUUID(),
          threadId,
          messageId,
          text: params.text,
          attachments: outgoingAttachments,
          createdBy: 'user',
          creationSource: 'web',
          deliveryIntent: 'auto',
          dispatchMode: { type: 'start_immediately' },
          modelSelection: params.modelSelection,
        },
        { signal: params.signal, timeoutMs: 120_000 },
      );

      params.emit({
        type: 'user_message_started',
        ...(params.inputId ? { inputId: params.inputId } : {}),
        content: params.text,
        nativeUserMessageId: messageId,
      });

      return await turnPromise;
    } finally {
      params.signal.removeEventListener('abort', onAbort);
      this.interactions.dismissAll('resolved');
      this.activeRunId = null;
      if (this.activeSubscription === subscription) {
        this.activeSubscription = null;
      }
      subscription.close();
    }
  }

  async cancel(): Promise<void> {
    this.interactions.dismissAll('cancelled');
    if (this.lastConnection && this.threadId && this.activeRunId) {
      await this.interruptActiveRun(this.lastConnection, this.threadId, this.activeRunId);
    }
    this.activeSubscription?.close();
    this.activeSubscription = null;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.interactions.dismissAll('session-disposed');
    this.activeSubscription?.close();
    this.activeSubscription = null;

    if (this.isEphemeral && this.lastConnection && this.threadId) {
      const conn = this.lastConnection;
      const tid = this.threadId;
      this.threadId = null;
      try {
        await this.serverService.dispatchCommand(conn, {
          type: 'thread.delete',
          commandId: crypto.randomUUID(),
          threadId: tid,
        });
      } catch {
        // Best-effort cleanup for ephemeral threads.
      }
    }
  }

  private async ensureThread(
    params: T3CodeTurnExecutionParams,
  ): Promise<{ threadId: string; projectId: string }> {
    if (this.threadId) {
      if (!this.projectId) {
        try {
          const snapshot = await this.serverService.getThreadBounded(
            params.connection,
            this.threadId,
            params.signal,
          );
          this.projectId = snapshot.projection.thread.projectId;
        } catch (error) {
          if (error instanceof T3CodeHTTPError && error.status === 404) {
            throw new T3CodeSessionMissingError(this.threadId);
          }
          throw error;
        }
      }
      return {
        threadId: this.threadId,
        projectId: this.projectId,
      };
    }

    const projectId = await this.serverService.ensureProjectForWorkspace(
      params.connection,
      params.workingDirectory,
      params.signal,
    );
    const threadId = crypto.randomUUID();

    await this.serverService.dispatchCommand(
      params.connection,
      {
        type: 'thread.create',
        commandId: crypto.randomUUID(),
        threadId,
        projectId,
        title: 'Claudian Chat',
        modelSelection: params.modelSelection,
        runtimeMode: params.runtimeMode,
        interactionMode: params.interactionMode,
        branch: null,
        worktreePath: null,
        createdBy: 'user',
        creationSource: 'web',
      },
      { signal: params.signal },
    );

    this.threadId = threadId;
    this.projectId = projectId;
    this.appliedModelKey = JSON.stringify(params.modelSelection);
    this.appliedRuntimeMode = params.runtimeMode;
    this.appliedInteractionMode = params.interactionMode;

    return { threadId, projectId };
  }

  private async syncThreadSettings(
    params: T3CodeTurnExecutionParams,
    threadId: string,
  ): Promise<void> {
    const nextModelKey = JSON.stringify(params.modelSelection);
    if (this.appliedModelKey !== nextModelKey) {
      await this.serverService.dispatchCommand(
        params.connection,
        {
          type: 'thread.model-selection.set',
          commandId: crypto.randomUUID(),
          threadId,
          modelSelection: params.modelSelection,
        },
        { signal: params.signal },
      );
      this.appliedModelKey = nextModelKey;
    }

    if (this.appliedRuntimeMode !== params.runtimeMode) {
      await this.serverService.dispatchCommand(
        params.connection,
        {
          type: 'thread.runtime-mode.set',
          commandId: crypto.randomUUID(),
          threadId,
          runtimeMode: params.runtimeMode,
        },
        { signal: params.signal },
      );
      this.appliedRuntimeMode = params.runtimeMode;
    }

    if (this.appliedInteractionMode !== params.interactionMode) {
      await this.serverService.dispatchCommand(
        params.connection,
        {
          type: 'thread.interaction-mode.set',
          commandId: crypto.randomUUID(),
          threadId,
          interactionMode: params.interactionMode,
        },
        { signal: params.signal },
      );
      this.appliedInteractionMode = params.interactionMode;
    }
  }

  private async interruptActiveRun(
    connection: T3CodeConnectionConfig,
    threadId: string,
    runId: string | null,
  ): Promise<void> {
    if (!runId) return;
    try {
      await this.serverService.dispatchCommand(connection, {
        type: 'run.interrupt',
        commandId: crypto.randomUUID(),
        threadId,
        runId,
        holdQueue: true,
      });
    } catch {
      // Ignore interrupt failures during cancellation.
    }
  }
}
