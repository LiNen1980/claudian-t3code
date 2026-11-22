import { decodeRecoveryPrompt } from '@/core/prompt/recoveryPrompt';

import type { ChatMessage, ContentBlock, ToolCallInfo } from '../../../core/types';
import { stripT3SystemInstructionsPrefix } from '../execution/buildT3CodePrompt';
import {
  formatT3ToolOutput,
  isT3ToolTurnItem,
  normalizeT3ToolInput,
  normalizeT3ToolName,
} from '../execution/T3CodeStreamTranslator';
import type {
  T3WireSnapshot,
  T3WireTurnItem,
  T3WireVisibleItem,
} from '../types';

function parseTimestamp(iso: string | undefined, fallback: number): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function cleanUserText(rawText: string): string {
  const withoutSystem = stripT3SystemInstructionsPrefix(rawText);
  const decodedRecovery = decodeRecoveryPrompt(withoutSystem);
  return decodedRecovery?.currentInput ?? withoutSystem;
}

export function collectNormalizedTurnItems(
  snapshot: T3WireSnapshot,
  olderPages: readonly T3WireVisibleItem[][] = [],
): T3WireTurnItem[] {
  const threadId = snapshot.projection.thread.id;
  const byId = new Map<string, T3WireTurnItem>();

  for (const page of olderPages) {
    for (const visible of page) {
      if (visible?.item?.id) {
        byId.set(visible.item.id, visible.item);
      }
    }
  }

  const baseItems = Array.isArray(snapshot.projection.turnItems)
    ? snapshot.projection.turnItems
    : [];
  for (const item of baseItems) {
    if (item?.id) {
      byId.set(item.id, item);
    }
  }

  if (snapshot.turnItemsOmitLocalVisible && Array.isArray(snapshot.projection.visibleTurnItems)) {
    for (const visible of snapshot.projection.visibleTurnItems) {
      if (!visible?.item?.id) continue;
      if (visible.visibility === 'local' || visible.sourceThreadId === threadId) {
        if (!byId.has(visible.item.id)) {
          byId.set(visible.item.id, visible.item);
        }
      }
    }
  }

  return [...byId.values()].sort((left, right) => {
    const ordinalDiff = (left.ordinal ?? 0) - (right.ordinal ?? 0);
    if (ordinalDiff !== 0) return ordinalDiff;
    return parseTimestamp(left.startedAt ?? left.updatedAt, 0)
      - parseTimestamp(right.startedAt ?? right.updatedAt, 0);
  });
}

export function mapT3TurnItemsToChatMessages(
  items: readonly T3WireTurnItem[],
  fallbackBaseTimestamp = Date.now(),
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let currentAssistant: ChatMessage | null = null;
  let currentAssistantRunId: string | null | undefined;
  let sequenceOffset = 0;

  const flushAssistant = () => {
    if (!currentAssistant) return;
    if (
      currentAssistant.content.trim()
      || (currentAssistant.contentBlocks && currentAssistant.contentBlocks.length > 0)
      || (currentAssistant.toolCalls && currentAssistant.toolCalls.length > 0)
    ) {
      messages.push(currentAssistant);
    }
    currentAssistant = null;
    currentAssistantRunId = undefined;
  };

  const ensureAssistant = (item: T3WireTurnItem): ChatMessage => {
    if (currentAssistant && currentAssistantRunId === item.runId) {
      return currentAssistant;
    }
    flushAssistant();
    currentAssistantRunId = item.runId;
    currentAssistant = {
      id: item.messageId || `t3-assistant-${item.runId || item.id}`,
      role: 'assistant',
      content: '',
      timestamp: parseTimestamp(item.startedAt ?? item.updatedAt, fallbackBaseTimestamp + (++sequenceOffset)),
      contentBlocks: [],
      toolCalls: [],
    };
    return currentAssistant;
  };

  for (const item of items) {
    if (item.type === 'user_message') {
      flushAssistant();
      const rawText = typeof item.text === 'string' ? item.text : '';
      const cleaned = cleanUserText(rawText);
      messages.push({
        id: item.messageId || item.id,
        role: 'user',
        content: cleaned,
        timestamp: parseTimestamp(item.startedAt ?? item.updatedAt, fallbackBaseTimestamp + (++sequenceOffset)),
      });
      continue;
    }

    if (item.type === 'reasoning') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text.trim()) continue;
      const assistant = ensureAssistant(item);
      assistant.contentBlocks = assistant.contentBlocks ?? [];
      assistant.contentBlocks.push({
        type: 'thinking',
        content: text,
      });
      continue;
    }

    if (item.type === 'assistant_message') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text) continue;
      const assistant = ensureAssistant(item);
      assistant.content = assistant.content ? `${assistant.content}\n\n${text}` : text;
      assistant.contentBlocks = assistant.contentBlocks ?? [];
      assistant.contentBlocks.push({
        type: 'text',
        content: text,
      });
      continue;
    }

    if (isT3ToolTurnItem(item)) {
      const assistant = ensureAssistant(item);
      const isFailed = item.status === 'failed' || item.status === 'error' || Boolean(item.failure?.message);
      const status: ToolCallInfo['status'] = isFailed
        ? 'error'
        : item.status === 'completed'
          ? 'completed'
          : 'running';
      const toolCall: ToolCallInfo = {
        id: item.id,
        name: normalizeT3ToolName(item),
        input: normalizeT3ToolInput(item),
        status,
        result: formatT3ToolOutput(item),
      };
      assistant.toolCalls = assistant.toolCalls ?? [];
      assistant.toolCalls.push(toolCall);
      assistant.contentBlocks = assistant.contentBlocks ?? [];
      const block: ContentBlock = {
        type: 'tool_use',
        toolId: toolCall.id,
      };
      assistant.contentBlocks.push(block);
    }
  }

  flushAssistant();
  return messages;
}
