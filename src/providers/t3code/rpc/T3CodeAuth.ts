import type { T3CodeConnectionConfig, T3EnvironmentDescriptor } from '../types';
import { createT3DpopProof, loadT3DeviceKey } from './T3CodeDpop';

export const T3_PROTOCOL_VERSION = 2;
export const T3_PROTOCOL_HEADER = 'x-t3-orchestration-protocol';
export const T3_PAIRING_SCOPES = 'orchestration:read orchestration:operate filesystem:read filesystem:write';
export const T3_TOKEN_EXPIRY_BUFFER_MS = 5_000;
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const BOOTSTRAP_TOKEN_TYPE = 'urn:t3:params:oauth:token-type:environment-bootstrap';

export type T3FetchLike = typeof fetch;

export class T3CodeHTTPError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'T3CodeHTTPError';
    this.status = status;
  }
}

export class T3CodeAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'T3CodeAuthError';
  }
}

export class T3CodeConnectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'T3CodeConnectionError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeT3ServerOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new T3CodeConnectionError('Enter a valid T3 Code server URL (e.g. http://127.0.0.1:3773).');
  }

  const isLocal = parsed.hostname === 'localhost'
    || parsed.hostname === '127.0.0.1'
    || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new T3CodeConnectionError('Use HTTPS for remote T3 Code servers. HTTP is only allowed for localhost.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new T3CodeConnectionError('T3 Code server URL must be an origin without credentials, query, or hash.');
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new T3CodeConnectionError('T3 Code server URL must be an origin without a path.');
  }

  return parsed.origin;
}

export function parseT3PairingInput(
  rawInput: string,
  fallbackServerUrl?: string,
): { serverUrl: string; pairingCode: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new T3CodeAuthError('Paste a T3 Code pairing link or one-time pairing code.');
  }

  if (!trimmed.includes('://')) {
    if (!fallbackServerUrl) {
      throw new T3CodeConnectionError('Enter a T3 Code server URL before pairing with a code.');
    }
    return {
      serverUrl: normalizeT3ServerOrigin(fallbackServerUrl),
      pairingCode: trimmed,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new T3CodeAuthError('Invalid T3 Code pairing link.');
  }

  let token = '';
  if (parsed.hash) {
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    token = (hashParams.get('token') ?? '').trim();
  }

  if (parsed.hostname === 'app.t3.codes' && parsed.pathname === '/pair' && parsed.searchParams.has('host')) {
    const host = parsed.searchParams.get('host') ?? '';
    if (!token) {
      throw new T3CodeAuthError('The pairing link is missing its #token fragment.');
    }
    return {
      serverUrl: normalizeT3ServerOrigin(host),
      pairingCode: token,
    };
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '/pair' && parsed.pathname !== '') {
    throw new T3CodeAuthError('Unrecognized T3 Code pairing link path.');
  }

  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = '/';
  return {
    serverUrl: normalizeT3ServerOrigin(parsed.href),
    pairingCode: token,
  };
}

export function buildT3AuthHeaders(
  accessToken: string,
  includeJsonContentType = true,
): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    [T3_PROTOCOL_HEADER]: String(T3_PROTOCOL_VERSION),
    ...(includeJsonContentType ? { 'Content-Type': 'application/json' } : {}),
  };
}

export function assertValidT3Connection(config: T3CodeConnectionConfig): void {
  normalizeT3ServerOrigin(config.serverUrl);
  if (!config.accessToken) {
    throw new T3CodeAuthError(
      'T3 Code is not paired yet. Paste a pairing link from T3 Code Settings -> Connections in Claudian settings.',
    );
  }
  if (!config.deviceBound && config.tokenExpiresAt > 0
    && config.tokenExpiresAt <= Date.now() + T3_TOKEN_EXPIRY_BUFFER_MS) {
    throw new T3CodeAuthError(
      'T3 Code pairing session has expired. Paste a fresh pairing link in Claudian settings.',
    );
  }
}

export function getDefaultT3Fetcher(): T3FetchLike {
  if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
    return window.fetch.bind(window);
  }
  throw new T3CodeConnectionError('Fetch API is not available in this runtime environment.');
}

export async function fetchT3Json(
  url: string,
  init: RequestInit = {},
  fetcher: T3FetchLike = getDefaultT3Fetcher(),
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (error) {
    if (init.signal?.aborted) {
      throw error;
    }
    throw new T3CodeConnectionError(
      'Cannot reach the T3 Code server. Make sure T3 Code is running locally and the server URL is correct.',
      { cause: error },
    );
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new T3CodeAuthError(
        'T3 Code access denied or expired. Create a fresh pairing link in T3 Code and pair again.',
      );
    }
    throw new T3CodeHTTPError(response.status, `T3 Code server returned HTTP ${response.status}.`);
  }

  const text = await response.text();
  if (!text.trim()) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new T3CodeConnectionError('T3 Code server returned invalid JSON.', { cause: error });
  }
}

