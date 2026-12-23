import {
  createConfigCatalogStore,
  ProviderModelCatalogController,
} from '../../../core/providers/models/ProviderModelCatalog';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { decodeT3CodeConfig, updateT3CodeConfig } from '../config';
import { splitT3CodeModelLabel } from '../models';
import type { T3CodeServerService } from '../rpc/T3CodeServerService';
import type { T3CodeConnectionConfig } from '../types';

export function getT3CodeConnectionFromConfig(
  config: Readonly<Record<string, unknown>>,
): T3CodeConnectionConfig {
  const decoded = decodeT3CodeConfig(config);
  return {
    serverUrl: decoded.serverUrl,
    accessToken: decoded.accessToken,
    tokenExpiresAt: decoded.tokenExpiresAt,
    environmentId: decoded.environmentId,
    deviceBound: decoded.deviceBound,
  };
}

export function createT3CodeModels(
  host: ProviderRuntimeHost,
  serverService: T3CodeServerService,
): ProviderModelCatalogController {
  return new ProviderModelCatalogController({
    providerName: 'T3 Code',
    store: createConfigCatalogStore(host, {
      update: (config, _selection, patch) => {
        updateT3CodeConfig(config, patch);
      },
      read: config => {
        const current = decodeT3CodeConfig(config);
        return {
          enabled: current.enabled,
          models: [...current.discoveredModels]
            .sort((left, right) => left.label.localeCompare(right.label))
            .map(model => {
              const { modelLabel, providerLabel } = splitT3CodeModelLabel(model.label || model.rawId);
              return {
                id: model.rawId,
                name: modelLabel,
                description: model.description,
                providerKey: model.rawId.split('/')[0],
                providerLabel,
              };
            }),
          selectedIds: current.visibleModels,
          aliases: current.modelAliases,
        };
      },
    }),
    discover: async (signal) => {
      const connection = getT3CodeConnectionFromConfig(host.config);
      const result = await serverService.fetchModelCatalog(connection, signal);
      await host.updateConfig((config) => {
        updateT3CodeConfig(config, {
          discoveredModels: result.discoveredModels,
          thinkingOptionsByModel: result.thinkingOptionsByModel,
          thinkingOptionIdByModel: result.thinkingOptionIdByModel,
        });
        return true;
      });
      return { changed: true };
    },
  });
}
