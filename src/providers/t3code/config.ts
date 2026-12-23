import {
  readStoredBoolean,
  readStoredString,
} from '../../core/providers/settings/storedSettings';
import {
  normalizeT3CodeDiscoveredModels,
  normalizeT3CodeThinkingOptionsByModel,
  type T3CodeDiscoveredModel,
  type T3CodeThinkingOptionsByModel,
} from './models';

export const DEFAULT_T3CODE_SERVER_URL = 'http://127.0.0.1:3773';

interface PersistedT3CodeProviderSettings {
  accessToken: string;
  autoStartLocalServer: boolean;
  cliPath: string;
  deviceBound: boolean;
  enabled: boolean;
  environmentHash: string;
  environmentId: string;
  environmentVariables: string;
  modelAliases: Record<string, string>;
  preferredThinkingByModel: Record<string, string>;
  serverUrl: string;
  thinkingOptionIdByModel: Record<string, string>;
  thinkingOptionsByModel: T3CodeThinkingOptionsByModel;
  tokenExpiresAt: number;
  visibleModels: string[];
}

export interface T3CodeProviderSettings extends PersistedT3CodeProviderSettings {
  discoveredModels: T3CodeDiscoveredModel[];
}

export const DEFAULT_T3CODE_PROVIDER_SETTINGS: Readonly<PersistedT3CodeProviderSettings> = Object.freeze({
  accessToken: '',
  autoStartLocalServer: true,
  cliPath: '',
  deviceBound: false,
  enabled: false,
  environmentHash: '',
  environmentId: '',
  environmentVariables: '',
  modelAliases: {},
  preferredThinkingByModel: {},
  serverUrl: DEFAULT_T3CODE_SERVER_URL,
  thinkingOptionIdByModel: {},
  thinkingOptionsByModel: {},
  tokenExpiresAt: 0,
  visibleModels: [],
});

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      continue;
    }

    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }

    seen.add(trimmed);
    normalized.push(trimmed);
  }

  return normalized;
}

function normalizeStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const normalized: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') {
      continue;
    }

    const normalizedKey = key.trim();
    const normalizedValue = entry.trim();
    if (!normalizedKey || !normalizedValue) {
      continue;
    }

    Object.defineProperty(normalized, normalizedKey, {
      value: normalizedValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return normalized;
}

function readStoredFiniteNonNegativeNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function pruneRecordToKeys(
  record: Record<string, string>,
  allowedKeys: string[],
): Record<string, string> {
  if (allowedKeys.length === 0 || Object.keys(record).length === 0) {
    return {};
  }

  const allowedSet = new Set(allowedKeys);
  const pruned: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (allowedSet.has(key)) {
      Object.defineProperty(pruned, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return pruned;
}

/** Decodes a stored T3 Code configuration. */
export function decodeT3CodeConfig(
  config: Readonly<Record<string, unknown>>,
): T3CodeProviderSettings {
  const discoveredModels = normalizeT3CodeDiscoveredModels(
    config.discoveredModels ?? config.selectedModels,
  );
  const serverUrl = readStoredString(
    config.serverUrl,
    DEFAULT_T3CODE_PROVIDER_SETTINGS.serverUrl,
  ).trim() || DEFAULT_T3CODE_SERVER_URL;

  return {
    accessToken: readStoredString(config.accessToken, DEFAULT_T3CODE_PROVIDER_SETTINGS.accessToken).trim(),
    autoStartLocalServer: readStoredBoolean(
      config.autoStartLocalServer,
      DEFAULT_T3CODE_PROVIDER_SETTINGS.autoStartLocalServer,
    ),
    cliPath: readStoredString(config.cliPath, DEFAULT_T3CODE_PROVIDER_SETTINGS.cliPath),
    deviceBound: readStoredBoolean(config.deviceBound, false),
    discoveredModels,
    enabled: readStoredBoolean(config.enabled, DEFAULT_T3CODE_PROVIDER_SETTINGS.enabled),
    environmentHash: readStoredString(
      config.environmentHash,
      DEFAULT_T3CODE_PROVIDER_SETTINGS.environmentHash,
    ),
    environmentId: readStoredString(
      config.environmentId,
      DEFAULT_T3CODE_PROVIDER_SETTINGS.environmentId,
    ).trim(),
    environmentVariables: readStoredString(
      config.environmentVariables,
      DEFAULT_T3CODE_PROVIDER_SETTINGS.environmentVariables,
    ),
    modelAliases: normalizeStringRecord(config.modelAliases),
    preferredThinkingByModel: normalizeStringRecord(config.preferredThinkingByModel),
    serverUrl,
    thinkingOptionIdByModel: normalizeStringRecord(config.thinkingOptionIdByModel),
    thinkingOptionsByModel: normalizeT3CodeThinkingOptionsByModel(config.thinkingOptionsByModel),
    tokenExpiresAt: readStoredFiniteNonNegativeNumber(
      config.tokenExpiresAt,
      DEFAULT_T3CODE_PROVIDER_SETTINGS.tokenExpiresAt,
    ),
    visibleModels: normalizeStringList(config.visibleModels),
  };
}

/**
 * Applies updates to a stored T3 Code configuration in place. Keys the writer
 * does not own are retained.
 */
export function updateT3CodeConfig(
  config: Record<string, unknown>,
  updates: Partial<T3CodeProviderSettings>,
): T3CodeProviderSettings {
  const current = decodeT3CodeConfig(config);
  const nextDiscoveredModels = 'discoveredModels' in updates
    ? normalizeT3CodeDiscoveredModels(updates.discoveredModels)
    : current.discoveredModels;
  const nextThinkingOptionsByModel = 'thinkingOptionsByModel' in updates
    ? normalizeT3CodeThinkingOptionsByModel(updates.thinkingOptionsByModel)
    : current.thinkingOptionsByModel;
  const nextThinkingOptionIdByModel = 'thinkingOptionIdByModel' in updates
    ? normalizeStringRecord(updates.thinkingOptionIdByModel)
    : current.thinkingOptionIdByModel;
  const nextVisibleModels = normalizeStringList(
    updates.visibleModels ?? current.visibleModels,
  );
  const nextModelAliases = pruneRecordToKeys(
    normalizeStringRecord(updates.modelAliases ?? current.modelAliases),
    nextVisibleModels,
  );
  const nextPreferredThinkingByModel = normalizeStringRecord(
    updates.preferredThinkingByModel ?? current.preferredThinkingByModel,
  );
  const nextServerUrl = (
    typeof updates.serverUrl === 'string'
      ? updates.serverUrl.trim()
      : current.serverUrl
  ) || DEFAULT_T3CODE_SERVER_URL;
  const nextAccessToken = typeof updates.accessToken === 'string'
    ? updates.accessToken.trim()
    : current.accessToken;
  const nextEnvironmentId = typeof updates.environmentId === 'string'
    ? updates.environmentId.trim()
    : current.environmentId;
  const nextTokenExpiresAt = 'tokenExpiresAt' in updates
    ? readStoredFiniteNonNegativeNumber(updates.tokenExpiresAt, 0)
    : current.tokenExpiresAt;

  const next: T3CodeProviderSettings = {
    ...current,
    ...updates,
    accessToken: nextAccessToken,
    deviceBound: readStoredBoolean(updates.deviceBound, current.deviceBound),
    discoveredModels: nextDiscoveredModels,
    environmentId: nextEnvironmentId,
    modelAliases: nextModelAliases,
    preferredThinkingByModel: nextPreferredThinkingByModel,
    serverUrl: nextServerUrl,
    thinkingOptionIdByModel: nextThinkingOptionIdByModel,
    thinkingOptionsByModel: nextThinkingOptionsByModel,
    tokenExpiresAt: nextTokenExpiresAt,
    visibleModels: nextVisibleModels,
  };

  Object.assign(config, {
    accessToken: next.accessToken,
    autoStartLocalServer: next.autoStartLocalServer,
    cliPath: next.cliPath,
    deviceBound: next.deviceBound,
    discoveredModels: next.discoveredModels,
    enabled: next.enabled,
    environmentHash: next.environmentHash,
    environmentId: next.environmentId,
    environmentVariables: next.environmentVariables,
    modelAliases: next.modelAliases,
    preferredThinkingByModel: next.preferredThinkingByModel,
    serverUrl: next.serverUrl,
    thinkingOptionIdByModel: next.thinkingOptionIdByModel,
    thinkingOptionsByModel: next.thinkingOptionsByModel,
    tokenExpiresAt: next.tokenExpiresAt,
    visibleModels: next.visibleModels,
  });

  return next;
}
