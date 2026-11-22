import { randomUUID } from 'node:crypto';

import {
  type ProviderExecutionErrorCategory,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  RequestedRunChannel,
  SessionSnapshotState,
} from '@/core/execution';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import { decodeT3CodeConfig } from '../config';
import {
  decodeT3CodeModelId,
  parseT3CodeRawModelId,
  T3CODE_DEFAULT_THINKING_LEVEL,
} from '../models';
import { toT3InteractionMode, toT3RuntimeMode } from '../permissionModes';
import { T3CodeAuthError, T3CodeConnectionError } from '../rpc/T3CodeAuth';
import { isLocalT3ServerUrl } from '../rpc/T3CodeLocalLauncher';
import type { T3CodeServerService } from '../rpc/T3CodeServerService';
import { getT3CodeConnectionFromConfig } from '../runtime/T3CodeModels';
import type { T3CodeProviderState, T3ModelSelection } from '../types';
import { buildT3CodePrompt } from './buildT3CodePrompt';
import { T3CodeSessionKernel, T3CodeSessionMissingError } from './T3CodeSessionKernel';

function readProviderState(state: Readonly<Record<string, unknown>> | undefined): T3CodeProviderState {
  if (!state) return {};
  return {
    threadId: typeof state.threadId === 'string' ? state.threadId : undefined,
    projectId: typeof state.projectId === 'string' ? state.projectId : undefined,
    serverUrl: typeof state.serverUrl === 'string' ? state.serverUrl : undefined,
    systemInstructionsHash: typeof state.systemInstructionsHash === 'string'
      ? state.systemInstructionsHash
      : undefined,
    nativeConversationContextEstablished: state.nativeConversationContextEstablished === true,
  };
}

function classifyError(error: unknown): {
  category: ProviderExecutionErrorCategory;
  message: string;
  recoverable: boolean;
} {
  if (error instanceof T3CodeSessionMissingError) {
    return {
      category: 'provider-session-missing',
      message: error.message,
      recoverable: false,
    };
  }
  if (error instanceof T3CodeAuthError) {
    return {
      category: 'authentication',
      message: error.message,
      recoverable: false,
    };
  }
  if (error instanceof T3CodeConnectionError) {
    return {
      category: 'transport',
      message: error.message,
      recoverable: true,
    };
  }
  return {
    category: 'provider',
    message: error instanceof Error ? error.message : String(error),
    recoverable: true,
  };
}

export class T3CodeExecutionSession implements ProviderExecutionSession {
  readonly providerId = 't3code' as const;
  readonly sessionInstanceId = randomUUID();

  private readonly host: ProviderRuntimeHost;
  private readonly config: ProviderSessionConfig;
  private readonly serverService: T3CodeServerService;
  private readonly kernel: T3CodeSessionKernel;
  private readonly snapshotState: SessionSnapshotState;

  private activeRun: RequestedRunChannel | null = null;
  private activeAbortController: AbortController | null = null;
  private deliveredSystemInstructionsHash: string | undefined;
  private nativeConversationContextEstablished: boolean;

  constructor(
    host: ProviderRuntimeHost,
    config: ProviderSessionConfig,
    serverService: T3CodeServerService,
  ) {
    this.host = host;
    this.config = config;
    this.serverService = serverService;

    const seedState = readProviderState(config.resumeSeed?.providerState);
    const initialThreadId = config.resumeSeed?.providerSessionId ?? seedState.threadId ?? null;
    this.deliveredSystemInstructionsHash = seedState.systemInstructionsHash;
    this.nativeConversationContextEstablished = Boolean(
      initialThreadId || seedState.nativeConversationContextEstablished,
    );

    const isEphemeral = config.lifecycle === 'ephemeral'
      || config.nativePersistence === 'disabled-if-supported';

    this.kernel = new T3CodeSessionKernel({
      serverService,
      interactionPort: config.interactionPort,
      sessionInstanceId: this.sessionInstanceId,
      threadId: initialThreadId,
      projectId: seedState.projectId ?? null,
      isEphemeral,
    });

    this.snapshotState = new SessionSnapshotState({
      providerId: this.providerId,
      sessionInstanceId: this.sessionInstanceId,
      providerState: config.resumeSeed?.providerState,
      readProviderSessionId: () => this.kernel.getThreadId(),
    });
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.snapshotState.status === 'disposed') {
      throw new Error('Cannot execute on a disposed T3CodeExecutionSession.');
    }
    if (this.activeRun) {
      throw new Error('T3CodeExecutionSession already has an active execution.');
    }

    const runAbortController = new AbortController();
    const run = new RequestedRunChannel({
      sessionInstanceId: this.sessionInstanceId,
      onCancel: () => {
        if (this.activeRun === run) {
          this.snapshotState.setStatus('cancelling');
          runAbortController.abort();
          void this.kernel.cancel();
        }
      },
    });
    run.attachAbortSignal(request.signal);

    this.activeRun = run;
    this.activeAbortController = runAbortController;
    this.snapshotState.setStatus('executing');

    void this.runExecution(run, request, runAbortController.signal);

