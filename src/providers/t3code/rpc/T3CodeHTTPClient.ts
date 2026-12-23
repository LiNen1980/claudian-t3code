import type {
  T3CodeConnectionConfig,
  T3WireHistory,
  T3WireShell,
  T3WireSnapshot,
} from '../types';
import {
  buildT3AuthHeaders,
  fetchT3Json,
  getDefaultT3Fetcher,
  normalizeT3ServerOrigin,
  T3CodeAuthError,
  T3CodeConnectionError,
  T3CodeHTTPError,
  type T3FetchLike,
} from './T3CodeAuth';
import { createT3DpopProof } from './T3CodeDpop';
import { type T3AuthorizedConnection,T3CodeSessionAuthorization } from './T3CodeSessionAuthorization';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class T3CodeHTTPClient {
  constructor(
    private readonly fetcher: T3FetchLike = getDefaultT3Fetcher(),
    private readonly authorization = new T3CodeSessionAuthorization({ fetcher }),
  ) {}

  private async requestAuthorized(
    connection: T3AuthorizedConnection,
    path: string,
    method: 'GET' | 'POST',
    body?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { config, key } = connection;
    const url = `${normalizeT3ServerOrigin(config.serverUrl)}${path}`;
    const headers = buildT3AuthHeaders(config.accessToken, method === 'POST');
    if (key) {
      headers.Authorization = `DPoP ${config.accessToken}`;
      headers.DPoP = await createT3DpopProof(key, method, url, config.accessToken);
    }
    return fetchT3Json(url, { method, headers, body, signal }, this.fetcher);
  }

  private async request(
    config: T3CodeConnectionConfig,
    path: string,
    method: 'GET' | 'POST',
    body?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const connection = await this.authorization.prepare(config, signal);
    return this.requestAuthorized(connection, path, method, body, signal);
  }

  async verifySession(config: T3CodeConnectionConfig, signal?: AbortSignal): Promise<void> {
    try {
      const result = await this.request(config, '/api/auth/session', 'GET', undefined, signal);
      if (isRecord(result) && result.authenticated === false) {
        throw new T3CodeAuthError('T3 Code access denied or expired. Create a fresh pairing link in T3 Code and pair again.');
      }
    } catch (error) {
      if (error instanceof T3CodeHTTPError && error.status === 404) {
        await this.getShell(config, signal);
        return;
      }
      throw error;
    }
  }

  async getShell(config: T3CodeConnectionConfig, signal?: AbortSignal): Promise<T3WireShell> {
    const raw = await this.request(config, '/api/orchestration/shell', 'GET', undefined, signal);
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
    await this.request(config, '/api/projects/mutate', 'POST', JSON.stringify({
      type: 'project.create',
      commandId: params.commandId,
      projectId: params.projectId,
      title: params.title,
      workspaceRoot: params.workspaceRoot,
      createdAt: params.createdAt ?? new Date().toISOString(),
    }), signal);
  }

  async createWebSocketCredentials(
    config: T3CodeConnectionConfig,
    signal?: AbortSignal,
  ): Promise<{ ticket: string; proof?: string }> {
    const connection = await this.authorization.prepare(config, signal);
    const ticketPath = '/api/auth/websocket-ticket';
    const requestTicket = (path: string) => this.requestAuthorized(connection, path, 'POST', '{}', signal);
    let raw: unknown;
    try {
      raw = await requestTicket(connection.key ? `${ticketPath}/rpc` : ticketPath);
    } catch (error) {
      if (!connection.key || !(error instanceof T3CodeHTTPError) || error.status !== 404) {
        throw error;
      }
      raw = await requestTicket(ticketPath);
    }
    if (!isRecord(raw) || typeof raw.ticket !== 'string' || !raw.ticket) {
      throw new T3CodeConnectionError('T3 Code did not return a valid WebSocket ticket.');
    }
    const { ticket } = raw;
    const proof = connection.key
      ? await createT3DpopProof(connection.key, 'GET', `${normalizeT3ServerOrigin(config.serverUrl)}/ws`, ticket)
      : undefined;
    return { ticket, proof };
  }

  async getThreadBounded(
    config: T3CodeConnectionConfig,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<T3WireSnapshot> {
    const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded?compactTurnItems=1`;
    const raw = await this.request(config, path, 'GET', undefined, signal);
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
    const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}/history?cursor=${encodeURIComponent(cursor)}`;
    const raw = await this.request(config, path, 'GET', undefined, signal);
    if (!isRecord(raw) || !Array.isArray(raw.items)) {
      throw new T3CodeConnectionError('T3 Code returned an invalid thread history page.');
    }
    return raw as unknown as T3WireHistory;
  }
}
