import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from 'node:timers';

import type { T3CodeConnectionConfig } from '../types';
import {
  normalizeT3ServerOrigin,
  T3_PROTOCOL_VERSION,
  T3CodeConnectionError,
} from './T3CodeAuth';
import type { T3CodeHTTPClient } from './T3CodeHTTPClient';

export interface T3WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type T3WebSocketFactory = (url: string) => T3WebSocketLike;

const WS_OPEN = 1;
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;
const DEFAULT_UNARY_TIMEOUT_MS = 60_000;

export class T3CodeRPCError extends Error {
  readonly tag?: string;

  constructor(message: string, tag?: string) {
    super(message);
    this.name = 'T3CodeRPCError';
    this.tag = tag;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toError(reason: unknown, fallback = 'Aborted'): Error {
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(typeof reason === 'string' && reason ? reason : fallback);
}

function readFrameRequestId(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

type TimerHandle = number | ReturnType<typeof nodeSetTimeout>;

function scheduleTimeout(callback: () => void, ms: number): TimerHandle {
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    return window.setTimeout(callback, ms);
  }
  return nodeSetTimeout(callback, ms);
}

function cancelTimeout(handle: TimerHandle): void {
  if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
    window.clearTimeout(handle as number);
    return;
  }
  nodeClearTimeout(handle as ReturnType<typeof nodeSetTimeout>);
}

export function buildT3WebSocketUrl(serverUrl: string, wsTicket: string, proof?: string): string {
  const origin = normalizeT3ServerOrigin(serverUrl);
  const wsOrigin = origin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const params = new URLSearchParams({
    wsTicket,
    orchestrationProtocol: String(T3_PROTOCOL_VERSION),
    ...(proof ? { dpop: proof } : {}),
  });
  return `${wsOrigin}/ws?${params.toString()}`;
}

export function decodeEffectRpcFrames(raw: unknown): Record<string, unknown>[] {
  const text = typeof raw === 'string'
    ? raw
    : raw instanceof Uint8Array
      ? new TextDecoder().decode(raw)
      : '';
  if (!text.trim()) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }

  const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter(isRecord);
}

export function extractEffectRpcFailureMessage(cause: unknown, fallback: string): {
  message: string;
  tag?: string;
} {
  const queue: unknown[] = [cause];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (const entry of current as unknown[]) {
        queue.push(entry);
      }
      continue;
    }

    const record = current as Record<string, unknown>;
    if (record._tag === 'Fail' && isRecord(record.error)) {
      const error = record.error;
      const tag = typeof error._tag === 'string' ? error._tag : undefined;
      const message = typeof error.message === 'string' && error.message.trim()
        ? error.message.trim()
        : tag ?? fallback;
      return { message, tag };
    }

    if (record._tag === 'Die' && isRecord(record.defect) && typeof record.defect.message === 'string') {
      return { message: record.defect.message };
    }

    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') {
        queue.push(value);
      }
    }
  }

  return { message: fallback };
}

function defaultWebSocketFactory(url: string): T3WebSocketLike {
  if (typeof window !== 'undefined' && typeof window.WebSocket === 'function') {
    return new window.WebSocket(url) as unknown as T3WebSocketLike;
  }
  if (typeof WebSocket === 'function') {
    return new WebSocket(url) as unknown as T3WebSocketLike;
  }
  throw new T3CodeConnectionError('WebSocket is not available in this runtime environment.');
}

export interface T3StreamSubscription {
  close(): void;
  readonly done: Promise<void>;
}

export class T3CodeWSClient {
  private readonly httpClient: T3CodeHTTPClient;
  private readonly createSocket: T3WebSocketFactory;

  constructor(
    httpClient: T3CodeHTTPClient,
    createSocket: T3WebSocketFactory = defaultWebSocketFactory,
  ) {
    this.httpClient = httpClient;
    this.createSocket = createSocket;
  }