    return run;
  }

  cancel(): void {
    if (this.activeRun) {
      this.activeRun.cancel();
    }
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.snapshotState.getSnapshot();
  }

  getStatus(): ProviderSessionStatus {
    return this.snapshotState.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.snapshotState.onEvent(listener);
  }

  async dispose(): Promise<void> {
    if (this.snapshotState.status === 'disposed') {
      return;
    }
    if (this.activeRun) {
      this.activeRun.cancel();
      this.activeRun = null;
    }
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.snapshotState.setStatus('disposed');
    await this.kernel.dispose();
    this.snapshotState.clearListeners();
  }

  private resolveModelSelection(request: ProviderExecutionRequest): T3ModelSelection {
    const t3Settings = decodeT3CodeConfig(this.host.config);
    const configuredModel = request.configuration.model
      || this.host.selection.model
      || (t3Settings.visibleModels[0] ? `t3code:${t3Settings.visibleModels[0]}` : '');
    const rawModelId = decodeT3CodeModelId(configuredModel) ?? configuredModel.trim();
    const parsed = parseT3CodeRawModelId(rawModelId);
    if (!parsed) {
      throw new Error(
        'No valid T3 Code model is selected. Discover and select a T3 Code model in Claudian settings first.',
      );
    }

    const explicitReasoning = request.configuration.reasoning;
    const effort = explicitReasoning === null
      ? undefined
      : explicitReasoning !== undefined
        ? explicitReasoning
        : t3Settings.preferredThinkingByModel[rawModelId];
    const optionId = t3Settings.thinkingOptionIdByModel[rawModelId];

    return {
      instanceId: parsed.instanceId,
      model: parsed.model,
      ...(effort && effort !== T3CODE_DEFAULT_THINKING_LEVEL && optionId
        ? { options: [{ id: optionId, value: effort }] }
        : {}),
    };
  }

  private async runExecution(
    run: RequestedRunChannel,
    request: ProviderExecutionRequest,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const t3Settings = decodeT3CodeConfig(this.host.config);
      const connection = getT3CodeConnectionFromConfig(this.host.config);
      if (t3Settings.autoStartLocalServer && isLocalT3ServerUrl(connection.serverUrl)) {
        await this.serverService.ensureLocalServerStarted(connection.serverUrl, signal);
      }
      const modelSelection = this.resolveModelSelection(request);
      const permissionMode = request.configuration.permissionMode ?? this.host.selection.permissionMode;
      const runtimeMode = request.toolPolicy.kind === 'passive'
        ? 'approval-required'
        : toT3RuntimeMode(permissionMode);
      const interactionMode = toT3InteractionMode(permissionMode);

      const prompt = buildT3CodePrompt({
        input: request.input,
        context: request.context,
        conversationHistory: request.conversationHistory,
        systemInstructions: request.configuration.systemInstructions,
        deliveredSystemInstructionsHash: this.deliveredSystemInstructionsHash,
        nativeConversationContextEstablished: this.nativeConversationContextEstablished,
      });

      const result = await this.kernel.runTurn({
        connection,
        workingDirectory: this.config.workingDirectory,
        turnId: run.turnId,
        inputId: request.inputId,
        text: prompt.text,
        attachments: prompt.attachments,
        modelSelection,
        runtimeMode,
        interactionMode,
        passiveOnly: request.toolPolicy.kind === 'passive',
        signal,
        emit: (event) => {
          run.emit(event);
        },
        onThreadReady: ({ threadId, projectId }) => {
          this.deliveredSystemInstructionsHash = prompt.systemInstructionsHash;
          this.nativeConversationContextEstablished = true;
          this.snapshotState.setProviderStateValue('threadId', threadId);
          this.snapshotState.setProviderStateValue('projectId', projectId);
          this.snapshotState.setProviderStateValue('serverUrl', connection.serverUrl);
          this.snapshotState.setProviderStateValue('systemInstructionsHash', prompt.systemInstructionsHash);
          this.snapshotState.setProviderStateValue('nativeConversationContextEstablished', true);
          this.snapshotState.bumpRevision();
          run.emit({
            type: 'session_state_changed',
            snapshot: this.snapshotState.getSnapshot(),
          });
        },
      });

      if (result.status === 'completed') {
        this.deliveredSystemInstructionsHash = prompt.systemInstructionsHash;
        this.nativeConversationContextEstablished = true;
        run.finish({
          type: 'turn_completed',
          reason: 'completed',
          ...(result.nativeUserMessageId ? { nativeUserMessageId: result.nativeUserMessageId } : {}),
        });
      } else if (result.status === 'cancelled' || signal.aborted || run.isCancellationRequested) {
        run.finish({
          type: 'cancelled',
          reason: 'cancelled',
        });
      } else {
        run.finish({
          type: 'execution_error',
          category: 'provider',
          message: result.errorMessage || 'T3 Code execution failed.',
          recoverable: true,
        });
      }
    } catch (error) {
      if (signal.aborted || run.isCancellationRequested) {
        run.finish({ type: 'cancelled', reason: 'cancelled' });
      } else {
        const classified = classifyError(error);
        run.finish({
          type: 'execution_error',
          category: classified.category,
          message: classified.message,
          recoverable: classified.recoverable,
        });
      }
    } finally {
      if (this.activeRun === run) {
        this.activeRun = null;
        this.activeAbortController = null;
      }
      if (this.snapshotState.status !== 'disposed') {
        this.snapshotState.setStatus('idle');
      }
    }
  }
}
