import { testDate } from '@test/helpers/testClock';

import type {
  ProviderExecutionEvent,
  ProviderInteractionPort,
} from '@/core/execution';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { T3CodeExecutionSession } from '@/providers/t3code/execution/T3CodeExecutionSession';
import { T3CodeConversationHistoryService } from '@/providers/t3code/history/T3CodeConversationHistoryService';
import { exchangeT3PairingCode } from '@/providers/t3code/rpc/T3CodeAuth';
import { T3CodeServerService } from '@/providers/t3code/rpc/T3CodeServerService';
import type { T3WebSocketLike } from '@/providers/t3code/rpc/T3CodeWSClient';
import { getT3CodeConnectionFromConfig } from '@/providers/t3code/runtime/T3CodeModels';

interface RecordedCommand {
  type: string;
  [key: string]: unknown;
}

class FakeT3Backend {
  readonly commands: RecordedCommand[] = [];
  readonly projects: Array<{ id: string; title: string; workspaceRoot: string }> = [];
  private activeSubscribers = new Map<string, (frame: Record<string, unknown>) => void>();
  private runCounter = 0;

  createFetcher(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/t3/environment')) {
        return new Response(JSON.stringify({
          environmentId: 'env-1',
          label: 'Fake Local T3',
          orchestrationProtocolVersion: 2,
        }), { status: 200 });
      }
      if (url.endsWith('/api/orchestration/shell')) {
        return new Response(JSON.stringify({
          projects: this.projects,
          threads: [],
        }), { status: 200 });
      }
      if (url.endsWith('/api/projects/mutate')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          projectId: string;
          title: string;
          workspaceRoot: string;
        };
        this.projects.push({
          id: body.projectId,
          title: body.title,
          workspaceRoot: body.workspaceRoot,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/auth/websocket-ticket')) {
        return new Response(JSON.stringify({ ticket: 'ws-ticket-1' }), { status: 200 });
      }
      if (url.includes('/api/orchestration/threads/') && url.includes('/bounded')) {
        const threadId = url.split('/threads/')[1].split('/')[0];
        return new Response(JSON.stringify({
          snapshotSequence: 10,
          hasMoreHistory: false,
          projection: {
            thread: { id: threadId, projectId: this.projects[0]?.id ?? 'proj-1' },
            messages: [],
            runs: [],
            turnItems: [
              { id: 'h-1', type: 'user_message', status: 'completed', ordinal: 1, runId: 'run-1', text: 'First question' },
              { id: 'h-2', type: 'assistant_message', status: 'completed', ordinal: 2, runId: 'run-1', text: 'First answer' },
            ],
          },
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
  }

  createSocketFactory() {
    return (): T3WebSocketLike => {
      const socket: T3WebSocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (data: string) => {
          const frame = JSON.parse(data) as Record<string, unknown>;
          if (frame._tag !== 'Request') return;

          const requestId = String(frame.id);
          const tag = String(frame.tag);
          const payload = (frame.payload ?? {}) as Record<string, unknown>;

          if (tag === 'orchestration.subscribeThread') {
            const threadId = String(payload.threadId);
            this.activeSubscribers.set(threadId, (eventFrame) => {
              socket.onmessage?.({
                data: JSON.stringify({
                  _tag: 'Chunk',
                  requestId,
                  values: [eventFrame],
                }),
              });
            });
            queueMicrotask(() => {
              this.activeSubscribers.get(threadId)?.({
                kind: 'snapshot',
                snapshotSequence: 1,
                projection: {
                  thread: { id: threadId, projectId: 'proj-1' },
                  messages: [],
                  runs: [],
                },
              });
            });
            return;
          }

          if (tag === 'orchestration.dispatchCommand') {
            const cmd = payload as RecordedCommand;
            this.commands.push(cmd);
            queueMicrotask(() => {
              socket.onmessage?.({
                data: JSON.stringify({
                  _tag: 'Exit',
                  requestId,
                  exit: { _tag: 'Success', value: { sequence: this.commands.length } },
                }),
              });

              if (cmd.type === 'message.dispatch') {
                this.simulateTurn(String(cmd.threadId), String(cmd.messageId), cmd.modelSelection as { instanceId: string; model: string });
              }
            });
            return;
          }

          queueMicrotask(() => {
            socket.onmessage?.({
              data: JSON.stringify({
                _tag: 'Exit',
                requestId,
                exit: { _tag: 'Success', value: {} },
              }),
            });
          });
        },
        close: () => {},
      };

      queueMicrotask(() => {
        socket.onopen?.({});
      });
      return socket;
    };
  }

  private simulateTurn(
    threadId: string,
    messageId: string,
    modelSelection: { instanceId: string; model: string },
  ): void {
    const emit = this.activeSubscribers.get(threadId);
    if (!emit) return;
    const runId = `run-${++this.runCounter}`;

    emit({
      kind: 'event',
      sequence: 2,
      event: {
        type: 'run.created',
        payload: { id: runId, status: 'running', ordinal: this.runCounter, userMessageId: messageId },
      },
    });
    emit({
      kind: 'event',
      sequence: 3,
      event: {
        type: 'turn-item.updated',
        payload: {
          id: `reason-${runId}`,
          type: 'reasoning',
          status: 'completed',
          ordinal: 1,
          runId,
          text: `Using ${modelSelection.instanceId}`,
        },
      },
    });
    emit({
      kind: 'event',
      sequence: 4,
      event: {
        type: 'turn-item.updated',
        payload: {
          id: `msg-${runId}`,
          type: 'assistant_message',
          status: 'running',
          ordinal: 2,
          runId,
          messageId: `assistant-${runId}`,
          text: 'Hello ',
          streaming: true,
        },
      },
    });
    emit({
      kind: 'event',
      sequence: 5,
      event: {
        type: 'turn-item.updated',
        payload: {
          id: `msg-${runId}`,
          type: 'assistant_message',
          status: 'completed',
          ordinal: 2,
          runId,
          messageId: `assistant-${runId}`,
          text: `Hello from ${modelSelection.instanceId}/${modelSelection.model}`,
          streaming: false,
        },
      },
    });
    emit({
      kind: 'event',
      sequence: 6,
      event: {
        type: 'run.updated',
        payload: { id: runId, status: 'completed', ordinal: this.runCounter, userMessageId: messageId },
      },
    });
  }
}

function createStubHost(config: Record<string, unknown>): ProviderRuntimeHost {
  return {
    config,
    selection: {
      model: 't3code:antigravity/gemini-2.5-pro',
      permissionMode: 'normal',
    },
    providerSelection: {},
    savedSelection: {},
    environmentText: '',
    locale: 'en',
    clientVersion: '1.0.0',
    workingDirectory: '/tmp/test-vault',
    storage: {} as ProviderRuntimeHost['storage'],
    sessionToolEndpoint: null,
    resolveCliPath: () => null,
    notifyChatOptionsChanged: () => {},
    updateConfig: async () => false,
  } as unknown as ProviderRuntimeHost;
}

const noopInteractionPort: ProviderInteractionPort = {
  requestApproval: async (req) => ({ interactionId: req.interactionId, decision: 'allow' }),
  askUserQuestion: async (req) => ({ interactionId: req.interactionId, answers: {} }),
  dismissInteraction: () => {},
};

async function collectEvents(events: AsyncIterable<ProviderExecutionEvent>): Promise<ProviderExecutionEvent[]> {
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

async function verifyProof(
  proof: string | null,
  key: CryptoKey,
  method: string,
  url: URL,
  accessToken?: string,
): Promise<void> {
  expect(proof).toBeTruthy();
  const [header, payload, signature] = proof!.split('.');
  const metadata = JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, unknown>;
  const publicKey = await crypto.subtle.exportKey('jwk', key);
  expect(metadata).toEqual({
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: { kty: publicKey.kty, crv: publicKey.crv, x: publicKey.x, y: publicKey.y },
  });
  expect(await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    Uint8Array.from(Buffer.from(signature, 'base64url')),
    new TextEncoder().encode(`${header}.${payload}`),
  )).toBe(true);
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, unknown>;
  expect(claims.htm).toBe(method);
  expect(claims.htu).toBe(`${url.origin}${url.pathname}`);
  expect(claims.ath).toBe(accessToken ? Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accessToken)),
  ).toString('base64url') : undefined);
}

