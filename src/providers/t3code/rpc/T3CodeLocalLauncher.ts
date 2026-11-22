import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from 'node:timers';

import {
  fetchT3EnvironmentDescriptor,
  normalizeT3ServerOrigin,
  type T3FetchLike,
} from './T3CodeAuth';

const PROBE_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 500;
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;

export function isLocalT3ServerUrl(serverUrl: string): boolean {
  try {
    const parsed = new URL(serverUrl.trim());
    return parsed.hostname === 'localhost'
      || parsed.hostname === '127.0.0.1'
      || parsed.hostname === '[::1]';
  } catch {
    return false;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = nodeSetTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      nodeClearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function findLocalT3AppPath(): string | null {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/T3 Code.app',
      '/Applications/T3 Code (Beta).app',
      path.join(home, 'Applications', 'T3 Code.app'),
      path.join(home, 'Applications', 'T3 Code (Beta).app'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const candidates = [
      path.join(localAppData, 'Programs', 'T3 Code', 'T3 Code.exe'),
      path.join(localAppData, 'Programs', 'T3 Code (Beta)', 'T3 Code (Beta).exe'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export function launchLocalT3AppInBackground(appPath?: string | null): boolean {
  const target = appPath ?? findLocalT3AppPath();
  if (!target) {
    return false;
  }

  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', ['-g', '-a', target], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return true;
    }

    const child = spawn(target, [], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function isT3ServerReachable(
  serverUrl: string,
  options?: { fetcher?: T3FetchLike; signal?: AbortSignal },
): Promise<boolean> {
  const controller = new AbortController();
  const timer = nodeSetTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    await fetchT3EnvironmentDescriptor(serverUrl, {
      fetcher: options?.fetcher,
      signal: controller.signal,
    });
    return true;
  } catch {
    return false;
  } finally {
    nodeClearTimeout(timer);
    options?.signal?.removeEventListener('abort', onParentAbort);
  }
}

export interface EnsureLocalT3ServerOptions {
  fetcher?: T3FetchLike;
  launchApp?: () => boolean;
  signal?: AbortSignal;
  waitTimeoutMs?: number;
}

export async function ensureLocalT3ServerRunning(
  serverUrl: string,
  options?: EnsureLocalT3ServerOptions,
): Promise<boolean> {
  if (!isLocalT3ServerUrl(serverUrl)) {
    return false;
  }

  const origin = normalizeT3ServerOrigin(serverUrl);
  if (await isT3ServerReachable(origin, { fetcher: options?.fetcher, signal: options?.signal })) {
    return true;
  }

  const launched = (options?.launchApp ?? (() => launchLocalT3AppInBackground()))();
  if (!launched) {
    return false;
  }

  const deadline = Date.now() + (options?.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  while (Date.now() < deadline && !options?.signal?.aborted) {
    await delay(POLL_INTERVAL_MS, options?.signal);
    if (options?.signal?.aborted) {
      return false;
    }
    if (await isT3ServerReachable(origin, { fetcher: options?.fetcher, signal: options?.signal })) {
      return true;
    }
  }

  return false;
}
