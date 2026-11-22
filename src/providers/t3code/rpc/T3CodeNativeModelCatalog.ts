import type {
  T3CodeDiscoveredModel,
  T3CodeModelVariant,
  T3CodeThinkingOptionsByModel,
} from '../models';
import type {
  T3OptionDescriptor,
  T3ServerConfigResponse,
  T3ServerModelEntry,
  T3ServerProviderEntry,
} from '../types';

export interface T3CodeNativeModelCatalogResult {
  discoveredModels: T3CodeDiscoveredModel[];
  thinkingOptionsByModel: T3CodeThinkingOptionsByModel;
  thinkingOptionIdByModel: Record<string, string>;
}

const REASONING_OPTION_ID_PATTERN = /effort|reasoning|thought|variant/i;

function findReasoningDescriptor(
  model: T3ServerModelEntry,
  provider: T3ServerProviderEntry,
): T3OptionDescriptor | null {
  const workspaceDescriptors = (provider.workspaceSnapshots ?? [])
    .flatMap(snapshot => snapshot.optionDescriptors ?? []);
  const candidates = [
    ...(model.capabilities?.optionDescriptors ?? []),
    ...workspaceDescriptors,
    ...(provider.optionDescriptors ?? []),
  ];

  for (const descriptor of candidates) {
    if (descriptor.type !== 'select' || !Array.isArray(descriptor.options) || descriptor.options.length === 0) {
      continue;
    }
    if (descriptor.role === 'reasoning' || REASONING_OPTION_ID_PATTERN.test(descriptor.id)) {
      return descriptor;
    }
  }

  return null;
}

export function parseT3ServerModelCatalog(
  config: T3ServerConfigResponse,
): T3CodeNativeModelCatalogResult {
  const providers = Array.isArray(config.providers) ? config.providers : [];
  const discoveredModels: T3CodeDiscoveredModel[] = [];
  const thinkingOptionsByModel: T3CodeThinkingOptionsByModel = {};
  const thinkingOptionIdByModel: Record<string, string> = {};
  const seenRawIds = new Set<string>();

  for (const provider of providers) {
    if (!provider || typeof provider.instanceId !== 'string' || !provider.instanceId.trim()) {
      continue;
    }
    if (provider.enabled === false || provider.status === 'disabled' || provider.availability === 'unavailable') {
      continue;
    }

    const instanceId = provider.instanceId.trim();
    const providerLabel = (provider.displayName || provider.driver || instanceId).trim();
    const models = Array.isArray(provider.models) ? provider.models : [];

    for (const model of models) {
      if (!model || typeof model.slug !== 'string' || !model.slug.trim() || model.isUnavailable) {
        continue;
      }

      const slug = model.slug.trim();
      const rawId = `${instanceId}/${slug}`;
      if (seenRawIds.has(rawId)) {
        continue;
      }
      seenRawIds.add(rawId);

      const modelName = (model.name || model.shortName || slug).trim();
      discoveredModels.push({
        rawId,
        label: `${providerLabel}/${modelName}`,
      });

      const reasoningDescriptor = findReasoningDescriptor(model, provider);
      if (reasoningDescriptor && reasoningDescriptor.options) {
        const variants: T3CodeModelVariant[] = reasoningDescriptor.options
          .filter(option => typeof option.id === 'string' && option.id.trim())
          .map(option => ({
            value: option.id.trim(),
            label: (option.label || option.id).trim(),
          }));

        if (variants.length > 0) {
          Object.defineProperty(thinkingOptionsByModel, rawId, {
            value: variants,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          Object.defineProperty(thinkingOptionIdByModel, rawId, {
            value: reasoningDescriptor.id,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }
  }

  return {
    discoveredModels,
    thinkingOptionsByModel,
    thinkingOptionIdByModel,
  };
}
