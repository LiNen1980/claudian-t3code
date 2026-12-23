import { copyProviderHistoryState } from '@/core/providers/providerHistory';

import { mergePersistedProviderState } from '../../../core/providers/providerState';
import type {
  ProviderConversationHistoryService,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryUpdate,
} from '../../../core/providers/types';
import { isT3ToolTurnItem } from '../execution/T3CodeStreamTranslator';
import { T3CodeHTTPError } from '../rpc/T3CodeAuth';
import type { T3CodeServerService } from '../rpc/T3CodeServerService';
import { getT3CodeConnectionFromConfig } from '../runtime/T3CodeModels';
import type { T3CodeConnectionConfig, T3WireTurnItem, T3WireVisibleItem } from '../types';
import {
  collectNormalizedTurnItems,
  mapT3TurnItemsToChatMessages,
} from './T3CodeHistoryMapper';

const T3CODE_PROVIDER_STATE_KEYS = [
  'threadId',
  'projectId',
  'serverUrl',
  'systemInstructionsHash',
  'nativeConversationContextEstablished',
] as const;

const MAX_HISTORY_PAGES = 20;
const MAX_TOOL_OUTPUT_HYDRATIONS = 12;

export interface T3CodeConversationHistoryServiceOptions {
  readonly getServerService?: (
    context?: ProviderHistoryPathContext,
  ) => Promise<T3CodeServerService | null | undefined>;
}

function getConnectionFromContext(
  pathContext?: ProviderHistoryPathContext,
): T3CodeConnectionConfig | null {
  if (!pathContext?.config) return null;
  const conn = getT3CodeConnectionFromConfig(pathContext.config);
  if (!conn.accessToken || !conn.serverUrl) return null;
  if (!conn.deviceBound && conn.tokenExpiresAt > 0 && conn.tokenExpiresAt <= Date.now() + 5_000) return null;
  return conn;
}

export class T3CodeConversationHistoryService implements ProviderConversationHistoryService {
  constructor(private readonly options: T3CodeConversationHistoryServiceOptions = {}) {}

  resolveSessionIdForConversation(conversation: ProviderHistoryInput | null): string | null {
    if (!conversation) return null;
    if (typeof conversation.sessionId === 'string' && conversation.sessionId.trim()) {
      return conversation.sessionId.trim();
    }
    const threadId = conversation.providerState?.threadId;
    return typeof threadId === 'string' && threadId.trim() ? threadId.trim() : null;
  }

  isPendingForkConversation(): boolean {
    return false;
  }

  buildForkProviderState(): Record<string, unknown> {
    return {};
  }

  buildPersistedProviderState(
    conversation: Pick<ProviderHistoryInput, 'providerState'>,
  ): Record<string, unknown> | undefined {
    const state = conversation.providerState;
    if (!state) return undefined;
    const owned: Record<string, unknown> = {};
    for (const key of T3CODE_PROVIDER_STATE_KEYS) {
      if (state[key] !== undefined) {
        owned[key] = state[key];
      }
    }
    return mergePersistedProviderState(state, T3CODE_PROVIDER_STATE_KEYS, owned);
  }

  async readNativeHistoryRevision(
    conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    const threadId = this.resolveSessionIdForConversation(conversation);
    const connection = getConnectionFromContext(pathContext);
    if (!threadId || !connection) {
      return null;
    }

    const serverService = await this.options.getServerService?.(pathContext);
    if (!serverService) {
      return null;
    }

    try {
      const threads = await serverService.getThreadFamily(connection, threadId);
      const thread = threads.find(entry => entry.id === threadId);
      if (!thread) {
        return null;
      }
      return [
        thread.latestRunId ?? '',
        thread.latestRunCompletedAt ?? '',
        thread.updatedAt ?? '',
        thread.status ?? '',
      ].join('|');
    } catch {
      return null;
    }
  }

  async hydrateConversationHistory(
    input: ProviderHistoryInput,
    _vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<ProviderHistoryUpdate> {
    const conversation = copyProviderHistoryState(input);
    const threadId = this.resolveSessionIdForConversation(conversation);
    const connection = getConnectionFromContext(pathContext);
    if (!threadId || !connection) {
      return conversation;
    }

    const serverService = await this.options.getServerService?.(pathContext);
    if (!serverService) {
      return conversation;
    }

    try {
      const snapshot = await serverService.getThreadBounded(connection, threadId);
      const olderPages: T3WireVisibleItem[][] = [];
      let hasMore = Boolean(snapshot.hasMoreHistory);
      let cursor = snapshot.historyCursor ?? null;
      let pageCount = 0;

      while (hasMore && cursor && pageCount < MAX_HISTORY_PAGES) {
        const page = await serverService.getThreadHistoryPage(connection, threadId, cursor);
        olderPages.unshift(page.items);
        hasMore = Boolean(page.hasMoreHistory);
        cursor = page.nextCursor ?? null;
        pageCount++;
      }

      const items = collectNormalizedTurnItems(snapshot, olderPages);
      const hydratedItems = await this.hydrateOmittedToolOutputs(
        serverService,
        connection,
        threadId,
        items,
      );
      const messages = mapT3TurnItemsToChatMessages(hydratedItems);
      if (messages.length > 0) {
        conversation.messages = messages;
      }
      return conversation;
    } catch (error) {
      if (error instanceof T3CodeHTTPError && error.status === 404) {
        return conversation;
      }
      return conversation;
    }
  }

  private async hydrateOmittedToolOutputs(
    serverService: T3CodeServerService,
    connection: T3CodeConnectionConfig,
    threadId: string,
    items: T3WireTurnItem[],
  ): Promise<T3WireTurnItem[]> {
    const candidates = items
      .filter(item => isT3ToolTurnItem(item) && item.outputOmitted)
      .slice(-MAX_TOOL_OUTPUT_HYDRATIONS);
    if (candidates.length === 0) {
      return items;
    }

    const replacements = new Map<string, T3WireTurnItem>();
    await Promise.allSettled(
      candidates.map(async (item) => {
        const full = await serverService.getTurnItem(connection, {
          threadId,
          itemId: item.id,
          revision: item.updatedAt,
        });
        if (full) {
          replacements.set(item.id, full);
        }
      }),
    );

    if (replacements.size === 0) {
      return items;
    }
    return items.map(item => replacements.get(item.id) ?? item);
  }
}
