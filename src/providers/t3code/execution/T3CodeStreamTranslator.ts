import type { RequestedRunEvent } from '@/core/execution';

import type { T3WireTurnItem } from '../types';

const TOOL_ITEM_TYPES = new Set([
  'command_execution',
  'file_change',
  'image_view',
  'web_search',
  'dynamic_tool',
]);

export function isT3ToolTurnItem(item: T3WireTurnItem): boolean {
  return TOOL_ITEM_TYPES.has(item.type) || Boolean(item.toolName);
}

export function isT3TerminalRunStatus(status: string): boolean {
  return status === 'completed'
    || status === 'failed'
    || status === 'interrupted'
    || status === 'cancelled'
    || status === 'rolled_back'
    || status === 'expired';
}

export function normalizeT3ToolName(item: T3WireTurnItem): string {
  if (item.toolName && item.toolName.trim()) {
    return item.toolName.trim();
  }
  switch (item.type) {
    case 'command_execution':
      return 'Bash';
    case 'file_change':
      return 'Edit';
    case 'image_view':
      return 'Read';
    case 'web_search':
      return 'WebSearch';
    default:
      return item.title?.trim() || item.type;
  }
}

export function normalizeT3ToolInput(item: T3WireTurnItem): Record<string, unknown> {
  if (item.input && typeof item.input === 'object' && !Array.isArray(item.input)) {
    return item.input as Record<string, unknown>;
  }
  const input: Record<string, unknown> = {};
  if (item.input !== undefined) {
    input.input = item.input;
  }
  if (item.fileName) {
    input.file_path = item.fileName;
  }
  if (item.viewedImagePath) {
    input.file_path = item.viewedImagePath;
  }
  if (item.title) {
    input.description = item.title;
  }
  return input;
}

export function formatT3ToolOutput(item: T3WireTurnItem): string {
  if (typeof item.output === 'string') {
    return item.output;
  }
  if (item.output !== undefined && item.output !== null) {
    try {
      return JSON.stringify(item.output, null, 2);
    } catch {
      return '[unserializable output]';
    }
  }
  if (item.failure?.message) {
    return item.failure.message;
  }
  if (item.summary) {
    return item.summary;
  }
  return '';
}

function computeDelta(previous: string, next: string): string {
  if (!next || next === previous) {
    return '';
  }
  if (next.startsWith(previous)) {
    return next.slice(previous.length);
  }
  if (previous.startsWith(next)) {
    // Shorter/stale duplicate update from the companion event channel; ignore.
    return '';
  }
  // If the server rewrote text from an earlier point, emit the new suffix cleanly.
  let prefixLen = 0;
  const maxLen = Math.min(previous.length, next.length);
  while (prefixLen < maxLen && previous.charCodeAt(prefixLen) === next.charCodeAt(prefixLen)) {
    prefixLen++;
  }
  return next.slice(prefixLen);
}

interface TrackedToolState {
  started: boolean;
  completed: boolean;
  lastOutput: string;
}

/**
 * Translates Orchestrator v2 full-value turn-item updates into incremental
 * Claudian ProviderExecutionEvent values for a single active run.
 */
export class T3CodeStreamTranslator {
  private readonly textByItemId = new Map<string, string>();
  private readonly reasoningByItemId = new Map<string, string>();
  private readonly toolsByItemId = new Map<string, TrackedToolState>();
  private assistantStarted = false;

  translateTurnItem(item: T3WireTurnItem): RequestedRunEvent[] {
    const events: RequestedRunEvent[] = [];

    if (item.type === 'assistant_message') {
      const key = item.messageId || item.id;
      return this.emitAssistantText(key, item.messageId, item.text, item.streaming);
    }

    if (item.type === 'reasoning') {
      const nextText = typeof item.text === 'string' ? item.text : '';
      const prevText = this.reasoningByItemId.get(item.id) ?? '';
      const delta = computeDelta(prevText, nextText);
      if (delta) {
        this.reasoningByItemId.set(item.id, nextText);
        events.push({ type: 'thinking_delta', text: delta });
      }
      return events;
    }

    if (isT3ToolTurnItem(item)) {
      const state = this.toolsByItemId.get(item.id) ?? {
        started: false,
        completed: false,
        lastOutput: '',
      };
      this.toolsByItemId.set(item.id, state);

      const toolName = normalizeT3ToolName(item);
      if (!state.started) {
        state.started = true;
        events.push({
          type: 'tool_started',
          toolCallId: item.id,
          toolScope: { kind: 'main' },
          name: toolName,
          input: normalizeT3ToolInput(item),
        });
      }

      const output = formatT3ToolOutput(item);
      const isFailed = item.status === 'failed' || item.status === 'error' || Boolean(item.failure?.message);
      const isTerminal = item.status === 'completed'
        || isFailed
        || item.status === 'cancelled'
        || item.status === 'interrupted';

      if (isTerminal && !state.completed) {
        state.completed = true;
        state.lastOutput = output;
        events.push({
          type: 'tool_completed',
          toolCallId: item.id,
          toolScope: { kind: 'main' },
          content: output,
          isError: isFailed,
        });
      } else if (!state.completed && output && output !== state.lastOutput) {
        state.lastOutput = output;
        events.push({
          type: 'tool_output',
          toolCallId: item.id,
          toolScope: { kind: 'main' },
          content: output,
          isError: isFailed,
        });
      }
      return events;
    }

    return events;
  }

  translateMessageUpdate(message: { id: string; role?: string; text?: string; streaming?: boolean }): RequestedRunEvent[] {
    if (message.role !== 'assistant') {
      return [];
    }
    return this.emitAssistantText(message.id, message.id, message.text, message.streaming);
  }

  private emitAssistantText(
    primaryKey: string,
    nativeAssistantId: string | undefined,
    rawText: string | undefined,
    streaming: boolean | undefined,
  ): RequestedRunEvent[] {
    const nextText = typeof rawText === 'string' ? rawText : '';
    let resolvedKey = primaryKey;

    // Fallback deduplication when a turn item lacks messageId but carries the same prefix.
    if (!this.textByItemId.has(resolvedKey) && nextText.length > 0) {
      for (const [existingKey, existingText] of this.textByItemId.entries()) {
        if (existingText.length > 0 && (nextText.startsWith(existingText) || existingText.startsWith(nextText))) {
          resolvedKey = existingKey;
          break;
        }
      }
    }

    const events: RequestedRunEvent[] = [];
    if (!this.assistantStarted && (nextText.length > 0 || streaming)) {
      this.assistantStarted = true;
      events.push({
        type: 'assistant_message_started',
        ...(nativeAssistantId ? { nativeAssistantId } : {}),
      });
    }

    const prevText = this.textByItemId.get(resolvedKey) ?? '';
    const delta = computeDelta(prevText, nextText);
    if (delta) {
      this.textByItemId.set(resolvedKey, nextText);
      events.push({ type: 'text_delta', text: delta });
    }
    return events;
  }

  reset(): void {
    this.textByItemId.clear();
    this.reasoningByItemId.clear();
    this.toolsByItemId.clear();
    this.assistantStarted = false;
  }
}
