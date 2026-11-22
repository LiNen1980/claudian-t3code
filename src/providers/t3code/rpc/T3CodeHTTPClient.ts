import type {
  T3CodeConnectionConfig,
  T3WireHistory,
  T3WireShell,
  T3WireSnapshot,
} from '../types';
import {
  assertValidT3Connection,
  buildT3AuthHeaders,
  fetchT3Json,
  getDefaultT3Fetcher,
  normalizeT3ServerOrigin,
  T3CodeConnectionError,
  T3CodeHTTPError,
  type T3FetchLike,
} from './T3CodeAuth';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class T3CodeHTTPClient {
  private readonly fetcher: T3FetchLike;

  constructor(fetcher: T3FetchLike = getDefaultT3Fetcher()) {
    this.fetcher = fetcher;
  }

  async verifySession(config: T3CodeConnectionConfig, signal?: AbortSignal): Promise<void> {
    assertValidT3Connection(config);
    const origin = normalizeT3ServerOrigin(config.serverUrl);
    try {
      await fetchT3Json(
        `${origin}/api/auth/session`,
        {
          method: 'GET',
          headers: buildT3AuthHeaders(config.accessToken, false),
          signal,
        },
        this.fetcher,
      );
    } catch (error) {
      if (error instanceof T3CodeHTTPError && error.status === 404) {
        await this.getShell(config, signal);
        return;
      }
      throw error;
    }
  }

  async getShell(config: T3CodeConnectionConfig, signal?: AbortSignal): Promise<T3WireShell> {
    assertValidT3Connection(config);
    const origin = normalizeT3ServerOrigin(config.serverUrl);
    const raw = await fetchT3Json(
      `${origin}/api/orchestration/shell`,
      {
        method: 'GET',
        headers: buildT3AuthHeaders(config.accessToken, false),
        signal,
      },
      this.fetcher,
    );
    if (!isRecord(raw) || !Array.isArray(raw.projects) || !Array.isArray(raw.threads)) {
      throw new T3CodeConnectionError('T3 Code returned an invalid orchestration shell payload.');
    }
    return raw as unknown as T3WireShell;
  }

  async createProject(
    config: T3CodeConnectionConfig,
    params: {
      commandId: string;
      projectId: string;
      title: string;
      workspaceRoot: string;
      createdAt?: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    assertValidT3Connection(config);
    const origin = normalizeT3ServerOrigin(config.serverUrl);
    await fetchT3Json(
      `${origin}/api/projects/mutate`,
      {
        method: 'POST',
        headers: buildT3AuthHeaders(config.accessToken, true),
        body: JSON.stringify({
          type: 'project.create',
          commandId: params.commandId,
          projectId: params.projectId,
          title: params.title,
          workspaceRoot: params.workspaceRoot,
          createdAt: params.createdAt ?? new Date().toISOString(),
        }),
        signal,
      },
      this.fetcher,
    );
  }

  async createWebSocketTicket(
    config: T3CodeConnectionConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    assertValidT3Connection(config);
    const origin = normalizeT3ServerOrigin(config.serverUrl);
    const raw = await fetchT3Json(
      `${origin}/api/auth/websocket-ticket`,
      {
        method: 'POST',
        headers: buildT3AuthHeaders(config.accessToken, true),
        body: JSON.stringify({}),
        signal,
      },
      this.fetcher,
    );
    if (!isRecord(raw) || typeof raw.ticket !== 'string' || !raw.ticket) {
      throw new T3CodeConnectionError('T3 Code did not return a valid WebSocket ticket.');
    }
    return raw.ticket;
  }

  async getThreadBounded(
    config: T3CodeConnectionConfig,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<T3WireSnapshot> {
    assertValidT3Connection(config);
    const origin = normalizeT3ServerOrigin(config.serverUrl);
    const encodedId = encodeURIComponent(threadId);
    const raw = await fetchT3Json(
      `${origin}/api/orchestration/threads/${encodedId}/bounded?compactTurnItems=1`,
      {
        method: 'GET',
        headers: buildT3AuthHeaders(config.accessToken, false),
        signal,
      },
      this.fetcher,
    );
    if (!isRecord(raw) || !isRecord(raw.projection) || !isRecord(raw.projection.thread)) {
      throw new T3CodeConnectionError('T3 Code returned an invalid thread snapshot.');
    }
    return raw as unknown as T3WireSnapshot;
  }

  async getThreadHistoryPage(
    config: T3CodeConnectionConfig,
    threadId: string,
    cursor: string,
    signal?: AbortSignal,
  ): Promise<T3WireHistory> {
    assertValidT3Connection(config);
    const origin = normalizeT3ServerOrigin(config.serverUrl);
    const encodedId = encodeURIComponent(threadId);
    const encodedCursor = encodeURIComponent(cursor);
    const raw = await fetchT3Json(
      `${origin}/api/orchestration/threads/${encodedId}/history?cursor=${encodedCursor}`,
      {
        method: 'GET',
        headers: buildT3AuthHeaders(config.accessToken, false),
        signal,
      },
      this.fetcher,
    );
    if (!isRecord(raw) || !Array.isArray(raw.items)) {
      throw new T3CodeConnectionError('T3 Code returned an invalid thread history page.');
    }
    return raw as unknown as T3WireHistory;
  }
}
