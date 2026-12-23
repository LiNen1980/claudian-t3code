import type { T3CodeConnectionConfig } from '../types';
import {
  assertValidT3Connection,
  normalizeT3ServerOrigin,
  renewT3AccessToken,
  requireT3DeviceKey,
  T3CodeAuthError,
  type T3DeviceKeyLoader,
  type T3FetchLike,
} from './T3CodeAuth';

const RENEWAL_LEAD_MS = 5 * 60_000;
const RENEWAL_TIMEOUT_MS = 10_000;

export interface T3CodeSessionStore {
  read(): T3CodeConnectionConfig;
  replace(
    previous: T3CodeConnectionConfig,
    renewed: T3CodeConnectionConfig,
  ): Promise<boolean>;
}

export interface T3CodeSessionAuthorizationOptions {
  fetcher?: T3FetchLike;
  getDeviceKey?: T3DeviceKeyLoader;
  sessionStore?: T3CodeSessionStore;
}

export interface T3AuthorizedConnection {
  config: T3CodeConnectionConfig;
  key?: CryptoKeyPair;
}

function sameEnvironment(left: T3CodeConnectionConfig, right: T3CodeConnectionConfig): boolean {
  return left.environmentId === right.environmentId
    && normalizeT3ServerOrigin(left.serverUrl) === normalizeT3ServerOrigin(right.serverUrl);
}

function connectionChanged(): T3CodeAuthError {
  return new T3CodeAuthError('The T3 Code connection changed. Retry using the current pairing.');
}

export class T3CodeSessionAuthorization {
  private readonly lifetime = new AbortController();
  private renewal?: { config: T3CodeConnectionConfig } & (
    | { state: 'pending'; result: Promise<T3CodeConnectionConfig> }
    | { state: 'rejected'; error: T3CodeAuthError }
  );

  constructor(private readonly options: T3CodeSessionAuthorizationOptions = {}) {}

  async prepare(config: T3CodeConnectionConfig, signal?: AbortSignal): Promise<T3AuthorizedConnection> {
    signal?.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    assertValidT3Connection(config);
    if (!config.deviceBound) return { config };

    const key = await requireT3DeviceKey(false, this.options.getDeviceKey);
    signal?.throwIfAborted();
    const current = this.options.sessionStore?.read() ?? config;
    if (!current.deviceBound || !sameEnvironment(config, current)) {
      throw connectionChanged();
    }
    assertValidT3Connection(current);
    const authorized = await this.renewIfNeeded(current, key);
    signal?.throwIfAborted();
    return { config: authorized, key };
  }

  async renewInBackground(config: T3CodeConnectionConfig): Promise<void> {
    if (config.deviceBound && config.tokenExpiresAt <= Date.now() + RENEWAL_LEAD_MS) {
      await this.prepare(config);
    }
  }

  dispose(): void {
    this.lifetime.abort();
  }

  private renewIfNeeded(config: T3CodeConnectionConfig, key: CryptoKeyPair): Promise<T3CodeConnectionConfig> {
    if (config.tokenExpiresAt > Date.now() + RENEWAL_LEAD_MS) {
      return Promise.resolve(config);
    }

    const previous = this.renewal;
    if (previous?.config.accessToken === config.accessToken && sameEnvironment(previous.config, config)) {
      return previous.state === 'pending' ? previous.result : Promise.reject(previous.error);
    }

    const result = this.renew(config, key).catch((error: unknown) => {
      if (this.renewal?.state === 'pending' && this.renewal.result === result) {
        this.renewal = error instanceof T3CodeAuthError
          ? { config, state: 'rejected', error }
          : undefined;
      }
      throw error;
    }).finally(() => {
      if (this.renewal?.state === 'pending' && this.renewal.result === result) {
        this.renewal = undefined;
      }
    });
    this.renewal = { config, state: 'pending', result };
    return result;
  }

  private async renew(config: T3CodeConnectionConfig, key: CryptoKeyPair): Promise<T3CodeConnectionConfig> {
    const store = this.options.sessionStore;
    if (!store) {
      throw new T3CodeAuthError('T3 Code session storage is unavailable. Reopen Obsidian and try again.');
    }

    // Cancellation of one caller must not abort a renewal shared with another request.
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(RENEWAL_TIMEOUT_MS)]);
    const token = await renewT3AccessToken(config, key, { fetcher: this.options.fetcher, signal });
    signal.throwIfAborted();
    const renewed = { ...config, ...token };
    if (!await store.replace(config, renewed)) {
      throw connectionChanged();
    }
    return renewed;
  }
}
