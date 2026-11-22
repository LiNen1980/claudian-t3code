import { formatReasoningValueLabel } from '@/core/providers/reasoning';

import type {
  ProviderModelPolicy,
  ProviderUIOption,
} from '../../core/providers/types';
import {
  decodeT3CodeModelId,
  encodeT3CodeModelId,
  isT3CodeModelSelectionId,
  resolveT3CodeDefaultThinkingLevel,
  splitT3CodeModelLabel,
  T3CODE_DEFAULT_THINKING_LEVEL,
} from './models';
import { T3CODE_PERMISSION_MODE_POLICY } from './permissionModes';
import { getT3CodeProviderSettings, updateT3CodeProviderSettings } from './settings';

export const t3codeModelPolicy: ProviderModelPolicy = {
  permissionModes: T3CODE_PERMISSION_MODE_POLICY,

  getModelOptions(settings): ProviderUIOption[] {
    const t3codeSettings = getT3CodeProviderSettings(settings);
    const discoveredModels = new Map(t3codeSettings.discoveredModels.map((model) => {
      const { modelLabel, providerLabel } = splitT3CodeModelLabel(model.label);
      const hasUpstream = model.label.includes('/');
      const option: ProviderUIOption = {
        ...(model.description ? { description: model.description } : {}),
        ...(hasUpstream ? { group: providerLabel } : {}),
        label: Object.hasOwn(t3codeSettings.modelAliases, model.rawId)
          ? t3codeSettings.modelAliases[model.rawId]
          : modelLabel,
        value: encodeT3CodeModelId(model.rawId),
      };
      return [option.value, option];
    }));

    const seenValues = new Set<string>();
    const options: ProviderUIOption[] = [];
    for (const rawModelId of t3codeSettings.visibleModels) {
      const encodedModelId = encodeT3CodeModelId(rawModelId);
      const option = discoveredModels.get(encodedModelId);
      if (option && !seenValues.has(encodedModelId)) {
        seenValues.add(encodedModelId);
        options.push(option);
      }
    }

    return options;
  },

  getDefaultModel(settings: Record<string, unknown>): string | null {
    const current = getT3CodeProviderSettings(settings);
    const rawModelId = current.visibleModels.find(
      id => current.discoveredModels.some(model => model.rawId === id),
    );
    return rawModelId ? encodeT3CodeModelId(rawModelId) : null;
  },

  ownsModel(model: string): boolean {
    return isT3CodeModelSelectionId(model);
  },

  supportsReasoningEffort(model: string, settings: Record<string, unknown>): boolean {
    return getT3CodeThinkingOptions(model, settings).length > 0;
  },

  getReasoningOptions(model: string, settings: Record<string, unknown>): ProviderUIOption[] {
    const options = getT3CodeThinkingOptions(model, settings)
      .filter(option => option.value !== T3CODE_DEFAULT_THINKING_LEVEL);
    return options.map((variant) => ({
      description: variant.description,
      label: formatReasoningValueLabel(variant.label),
      value: variant.value,
    }));
  },

  getDefaultReasoningValue(model: string, settings: Record<string, unknown>): string {
    const rawModelId = decodeT3CodeModelId(model);
    if (!rawModelId) {
      return T3CODE_DEFAULT_THINKING_LEVEL;
    }

    return getDefaultThinkingLevelForModel(rawModelId, settings);
  },

  isDefaultModel(model: string): boolean {
    return isT3CodeModelSelectionId(model);
  },

  applyModelDefaults: applyT3CodeModelDefaults,

  applyModelProjectionDefaults: applyT3CodeModelDefaults,

  applyReasoningSelection(model: string, value: string, settings: unknown): void {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return;
    }

    const settingsBag = settings as Record<string, unknown>;
    const rawModelId = decodeT3CodeModelId(model);
    if (!rawModelId) {
      return;
    }

    const t3codeSettings = getT3CodeProviderSettings(settingsBag);
    const supportedValues = new Set(
      (Object.hasOwn(t3codeSettings.thinkingOptionsByModel, rawModelId)
        ? t3codeSettings.thinkingOptionsByModel[rawModelId]
        : []).map(variant => variant.value),
    );
    const nextPreferredThinkingByModel = {
      ...t3codeSettings.preferredThinkingByModel,
    };

    if (!value || !supportedValues.has(value)) {
      delete nextPreferredThinkingByModel[rawModelId];
    } else {
      Object.defineProperty(nextPreferredThinkingByModel, rawModelId, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    updateT3CodeProviderSettings(settingsBag, {
      preferredThinkingByModel: nextPreferredThinkingByModel,
    });
  },

  normalizeAvailableModelSelection(model: string): string {
    return isT3CodeModelSelectionId(model)
      ? model
      : encodeT3CodeModelId(model);
  },

  normalizeModelVariant: model => model,
};

function applyT3CodeModelDefaults(model: string, settings: unknown): void {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return;
  }

  const settingsBag = settings as Record<string, unknown>;
  const rawModelId = decodeT3CodeModelId(model);
  if (!rawModelId) {
    settingsBag.effortLevel = T3CODE_DEFAULT_THINKING_LEVEL;
    return;
  }

  settingsBag.model = encodeT3CodeModelId(rawModelId);
  settingsBag.effortLevel = getDefaultThinkingLevelForModel(rawModelId, settingsBag);
}

function getDefaultThinkingLevelForModel(
  rawModelId: string,
  settings: Record<string, unknown>,
): string {
  const t3codeSettings = getT3CodeProviderSettings(settings);
  return resolveT3CodeDefaultThinkingLevel(
    Object.hasOwn(t3codeSettings.thinkingOptionsByModel, rawModelId)
      ? t3codeSettings.thinkingOptionsByModel[rawModelId]
      : [],
    Object.hasOwn(t3codeSettings.preferredThinkingByModel, rawModelId)
      ? t3codeSettings.preferredThinkingByModel[rawModelId]
      : undefined,
  );
}

function getT3CodeThinkingOptions(
  model: string,
  settings: Record<string, unknown>,
): ProviderUIOption[] {
  const rawModelId = decodeT3CodeModelId(model);
  if (!rawModelId) {
    return [];
  }

  const t3codeSettings = getT3CodeProviderSettings(settings);
  return Object.hasOwn(t3codeSettings.thinkingOptionsByModel, rawModelId)
    ? t3codeSettings.thinkingOptionsByModel[rawModelId]
    : [];
}
