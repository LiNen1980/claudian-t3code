import { buildT3CodePrompt, stripT3SystemInstructionsPrefix } from '@/providers/t3code/execution/buildT3CodePrompt';
import { T3CodeStreamTranslator } from '@/providers/t3code/execution/T3CodeStreamTranslator';
import {
  collectNormalizedTurnItems,
  mapT3TurnItemsToChatMessages,
} from '@/providers/t3code/history/T3CodeHistoryMapper';
import {
  exchangeT3PairingCode,
  normalizeT3ServerOrigin,
  parseT3PairingInput,
} from '@/providers/t3code/rpc/T3CodeAuth';
import {
  ensureLocalT3ServerRunning,
  isLocalT3ServerUrl,
} from '@/providers/t3code/rpc/T3CodeLocalLauncher';
import { parseT3ServerModelCatalog } from '@/providers/t3code/rpc/T3CodeNativeModelCatalog';
import {
  decodeEffectRpcFrames,
  extractEffectRpcFailureMessage,
} from '@/providers/t3code/rpc/T3CodeWSClient';

describe('T3CodeAuth', () => {
  it('allows localhost HTTP and remote HTTPS origins while rejecting insecure remote HTTP', () => {
    expect(normalizeT3ServerOrigin('http://127.0.0.1:3773/')).toBe('http://127.0.0.1:3773');
    expect(normalizeT3ServerOrigin('https://t3.example.com')).toBe('https://t3.example.com');
    expect(() => normalizeT3ServerOrigin('http://t3.example.com')).toThrow(/HTTPS/i);
  });

  it('parses direct pairing links, app.t3.codes relay links, and raw pairing codes', () => {
    expect(parseT3PairingInput('http://127.0.0.1:3773/pair#token=abc123')).toEqual({
      serverUrl: 'http://127.0.0.1:3773',
      pairingCode: 'abc123',
    });
    expect(
      parseT3PairingInput('https://app.t3.codes/pair?host=https%3A%2F%2Fbox.example.com#token=xyz'),
    ).toEqual({
      serverUrl: 'https://box.example.com',
      pairingCode: 'xyz',
    });
    expect(parseT3PairingInput('code-only', 'http://127.0.0.1:3773')).toEqual({
      serverUrl: 'http://127.0.0.1:3773',
      pairingCode: 'code-only',
    });
  });

  it('exchanges a pairing link for a Bearer token after verifying protocol v2', async () => {
    const calls: string[] = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/.well-known/t3/environment')) {
        return new Response(JSON.stringify({
          environmentId: 'env-1',
          label: 'Local Mac',
          orchestrationProtocolVersion: 2,
        }), { status: 200 });
      }
      if (url.endsWith('/oauth/token')) {
        return new Response(JSON.stringify({
          token_type: 'Bearer',
          access_token: 'tok-secret',
          expires_in: 3600,
          scope: 'orchestration:read orchestration:operate filesystem:read filesystem:write',
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const result = await exchangeT3PairingCode('http://127.0.0.1:3773/pair#token=boot-1', {
      fetcher: fakeFetch as unknown as typeof fetch,
    });

    expect(calls).toEqual([
      'http://127.0.0.1:3773/.well-known/t3/environment',
      'http://127.0.0.1:3773/oauth/token',
    ]);
    expect(result.accessToken).toBe('tok-secret');
    expect(result.environmentId).toBe('env-1');
    expect(result.label).toBe('Local Mac');
    expect(result.serverUrl).toBe('http://127.0.0.1:3773');
    expect(result.tokenExpiresAt).toBeGreaterThan(Date.now());
  });

  it('auto-launches local T3 Code only for localhost when unreachable and skips remote origins', async () => {
    expect(isLocalT3ServerUrl('http://127.0.0.1:3773')).toBe(true);
    expect(isLocalT3ServerUrl('https://remote.example.com')).toBe(false);

    let probeCount = 0;
    const launchApp = vi.fn(() => true);
    const fetcher = vi.fn(async () => {
      probeCount++;
      if (probeCount === 1) {
        throw new Error('ECONNREFUSED');
      }
      return new Response(JSON.stringify({
        environmentId: 'env-local',
        label: 'Local Mac',
        orchestrationProtocolVersion: 2,
      }), { status: 200 });
    });

    const ready = await ensureLocalT3ServerRunning('http://127.0.0.1:3773', {
      fetcher: fetcher as unknown as typeof fetch,
      launchApp,
      waitTimeoutMs: 2_000,
    });
    expect(ready).toBe(true);
    expect(launchApp).toHaveBeenCalledTimes(1);

    const remoteLaunch = vi.fn(() => true);
    const remoteReady = await ensureLocalT3ServerRunning('https://remote.example.com', {
      fetcher: fetcher as unknown as typeof fetch,
      launchApp: remoteLaunch,
    });
    expect(remoteReady).toBe(false);
    expect(remoteLaunch).not.toHaveBeenCalled();
  });
});

describe('T3CodeWSClient frame helpers', () => {
  it('decodes single and batched JSON frames and extracts nested Fail messages', () => {
    expect(decodeEffectRpcFrames(JSON.stringify({ _tag: 'Ping' }))).toEqual([{ _tag: 'Ping' }]);
    expect(
      decodeEffectRpcFrames(JSON.stringify([{ _tag: 'Ping' }, { _tag: 'Chunk', requestId: '1', values: [] }])),
    ).toHaveLength(2);

    const failure = extractEffectRpcFailureMessage(
      { _tag: 'Sequential', left: { _tag: 'Fail', error: { _tag: 'AuthError', message: 'Token expired' } } },
      'fallback',
    );
    expect(failure).toEqual({ message: 'Token expired', tag: 'AuthError' });
  });
});

describe('T3CodeNativeModelCatalog', () => {
  it('maps enabled providers, models, and reasoning descriptors into Claudian catalog entries', () => {
    const result = parseT3ServerModelCatalog({
      providers: [
        {
          instanceId: 'antigravity',
          displayName: 'Antigravity',
          enabled: true,
          status: 'ready',
          models: [
            {
              slug: 'gemini-2.5-pro',
              name: 'Gemini 2.5 Pro',
              capabilities: {
                optionDescriptors: [
                  {
                    id: 'reasoningEffort',
                    label: 'Reasoning',
                    type: 'select',
                    role: 'reasoning',
                    options: [
                      { id: 'low', label: 'Low' },
                      { id: 'high', label: 'High' },
                    ],
                  },
                ],
              },
            },
            {
              slug: 'broken-model',
              name: 'Broken',
              isUnavailable: true,
            },
          ],
        },
        {
          instanceId: 'disabled-provider',
          displayName: 'Disabled',
          enabled: false,
          status: 'disabled',
          models: [{ slug: 'x', name: 'X' }],
        },
      ],
    });

    expect(result.discoveredModels).toEqual([
      { rawId: 'antigravity/gemini-2.5-pro', label: 'Antigravity/Gemini 2.5 Pro' },
    ]);
    expect(result.thinkingOptionsByModel['antigravity/gemini-2.5-pro']).toEqual([
      { value: 'low', label: 'Low' },
      { value: 'high', label: 'High' },
    ]);
    expect(result.thinkingOptionIdByModel['antigravity/gemini-2.5-pro']).toBe('reasoningEffort');
  });
});

describe('T3CodeStreamTranslator', () => {
  it('converts full-value text and reasoning replacements into incremental deltas and tracks tool lifecycle', () => {
    const translator = new T3CodeStreamTranslator();

    const r1 = translator.translateTurnItem({
      id: 'reason-1',
      type: 'reasoning',
      status: 'running',
      ordinal: 1,
      text: 'Thinking',
      streaming: true,
    });
    const r2 = translator.translateTurnItem({
      id: 'reason-1',
      type: 'reasoning',
      status: 'completed',
      ordinal: 1,
      text: 'Thinking deeply',
      streaming: false,
    });

    expect(r1).toEqual([{ type: 'thinking_delta', text: 'Thinking' }]);
    expect(r2).toEqual([{ type: 'thinking_delta', text: ' deeply' }]);

    const a1 = translator.translateTurnItem({
      id: 'msg-1',
      type: 'assistant_message',
      status: 'running',
      ordinal: 2,
      messageId: 'native-a1',
      text: 'Hello',
      streaming: true,
    });
    const a2 = translator.translateTurnItem({
      id: 'msg-1',
      type: 'assistant_message',
      status: 'completed',
      ordinal: 2,
      messageId: 'native-a1',
      text: 'Hello world',
      streaming: false,
    });

    expect(a1).toEqual([
      { type: 'assistant_message_started', nativeAssistantId: 'native-a1' },
      { type: 'text_delta', text: 'Hello' },
    ]);
    expect(a2).toEqual([{ type: 'text_delta', text: ' world' }]);

    const t1 = translator.translateTurnItem({
      id: 'tool-1',
      type: 'command_execution',
      status: 'running',
      ordinal: 3,
      input: { command: 'ls' },
    });
    const t2 = translator.translateTurnItem({
      id: 'tool-1',
      type: 'command_execution',
      status: 'completed',
      ordinal: 3,
      input: { command: 'ls' },
      output: 'README.md',
    });

    expect(t1).toEqual([
      {
        type: 'tool_started',
        toolCallId: 'tool-1',
        toolScope: { kind: 'main' },
        name: 'Bash',
        input: { command: 'ls' },
      },
    ]);
    expect(t2).toEqual([
      {
        type: 'tool_completed',
        toolCallId: 'tool-1',
        toolScope: { kind: 'main' },
        content: 'README.md',
        isError: false,
      },
    ]);
  });

  it('deduplicates interleaved turn-item.updated and message.updated events for the same assistant message', () => {
    const translator = new T3CodeStreamTranslator();
    const emitted: string[] = [];

    const collect = (events: ReturnType<T3CodeStreamTranslator['translateTurnItem']>) => {
      for (const ev of events) {
        if (ev.type === 'text_delta') emitted.push(ev.text);
      }
    };

    collect(translator.translateTurnItem({
      id: 'item-1',
      type: 'assistant_message',
      status: 'running',
      ordinal: 1,
      messageId: 'msg-1',
      text: 'Hello',
      streaming: true,
    }));
    collect(translator.translateMessageUpdate({
      id: 'msg-1',
      role: 'assistant',
      text: 'Hello',
      streaming: true,
    }));
    collect(translator.translateMessageUpdate({
      id: 'msg-1',
      role: 'assistant',
      text: 'Hello world',
      streaming: true,
    }));
    // Stale/shorter turn-item update arriving after message.updated
    collect(translator.translateTurnItem({
      id: 'item-1',
      type: 'assistant_message',
      status: 'running',
      ordinal: 1,
      messageId: 'msg-1',
      text: 'Hello ',
      streaming: true,
    }));
    collect(translator.translateTurnItem({
      id: 'item-1',
      type: 'assistant_message',
      status: 'completed',
      ordinal: 1,
      messageId: 'msg-1',
      text: 'Hello world!',
      streaming: false,
    }));
    collect(translator.translateMessageUpdate({
      id: 'msg-1',
      role: 'assistant',
      text: 'Hello world!',
      streaming: false,
    }));

    expect(emitted.join('')).toBe('Hello world!');
  });
});

describe('buildT3CodePrompt & T3CodeHistoryMapper', () => {
  it('injects system instructions once, appends Obsidian note context, and strips prefix on history replay', () => {
    const first = buildT3CodePrompt({
      input: [{ type: 'text', text: 'Summarize this note' }],
      context: {
        linkedContent: { path: 'Notes/Test.md' },
      },
      systemInstructions: {
        kind: 'main-agent',
        instructions: 'You are in Obsidian.',
      },
      nativeConversationContextEstablished: false,
    });

    expect(first.text).toContain('<claudian_system_instructions>');
    expect(first.text).toContain('You are in Obsidian.');
    expect(first.text).toContain('Notes/Test.md');
    expect(stripT3SystemInstructionsPrefix(first.text)).toContain('Summarize this note');
    expect(stripT3SystemInstructionsPrefix(first.text)).not.toContain('<claudian_system_instructions>');

    const second = buildT3CodePrompt({
      input: [{ type: 'text', text: 'Follow up' }],
      systemInstructions: {
        kind: 'main-agent',
        instructions: 'You are in Obsidian.',
      },
      deliveredSystemInstructionsHash: first.systemInstructionsHash,
      nativeConversationContextEstablished: true,
    });

    expect(second.text).toBe('Follow up');
  });

  it('merges older history pages with bounded snapshot and maps reasoning, tools, and text', () => {
    const items = collectNormalizedTurnItems(
      {
        snapshotSequence: 5,
        turnItemsOmitLocalVisible: true,
        projection: {
          thread: { id: 'th-1', projectId: 'proj-1' },
          messages: [],
          runs: [],
          turnItems: [
            { id: 'item-2', type: 'reasoning', status: 'completed', ordinal: 2, runId: 'run-1', text: 'Step 1' },
            { id: 'item-3', type: 'assistant_message', status: 'completed', ordinal: 3, runId: 'run-1', text: 'Done!' },
          ],
          visibleTurnItems: [
            {
              sourceThreadId: 'th-1',
              visibility: 'local',
              item: {
                id: 'item-1',
                type: 'user_message',
                status: 'completed',
                ordinal: 1,
                runId: 'run-1',
                text: '<claudian_system_instructions>\nSys\n</claudian_system_instructions>\n\nHi there',
              },
            },
          ],
        },
      },
    );

    const messages = mapT3TurnItemsToChatMessages(items, 1000);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[0].content).toBe('Hi there');
    expect(messages[1].role).toBe('assistant');
    expect(messages[1].content).toBe('Done!');
    expect(messages[1].contentBlocks).toEqual([
      { type: 'thinking', content: 'Step 1' },
      { type: 'text', content: 'Done!' },
    ]);
  });
});
