import { Notice } from 'obsidian';

import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';

import type { ProviderModelCatalog } from '../../../core/providers/models/ProviderModelCatalog';
import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import type { ProviderSettingsTabRenderer } from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { renderProviderEnablementSetting } from '../../../shared/settings/ProviderEnablementSetting';
import {
  renderLastEnabledProviderWarning,
  renderProviderModelEnablementWarning,
} from '../../../shared/settings/ProviderModelEnablementWarning';
import { renderProviderModelsSection } from '../../../shared/settings/ProviderModelsSection';
import { DEFAULT_T3CODE_SERVER_URL } from '../config';
import {
  exchangeT3PairingCode,
  normalizeT3ServerOrigin,
} from '../rpc/T3CodeAuth';
import type { T3CodeServerService } from '../rpc/T3CodeServerService';
import { getT3CodeConnectionFromConfig } from '../runtime/T3CodeModels';
import {
  getT3CodeProviderSettings,
  updateT3CodeProviderSettings,
} from '../settings';

export function createT3CodeSettingsTabRenderer(deps: {
  modelCatalog: ProviderModelCatalog;
  serverService: T3CodeServerService;
}): ProviderSettingsTabRenderer {
  let serverUrlDraft: string | null = null;
  let pairingInputDraft = '';

  return {
    render(container, context) {
      const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;

      const lastProviderWarning = renderLastEnabledProviderWarning(container);

      const modelWarning = renderProviderModelEnablementWarning(container, context, {
        getHasEnabledModels: () => getT3CodeProviderSettings(settingsBag).visibleModels.length > 0,
        getIsEnabled: () => getT3CodeProviderSettings(settingsBag).enabled,
        providerId: 't3code',
        providerName: 'T3 Code',
      });

      renderProviderEnablementSetting({
        container,
        description: t('settings.t3code.enableDesc'),
        getValue: () => getT3CodeProviderSettings(settingsBag).enabled,
        name: t('settings.providerEnablement.name', { provider: 'T3 Code' }),
        onChange: async (value) => {
          if (!ProviderSettingsCoordinator.canApplyProviderEnablement(
            settingsBag,
            't3code',
            value,
          )) {
            lastProviderWarning.showFor();
            return;
          }

          let accepted = true;
          await context.plugin.runProviderExecutionTransition(['t3code'], async () => {
            await context.plugin.mutateSettings((settings) => {
              accepted = ProviderSettingsCoordinator.applyProviderEnablement(
                settings,
                't3code',
                value,
              );
            });
          });
          if (accepted) {
            lastProviderWarning.hide();
          } else {
            lastProviderWarning.showFor();
          }
          modelWarning.context.notifyProviderModelOptionsChanged('t3code');
        },
      });

      new AccessibleSetting(container)
        .setName(t('settings.t3code.connectionHeading'))
        .setHeading();

      const statusSetting = new AccessibleSetting(container)
        .setName(t('settings.t3code.connectionStatusName'));

      const refreshStatusDescription = () => {
        const current = getT3CodeProviderSettings(settingsBag);
        if (!current.accessToken) {
          statusSetting.setDesc(t('settings.t3code.statusUnpaired'));
        } else if (!current.deviceBound && current.tokenExpiresAt > 0
          && current.tokenExpiresAt <= Date.now() + 5_000) {
          statusSetting.setDesc(t('settings.t3code.statusExpired'));
        } else {
          statusSetting.setDesc(t('settings.t3code.statusPaired', { url: current.serverUrl }));
        }
      };
      refreshStatusDescription();

      let serverUrlInputEl: HTMLInputElement | null = null;
      new AccessibleSetting(container)
        .setName(t('settings.t3code.serverUrlName'))
        .setDesc(t('settings.t3code.serverUrlDesc'))
        .addText((text) => {
          serverUrlInputEl = text.inputEl;
          const initial = serverUrlDraft ?? getT3CodeProviderSettings(settingsBag).serverUrl;
          text
            .setPlaceholder(DEFAULT_T3CODE_SERVER_URL)
            .setValue(initial)
            .onChange((value) => {
              serverUrlDraft = value;
            });
          text.inputEl.addEventListener('blur', () => {
            const candidate = (serverUrlDraft ?? text.getValue()).trim() || DEFAULT_T3CODE_SERVER_URL;
            try {
              const normalized = normalizeT3ServerOrigin(candidate);
              serverUrlDraft = null;
              text.setValue(normalized);
              void context.plugin.applyProviderRuntimeSettings(
                ['t3code'],
                (settings) => {
                  const previous = getT3CodeProviderSettings(settings);
                  if (previous.serverUrl !== normalized) {
                    updateT3CodeProviderSettings(settings, {
                      serverUrl: normalized,
                      accessToken: '',
                      tokenExpiresAt: 0,
                      environmentId: '',
                      deviceBound: false,
                    });
                  }
                },
                () => deps.serverService.clearCaches(),
              ).then(() => {
                refreshStatusDescription();
              });
            } catch (error) {
              new Notice(error instanceof Error ? error.message : String(error));
            }
          });
        });

      new AccessibleSetting(container)
        .setName(t('settings.t3code.autoStartName'))
        .setDesc(t('settings.t3code.autoStartDesc'))
        .addToggle((toggle) => {
          bindCommittedControl(
            toggle,
            () => getT3CodeProviderSettings(settingsBag).autoStartLocalServer,
            async (value) => {
              await context.plugin.mutateSettings((settings) => {
                updateT3CodeProviderSettings(settings, { autoStartLocalServer: value });
              });
            },
          );
        });

      let pairingTextInput: HTMLInputElement | null = null;
      new AccessibleSetting(container)
        .setName(t('settings.t3code.pairingName'))
        .setDesc(t('settings.t3code.pairingDesc'))
        .addText((text) => {
          pairingTextInput = text.inputEl;
          text
            .setPlaceholder(t('settings.t3code.pairingPlaceholder'))
            .setValue(pairingInputDraft)
            .onChange((value) => {
              pairingInputDraft = value;
            });
        })
        .addButton((button) => {
          button.buttonEl.type = 'button';
          button
            .setButtonText(t('settings.t3code.pairButton'))
            .setCta()
            .onClick(async () => {
              const rawInput = pairingInputDraft.trim();
              const fallbackUrl = (serverUrlDraft ?? getT3CodeProviderSettings(settingsBag).serverUrl).trim()
                || DEFAULT_T3CODE_SERVER_URL;
              button.setDisabled(true);
              try {
                const paired = await exchangeT3PairingCode(rawInput, {
                  fallbackServerUrl: fallbackUrl,
                });
                await context.plugin.applyProviderRuntimeSettings(
                  ['t3code'],
                  (settings) => {
                    updateT3CodeProviderSettings(settings, {
                      serverUrl: paired.serverUrl,
                      accessToken: paired.accessToken,
                      tokenExpiresAt: paired.tokenExpiresAt,
                      environmentId: paired.environmentId,
                      deviceBound: paired.deviceBound === true,
                    });
                  },
                  () => deps.serverService.clearCaches(),
                );
                pairingInputDraft = '';
                serverUrlDraft = null;
                if (pairingTextInput) pairingTextInput.value = '';
                if (serverUrlInputEl) serverUrlInputEl.value = paired.serverUrl;
                refreshStatusDescription();
                new Notice(t('settings.t3code.pairSuccess', { label: paired.label }));
                await deps.modelCatalog.refresh({ force: true });
                modelPicker.refresh();
              } catch (error) {
                new Notice(error instanceof Error ? error.message : String(error));
              } finally {
                button.setDisabled(false);
              }
            });
        })
        .addButton((button) => {
          button.buttonEl.type = 'button';
          button
            .setButtonText(t('settings.t3code.testConnectionButton'))
            .onClick(async () => {
              button.setDisabled(true);
              try {
                const connection = getT3CodeConnectionFromConfig(
                  getT3CodeProviderSettings(settingsBag) as unknown as Record<string, unknown>,
                );
                await deps.serverService.verifyConnection(connection);
                refreshStatusDescription();
                new Notice(t('settings.t3code.testConnectionSuccess'));
              } catch (error) {
                new Notice(error instanceof Error ? error.message : String(error));
              } finally {
                button.setDisabled(false);
              }
            });
        });

      new AccessibleSetting(container)
        .setName(t('settings.t3code.modelsHeading'))
        .setHeading();
      const modelPicker = renderProviderModelsSection(
        container,
        't3code',
        'T3 Code',
        deps.modelCatalog,
        () => modelWarning.refresh(),
        t('settings.t3code.emptyModels'),
      );

      return {
        refresh() {
          refreshStatusDescription();
          modelPicker.refresh();
        },
        dispose() {
          modelPicker.dispose();
        },
      };
    },
  };
}