export async function fetchT3EnvironmentDescriptor(
  serverUrl: string,
  options?: { fetcher?: T3FetchLike; signal?: AbortSignal },
): Promise<T3EnvironmentDescriptor> {
  const origin = normalizeT3ServerOrigin(serverUrl);
  const raw = await fetchT3Json(
    `${origin}/.well-known/t3/environment`,
    { method: 'GET', signal: options?.signal },
    options?.fetcher,
  );
  if (
    !isRecord(raw)
    || typeof raw.environmentId !== 'string'
    || typeof raw.label !== 'string'
    || typeof raw.orchestrationProtocolVersion !== 'number'
  ) {
    throw new T3CodeConnectionError('This server is not a compatible T3 Code environment.');
  }
  if (raw.orchestrationProtocolVersion !== T3_PROTOCOL_VERSION) {
    throw new T3CodeConnectionError(
      `Unsupported T3 Code orchestration protocol version (${raw.orchestrationProtocolVersion}); expected ${T3_PROTOCOL_VERSION}.`,
    );
  }

  return {
    environmentId: raw.environmentId,
    label: raw.label,
    orchestrationProtocolVersion: raw.orchestrationProtocolVersion,
    accessTokenRenewal: isRecord(raw.capabilities) && raw.capabilities.accessTokenRenewal === true,
  };
}

export interface T3PairingResult extends T3CodeConnectionConfig {
  label: string;
}

export type T3DeviceKeyLoader = (create: boolean) => Promise<CryptoKeyPair | undefined>;

export async function requireT3DeviceKey(
  create: boolean,
  loadKey: T3DeviceKeyLoader = loadT3DeviceKey,
): Promise<CryptoKeyPair> {
  try {
    const key = await loadKey(create);
    if (key) return key;
  } catch {
    throw new T3CodeAuthError('Could not access the local T3 Code device key. Check Obsidian local storage and pair again.');
  }
  throw new T3CodeAuthError('The local T3 Code device key is unavailable. Pair this device again.');
}

interface T3TokenRequestOptions {
  fetcher?: T3FetchLike;
  signal?: AbortSignal;
}

async function exchangeT3Token(
  serverUrl: string,
  credential: string,
  subjectType: typeof ACCESS_TOKEN_TYPE | typeof BOOTSTRAP_TOKEN_TYPE,
  key: CryptoKeyPair | undefined,
  options?: T3TokenRequestOptions,
): Promise<Pick<T3CodeConnectionConfig, 'accessToken' | 'tokenExpiresAt'>> {
  const url = `${normalizeT3ServerOrigin(serverUrl)}/oauth/token`;
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: credential,
    subject_token_type: subjectType,
    requested_token_type: ACCESS_TOKEN_TYPE,
    ...(subjectType === BOOTSTRAP_TOKEN_TYPE ? {
      scope: T3_PAIRING_SCOPES,
      client_label: 'Claudian (Obsidian)',
    } : {}),
  }).toString();

  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (key) {
    // The access token is the subject of this exchange, not an Authorization header.
    headers.DPoP = await createT3DpopProof(key, 'POST', url);
  }

  const requestedAt = Date.now();
  const raw = await fetchT3Json(url, {
    method: 'POST',
    headers,
    body,
    signal: options?.signal,
  }, options?.fetcher);
  if (
    !isRecord(raw)
    || raw.token_type !== (key ? 'DPoP' : 'Bearer')
    || typeof raw.access_token !== 'string'
    || !raw.access_token
    || typeof raw.expires_in !== 'number'
    || !Number.isFinite(raw.expires_in)
    || raw.expires_in <= 0
  ) {
    throw new T3CodeAuthError('T3 Code returned an unsupported access token response.');
  }
  return {
    accessToken: raw.access_token,
    tokenExpiresAt: requestedAt + raw.expires_in * 1000,
  };
}

export function renewT3AccessToken(
  config: T3CodeConnectionConfig,
  key: CryptoKeyPair,
  options?: T3TokenRequestOptions,
): Promise<Pick<T3CodeConnectionConfig, 'accessToken' | 'tokenExpiresAt'>> {
  return exchangeT3Token(config.serverUrl, config.accessToken, ACCESS_TOKEN_TYPE, key, options);
}

export async function exchangeT3PairingCode(
  rawInput: string,
  options?: T3TokenRequestOptions & {
    fallbackServerUrl?: string;
    getDeviceKey?: T3DeviceKeyLoader;
  },
): Promise<T3PairingResult> {
  const { serverUrl, pairingCode } = parseT3PairingInput(rawInput, options?.fallbackServerUrl);
  if (!pairingCode) {
    throw new T3CodeAuthError('Paste a one-time pairing link or pairing code from T3 Code Settings -> Connections.');
  }

  const descriptor = await fetchT3EnvironmentDescriptor(serverUrl, options);
  const key = descriptor.accessTokenRenewal
    ? await requireT3DeviceKey(true, options?.getDeviceKey)
    : undefined;
  const token = await exchangeT3Token(serverUrl, pairingCode, BOOTSTRAP_TOKEN_TYPE, key, options);
  return {
    ...token,
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    serverUrl,
    deviceBound: Boolean(key),
  };
}