  async callUnary<T>(
    config: T3CodeConnectionConfig,
    tag: string,
    payload: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const signal = options?.signal;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_UNARY_TIMEOUT_MS;
    const { ticket, proof } = await this.httpClient.createWebSocketCredentials(config, signal);
    const wsUrl = buildT3WebSocketUrl(config.serverUrl, ticket, proof);

    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(toError(signal.reason));
        return;
      }

      const socket = this.createSocket(wsUrl);
      const requestId = '1';
      let settled = false;

      const cleanup = () => {
        cancelTimeout(openTimer);
        cancelTimeout(callTimer);
        signal?.removeEventListener('abort', onAbort);
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try {
          socket.close();
        } catch {
          // Ignore close errors during cleanup.
        }
      };

      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toError(error, `T3 Code RPC ${tag} failed.`));
      };

      const succeed = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const onAbort = () => {
        if (socket.readyState === WS_OPEN) {
          try {
            socket.send(JSON.stringify({ _tag: 'Interrupt', requestId }));
          } catch {
            // Ignore send errors while aborting.
          }
        }
        fail(toError(signal?.reason));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      const openTimer = scheduleTimeout(() => {
        fail(new T3CodeConnectionError(`Timed out connecting to T3 Code WebSocket for ${tag}.`));
      }, DEFAULT_OPEN_TIMEOUT_MS);

      const callTimer = scheduleTimeout(() => {
        fail(new T3CodeConnectionError(`T3 Code RPC ${tag} timed out.`));
      }, timeoutMs);

      socket.onopen = () => {
        cancelTimeout(openTimer);
        try {
          socket.send(JSON.stringify({
            _tag: 'Request',
            id: requestId,
            tag,
            payload,
            headers: [],
          }));
        } catch (error) {
          fail(new T3CodeConnectionError(`Failed to send T3 Code RPC ${tag}.`, { cause: error }));
        }
      };

      socket.onmessage = (event) => {
        const frames = decodeEffectRpcFrames(event.data);
        for (const frame of frames) {
          if (frame._tag === 'Ping') {
            if (socket.readyState === WS_OPEN) {
              try {
                socket.send(JSON.stringify({ _tag: 'Pong' }));
              } catch {
                // Ignore heartbeat errors.
              }
            }
            continue;
          }

          if (frame._tag === 'Defect') {
            fail(new T3CodeRPCError(`T3 Code protocol defect during ${tag}.`));
            return;
          }

          if (frame._tag === 'Exit' && readFrameRequestId(frame.requestId) === requestId) {
            const exit = isRecord(frame.exit) ? frame.exit : null;
            if (exit?._tag === 'Success') {
              succeed(exit.value as T);
              return;
            }
            const failure = extractEffectRpcFailureMessage(
              exit?.cause,
              `T3 Code RPC ${tag} failed.`,
            );
            fail(new T3CodeRPCError(failure.message, failure.tag));
            return;
          }
        }
      };

      socket.onerror = () => {
        fail(new T3CodeConnectionError(`T3 Code WebSocket error during ${tag}.`));
      };

      socket.onclose = (event) => {
        if (!settled) {
          fail(new T3CodeConnectionError(
            `T3 Code WebSocket closed before ${tag} completed (code ${event.code ?? 0}).`,
          ));
        }
      };
    });
  }

  async openStream<T>(
    config: T3CodeConnectionConfig,
    tag: string,
    payload: unknown,
    onItem: (item: T) => void,
    options?: { signal?: AbortSignal },
  ): Promise<T3StreamSubscription> {
    const signal = options?.signal;
    const { ticket, proof } = await this.httpClient.createWebSocketCredentials(config, signal);
    const wsUrl = buildT3WebSocketUrl(config.serverUrl, ticket, proof);

    return new Promise<T3StreamSubscription>((resolveOpen, rejectOpen) => {
      if (signal?.aborted) {
        rejectOpen(toError(signal.reason));
        return;
      }

      const socket = this.createSocket(wsUrl);
      const requestId = '1';
      let opened = false;
      let closed = false;
      let resolveDone: () => void = () => {};
      let rejectDone: (error: Error) => void = () => {};
      const done = new Promise<void>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      done.catch(() => {});

      const closeSocket = (sendInterrupt: boolean) => {
        if (closed) return;
        closed = true;
        cancelTimeout(openTimer);
        signal?.removeEventListener('abort', onAbort);
        if (sendInterrupt && socket.readyState === WS_OPEN) {
          try {
            socket.send(JSON.stringify({ _tag: 'Interrupt', requestId }));
          } catch {
            // Ignore interrupt errors during teardown.
          }
        }
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try {
          socket.close();
        } catch {
          // Ignore close errors.
        }
      };

      const failStream = (error: unknown) => {
        const err = toError(error, `T3 Code stream ${tag} failed.`);
        closeSocket(false);
        if (!opened) {
          rejectOpen(err);
        } else {
          rejectDone(err);
        }
      };

      const completeStream = () => {
        closeSocket(false);
        if (!opened) {
          resolveOpen({ close: () => closeSocket(true), done });
        }
        resolveDone();
      };

      const onAbort = () => {
        closeSocket(true);
        if (!opened) {
          rejectOpen(toError(signal?.reason));
        } else {
          resolveDone();
        }
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      const openTimer = scheduleTimeout(() => {
        failStream(new T3CodeConnectionError(`Timed out opening T3 Code stream ${tag}.`));
      }, DEFAULT_OPEN_TIMEOUT_MS);

      socket.onopen = () => {
        cancelTimeout(openTimer);
        try {
          socket.send(JSON.stringify({
            _tag: 'Request',
            id: requestId,
            tag,
            payload,
            headers: [],
          }));
          opened = true;
          resolveOpen({
            close: () => {
              closeSocket(true);
              resolveDone();
            },
            done,
          });
        } catch (error) {
          failStream(new T3CodeConnectionError(`Failed to start T3 Code stream ${tag}.`, { cause: error }));
        }
      };

      socket.onmessage = (event) => {
        const frames = decodeEffectRpcFrames(event.data);
        for (const frame of frames) {
          if (frame._tag === 'Ping') {
            if (socket.readyState === WS_OPEN) {
              try {
                socket.send(JSON.stringify({ _tag: 'Pong' }));
              } catch {
                // Ignore heartbeat errors.
              }
            }
            continue;
          }

          if (frame._tag === 'Defect') {
            failStream(new T3CodeRPCError(`T3 Code protocol defect on stream ${tag}.`));
            return;
          }

          if (frame._tag === 'Chunk' && readFrameRequestId(frame.requestId) === requestId) {
            const values = Array.isArray(frame.values) ? frame.values : [];
            for (const value of values) {
              onItem(value as T);
            }
            if (!closed && socket.readyState === WS_OPEN) {
              try {
                socket.send(JSON.stringify({ _tag: 'Ack', requestId }));
              } catch {
                // Socket close will surface failure.
              }
            }
            continue;
          }

          if (frame._tag === 'Exit' && readFrameRequestId(frame.requestId) === requestId) {
            const exit = isRecord(frame.exit) ? frame.exit : null;
            if (exit?._tag === 'Success') {
              completeStream();
              return;
            }
            const failure = extractEffectRpcFailureMessage(
              exit?.cause,
              `T3 Code stream ${tag} failed.`,
            );
            failStream(new T3CodeRPCError(failure.message, failure.tag));
            return;
          }
        }
      };

      socket.onerror = () => {
        failStream(new T3CodeConnectionError(`T3 Code WebSocket stream error on ${tag}.`));
      };

      socket.onclose = (event) => {
        if (!closed) {
          failStream(new T3CodeConnectionError(
            `T3 Code stream ${tag} closed unexpectedly (code ${event.code ?? 0}).`,
          ));
        }
      };
    });
  }
}
