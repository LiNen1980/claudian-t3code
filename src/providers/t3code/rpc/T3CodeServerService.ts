import { platform } from 'node:process';

import * as path from 'path';

import type {
  T3CodeConnectionConfig,
  T3ServerConfigResponse,
  T3WireHistory,
  T3WireSnapshot,
  T3WireThread,
  T3WireTurnItem,
} from '../types';
import {
  assertValidT3Connection,
  normalizeT3ServerOrigin,
  type T3DeviceKeyLoader,
  type T3FetchLike,
} from './T3CodeAuth';
import { T3CodeHTTPClient } from './T3CodeHTTPClient';
import {
  ensureLocalT3ServerRunning,
  isLocalT3ServerUrl,
} from './T3CodeLocalLauncher';
import {
  parseT3ServerModelCatalog,
  type T3CodeNativeModelCatalogResult,
} from './T3CodeNativeModelCatalog';
import { T3CodeSessionAuthorization, type T3CodeSessionStore } from './T3CodeSessionAuthorization';
import {
  T3CodeWSClient,
  type T3StreamSubscription,
  type T3WebSocketFactory,
} from './T3CodeWSClient';

function normalizeWorkspacePath(workspacePath: string): string {
  const resolved = path.resolve(workspacePath);
  const trimmed = resolved.replace(/[\\/]+$/, '');
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export interface T3CodeServerServiceDeps {
  fetcher?: T3FetchLike;
  createSocket?: T3WebSocketFactory;
  launchLocalApp?: () => boolean;
  sessionStore?: T3CodeSessionStore;
  getDeviceKey?: T3DeviceKeyLoader;
}

export class T3CodeServerService {
  readonly httpClient: T3CodeHTTPClient;
  readonly wsClient: T3CodeWSClient;
  private readonly fetcher?: T3FetchLike;
  private readonly authorization: T3CodeSessionAuthorization;
  private readonly launchLocalApp?: () => boolean;
  private readonly projectIdCache = new Map<string, string>();
  private readonly projectInFlight = new Map<string, Promise<string>>();
  private readonly localStartInFlight = new Map<string, Promise<boolean>>();

  constructor(deps: T3CodeServerServiceDeps = {}) {
    this.fetcher = deps.fetcher;
    this.launchLocalApp = deps.launchLocalApp;
    this.authorization = new T3CodeSessionAuthorization({
      fetcher: deps.fetcher,
      getDeviceKey: deps.getDeviceKey,
      sessionStore: deps.sessionStore,
    });
    this.httpClient = new T3CodeHTTPClient(deps.fetcher, this.authorization);
    this.wsClient = new T3CodeWSClient(this.httpClient, deps.createSocket);
  }

  async ensureLocalServerStarted(serverUrl: string, signal?: AbortSignal): Promise<boolean> {
    if (!isLocalT3ServerUrl(serverUrl)) {
      return false;
    }

    const origin = normalizeT3ServerOrigin(serverUrl);
    const existing = this.localStartInFlight.get(origin);
    if (existing) {
      return existing;
    }

    const work = ensureLocalT3ServerRunning(origin, {
      fetcher: this.fetcher,
      launchApp: this.launchLocalApp,
      signal,
    }).finally(() => {
      if (this.localStartInFlight.get(origin) === work) {
        this.localStartInFlight.delete(origin);
      }
    });

    this.localStartInFlight.set(origin, work);
    return work;
  }

  renewInBackground(config: T3CodeConnectionConfig): Promise<void> {
    return this.authorization.renewInBackground(config);
  }

  async verifyConnection(config: T3CodeConnectionConfig, signal?: AbortSignal): Promise<void> {
    await this.httpClient.verifySession(config, signal);
  }

  async fetchServerConfig(
    config: T3CodeConnectionConfig,
    signal?: AbortSignal,
  ): Promise<T3ServerConfigResponse> {
    assertValidT3Connection(config);
    return this.wsClient.callUnary<T3ServerConfigResponse>(
      config,
      'server.getConfig',
      {},
      { signal },
    );
  }

  async fetchModelCatalog(
    config: T3CodeConnectionConfig,
    signal?: AbortSignal,
  ): Promise<T3CodeNativeModelCatalogResult> {
    const serverConfig = await this.fetchServerConfig(config, signal);
    if (serverConfig.environment?.capabilities?.modelCatalogRefresh) {
      try {
        await this.wsClient.callUnary(
          config,
          'server.refreshProviders',
          { modelCatalogOnly: true },
          { signal },
        );
        const refreshed = await this.fetchServerConfig(config, signal);
        return parseT3ServerModelCatalog(refreshed);
      } catch {
        // Fall back to the initial config snapshot if refresh fails.
      }
    }
    return parseT3ServerModelCatalog(serverConfig);
  }

  async ensureProjectForWorkspace(
    config: T3CodeConnectionConfig,
    workspaceRoot: string,
    signal?: AbortSignal,
  ): Promise<string> {
    assertValidT3Connection(config);
    const origin = normalizeT3ServerOrigin(config.serverUrl);
    const normalizedRoot = normalizeWorkspacePath(workspaceRoot);
    const cacheKey = `${origin}::${normalizedRoot}`;

    const cached = this.projectIdCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const existingPromise = this.projectInFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const work = (async () => {
      const shell = await this.httpClient.getShell(config, signal);
      const match = shell.projects.find(
        project => !project.deletedAt && normalizeWorkspacePath(project.workspaceRoot) === normalizedRoot,
      );
      if (match) {
        this.projectIdCache.set(cacheKey, match.id);
        return match.id;
      }

      const projectId = crypto.randomUUID();
      const title = path.basename(workspaceRoot) || 'Obsidian Vault';
      await this.httpClient.createProject(
        config,
        {
          commandId: crypto.randomUUID(),
          projectId,
          title,
          workspaceRoot,
        },
        signal,
      );
      this.projectIdCache.set(cacheKey, projectId);
      return projectId;
    })();

    this.projectInFlight.set(cacheKey, work);
    try {
      return await work;
    } finally {
      this.projectInFlight.delete(cacheKey);
    }
  }

  async dispatchCommand<T = { sequence?: number }>(
    config: T3CodeConnectionConfig,
    command: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    assertValidT3Connection(config);
    return this.wsClient.callUnary<T>(
      config,
      'orchestration.dispatchCommand',
      command,
      options,
    );
  }

  async persistAttachments(
    config: T3CodeConnectionConfig,
    params: {
      threadId: string;
      messageId: string;
      attachments: unknown[];
    },
    signal?: AbortSignal,
  ): Promise<{ attachments: unknown[] }> {
    assertValidT3Connection(config);
    return this.wsClient.callUnary<{ attachments: unknown[] }>(
      config,
      'assets.persistChatAttachments',
      params,
      { signal },
    );
  }

  async getTurnItem(
    config: T3CodeConnectionConfig,
    params: { threadId: string; itemId: string; revision?: string },
    signal?: AbortSignal,
  ): Promise<T3WireTurnItem | null> {
    assertValidT3Connection(config);
    const result = await this.wsClient.callUnary<{ item?: T3WireTurnItem }>(
      config,
      'orchestration.getTurnItem',
      params,
      { signal },
    );
    return result?.item ?? null;
  }

  async getThreadFamily(
    config: T3CodeConnectionConfig,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<T3WireThread[]> {
    assertValidT3Connection(config);
    const result = await this.wsClient.callUnary<{ threads?: T3WireThread[] }>(
      config,
      'orchestration.getThreadFamily',
      { threadId },
      { signal },
    );
    return Array.isArray(result?.threads) ? result.threads : [];
  }

  async getThreadBounded(
    config: T3CodeConnectionConfig,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<T3WireSnapshot> {
    return this.httpClient.getThreadBounded(config, threadId, signal);
  }

  async getThreadHistoryPage(
    config: T3CodeConnectionConfig,
    threadId: string,
    cursor: string,
    signal?: AbortSignal,
  ): Promise<T3WireHistory> {
    return this.httpClient.getThreadHistoryPage(config, threadId, cursor, signal);
  }

  async subscribeThread(
    config: T3CodeConnectionConfig,
    params: {
      threadId: string;
      afterSequence?: number;
      requestCompletionMarker?: boolean;
    },
    onItem: (item: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<T3StreamSubscription> {
    assertValidT3Connection(config);
    return this.wsClient.openStream<Record<string, unknown>>(
      config,
      'orchestration.subscribeThread',
      {
        threadId: params.threadId,
        acceptBoundedSnapshot: true,
        acceptCompactTurnItems: true,
        ...(params.afterSequence !== undefined ? { afterSequence: params.afterSequence } : {}),
        ...(params.requestCompletionMarker ? { requestCompletionMarker: true } : {}),
      },
      onItem,
      { signal },
    );
  }

  clearCaches(): void {
    this.projectIdCache.clear();
  }

  async dispose(): Promise<void> {
    this.authorization.dispose();
    this.projectIdCache.clear();
    this.projectInFlight.clear();
  }
}
