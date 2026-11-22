import { selectModelMetadata } from '../../core/providers/models/selectedModelMetadata';
import { getProviderConfig, setProviderConfig } from '../../core/providers/providerConfig';
import {
  decodeT3CodeConfig,
  type T3CodeProviderSettings,
  updateT3CodeConfig,
} from './config';
import type { T3CodeThinkingOptionsByModel } from './models';

/** Reads T3 Code's configuration from the settings document. */
export function getT3CodeProviderSettings(
  settings: Record<string, unknown>,
): T3CodeProviderSettings {
  return decodeT3CodeConfig(getProviderConfig(settings, 't3code'));
}

/** Writes T3 Code's configuration into the settings document. */
export function updateT3CodeProviderSettings(
  settings: Record<string, unknown>,
  updates: Partial<T3CodeProviderSettings>,
): T3CodeProviderSettings {
  const config = getProviderConfig(settings, 't3code');
  const next = updateT3CodeConfig(config, updates);
  setProviderConfig(settings, 't3code', config);
  return next;
}

function pruneThinkingOptionsToPersistedSelections(
  next: T3CodeProviderSettings,
): T3CodeThinkingOptionsByModel {
  const persistableRawIds = new Set(next.visibleModels);
  const pruned: T3CodeThinkingOptionsByModel = {};
  for (const rawId of persistableRawIds) {
    const options = Object.hasOwn(next.thinkingOptionsByModel, rawId)
      ? next.thinkingOptionsByModel[rawId]
      : undefined;
    if (options) {
      Object.defineProperty(pruned, rawId, {
        value: options.map(option => ({ ...option })),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return pruned;
}

export function projectT3CodeModelSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const current = getT3CodeProviderSettings(settings);
  const visibleModels = current.visibleModels;
  const selected = new Set(visibleModels);
  const config: Record<string, unknown> = {
    ...getProviderConfig(settings, 't3code'),
    visibleModels,
    modelAliases: selectModelMetadata(current.modelAliases, selected),
    preferredThinkingByModel: selectModelMetadata(current.preferredThinkingByModel, selected),
    thinkingOptionsByModel: pruneThinkingOptionsToPersistedSelections(current),
    thinkingOptionIdByModel: selectModelMetadata(current.thinkingOptionIdByModel, selected),
    selectedModels: current.discoveredModels.filter(model => selected.has(model.rawId)),
  };
  delete config.discoveredModels;
  return config;
}