describe('T3CodeExecutionSession & History integration', () => {
  it.each([false, true])('resumes the same thread, switches models, and restores history (renewable: %s)', async (renewable) => {
    const backend = new FakeT3Backend();
    const hostConfig: Record<string, unknown> = {
      enabled: true,
      serverUrl: 'http://127.0.0.1:3773',
      accessToken: 'tok-valid',
      tokenExpiresAt: Date.now() + 60_000,
      environmentId: 'env-1',
      visibleModels: ['antigravity/gemini-2.5-pro', 'opencode/deepseek-chat'],
      thinkingOptionIdByModel: { 'antigravity/gemini-2.5-pro': 'reasoningEffort' },
    };

    const readConnection = () => getT3CodeConnectionFromConfig(hostConfig);
    const http = backend.createFetcher();
    const socket = backend.createSocketFactory();
    const key = renewable
      ? await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
      : undefined;
    let renewals = 0;
    const exchanges: URLSearchParams[] = [];
    const socketUrls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (!key) return http(input, init);
      if (url.pathname === '/.well-known/t3/environment') {
        return Response.json({
          environmentId: 'env-1',
          label: 'Fake Local T3',
          orchestrationProtocolVersion: 2,
          capabilities: { accessTokenRenewal: true },
        });
      }
      const headers = new Headers(init?.headers);
      if (url.pathname === '/oauth/token') {
        await verifyProof(headers.get('DPoP'), key.publicKey, 'POST', url);
        const form = new URLSearchParams(String(init?.body));
        exchanges.push(form);
        if (form.get('subject_token') === 'pair-code') {
          return Response.json({ token_type: 'DPoP', access_token: 'device-token', expires_in: 3600 });
        }
        renewals++;
        return Response.json({ token_type: 'DPoP', access_token: 'renewed-token', expires_in: 3600 });
      }
      const token = renewals ? 'renewed-token' : 'device-token';
      expect(headers.get('Authorization')).toBe(`DPoP ${token}`);
      await verifyProof(headers.get('DPoP'), key.publicKey, init?.method ?? 'GET', url, token);
      if (url.pathname === '/api/auth/websocket-ticket/rpc') {
        return Response.json({ ticket: 'proof-bound-ticket' });
      }
      return http(input, init);
    };
    if (key) {
      const paired = await exchangeT3PairingCode('pair-code', {
        fallbackServerUrl: readConnection().serverUrl,
        fetcher,
        getDeviceKey: async () => key,
      });
      Object.assign(hostConfig, paired);
    }
    const serverService = new T3CodeServerService({
      fetcher,
      createSocket: (url) => {
        socketUrls.push(url);
        return socket();
      },
      getDeviceKey: async () => key,
      sessionStore: {
        read: readConnection,
        replace: async (previous, renewed) => {
          if (readConnection().accessToken !== previous.accessToken) return false;
          Object.assign(hostConfig, renewed);
          return true;
        },
      },
    });

    const session = new T3CodeExecutionSession(
      createStubHost(hostConfig),
      {
        lifecycle: 'persistent',
        nativePersistence: 'enabled',
        workingDirectory: '/tmp/test-vault',
        interactionPort: noopInteractionPort,
      },
      serverService,
    );

    // Turn 1: Antigravity Gemini
    const run1 = session.execute({
      input: [{ type: 'text', text: 'First turn' }],
      configuration: {
        systemInstructions: { kind: 'main-agent', instructions: 'Vault helper' },
        model: 't3code:antigravity/gemini-2.5-pro',
        reasoning: 'high',
        permissionMode: 'normal',
      },
      toolPolicy: { kind: 'provider-default' },
      signal: new AbortController().signal,
    });
    const events1 = await collectEvents(run1.events);

    expect(backend.projects).toHaveLength(1);
    expect(backend.projects[0].workspaceRoot).toBe('/tmp/test-vault');
    const threadId = session.getSnapshot().providerSessionId;
    expect(threadId).toBeTruthy();
    expect(events1.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe(
      'Hello from antigravity/gemini-2.5-pro',
    );
    expect(events1.at(-1)?.type).toBe('turn_completed');

    // The access token can expire while Obsidian is closed. The pairing is still renewable.
    if (key) hostConfig.tokenExpiresAt = testDate({ seconds: -1 }).getTime();

    // Turn 2: Mid-session switch to OpenCode DeepSeek on the same thread.
    const run2 = session.execute({
      input: [{ type: 'text', text: 'Second turn' }],
      configuration: {
        systemInstructions: { kind: 'main-agent', instructions: 'Vault helper' },
        model: 't3code:opencode/deepseek-chat',
        permissionMode: 'yolo',
      },
      toolPolicy: { kind: 'provider-default' },
      signal: new AbortController().signal,
    });
    const events2 = await collectEvents(run2.events);

    expect(session.getSnapshot().providerSessionId).toBe(threadId);
    expect(renewals).toBe(key ? 1 : 0);
    expect(hostConfig.accessToken).toBe(key ? 'renewed-token' : 'tok-valid');
    expect(exchanges.map(form => [
      form.get('subject_token'), form.get('subject_token_type'), form.get('scope'),
    ])).toEqual(key ? [
      [
        'pair-code', 'urn:t3:params:oauth:token-type:environment-bootstrap',
        'orchestration:read orchestration:operate filesystem:read filesystem:write',
      ],
      ['device-token', 'urn:ietf:params:oauth:token-type:access_token', null],
    ] : []);
    const sockets = socketUrls.map(socketUrl => new URL(socketUrl));
    expect(sockets.length).toBeGreaterThan(0);
    const ticket = key ? 'proof-bound-ticket' : 'ws-ticket-1';
    expect(new Set(sockets.map(url => url.searchParams.get('wsTicket')))).toEqual(new Set([ticket]));
    if (key) {
      for (const url of sockets) {
        url.protocol = 'http:';
        await verifyProof(url.searchParams.get('dpop'), key.publicKey, 'GET', url, ticket);
      }
    }
    expect(events2.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe(
      'Hello from opencode/deepseek-chat',
    );
    expect(backend.commands.some(c => c.type === 'thread.model-selection.set' && c.threadId === threadId)).toBe(true);
    expect(backend.commands.some(c => c.type === 'thread.runtime-mode.set' && c.runtimeMode === 'full-access')).toBe(true);

    await session.dispose();
    // Persistent session must NOT delete the thread on dispose
    expect(backend.commands.some(c => c.type === 'thread.delete')).toBe(false);

    // History hydration restores messages from T3 thread
    const historyService = new T3CodeConversationHistoryService({
      getServerService: async () => serverService,
    });
    const hydrated = await historyService.hydrateConversationHistory(
      {
        sessionId: threadId!,
        providerState: { threadId },
        messages: [],
      },
      '/tmp/test-vault',
      {
        config: hostConfig,
        environment: {},
        environmentText: '',
        hostPlatform: process.platform,
        vaultPath: '/tmp/test-vault',
      },
    );
    expect(hydrated.messages).toHaveLength(2);
    expect(hydrated.messages?.[0].content).toBe('First question');
    expect(hydrated.messages?.[1].content).toBe('First answer');
    await serverService.dispose();
  });

  it('deletes ephemeral threads (e.g. inline edit) on session dispose', async () => {
    const backend = new FakeT3Backend();
    const serverService = new T3CodeServerService({
      fetcher: backend.createFetcher(),
      createSocket: backend.createSocketFactory(),
    });
    const hostConfig: Record<string, unknown> = {
      enabled: true,
      serverUrl: 'http://127.0.0.1:3773',
      accessToken: 'tok-valid',
      tokenExpiresAt: Date.now() + 60_000,
      visibleModels: ['antigravity/gemini-2.5-pro'],
    };

    const ephemeralSession = new T3CodeExecutionSession(
      createStubHost(hostConfig),
      {
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
        workingDirectory: '/tmp/test-vault',
        interactionPort: noopInteractionPort,
      },
      serverService,
    );

    const run = ephemeralSession.execute({
      input: [{ type: 'text', text: 'Rewrite this sentence' }],
      configuration: {
        systemInstructions: { kind: 'explicit', purpose: 'inline-edit', instructions: 'Return only edited text.' },
        model: 't3code:antigravity/gemini-2.5-pro',
      },
      toolPolicy: { kind: 'read-only' },
      signal: new AbortController().signal,
    });
    await collectEvents(run.events);

    const ephemeralThreadId = ephemeralSession.getSnapshot().providerSessionId;
    await ephemeralSession.dispose();

    expect(
      backend.commands.some(c => c.type === 'thread.delete' && c.threadId === ephemeralThreadId),
    ).toBe(true);
  });
});
