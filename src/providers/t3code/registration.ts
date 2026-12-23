import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import {
  getT3CodeWorkspaceServices,
  maybeGetT3CodeWorkspaceServices,
  t3codeWorkspaceRegistration,
} from './app/T3CodeWorkspaceServices';
import { T3CODE_PROVIDER_CAPABILITIES } from './capabilities';
import { t3codeSettingsReconciler } from './env/T3CodeSettingsReconciler';
import { T3CodeExecutionBackend } from './execution/T3CodeExecutionBackend';
import { T3CodeConversationHistoryService } from './history/T3CodeConversationHistoryService';
import {
  getT3CodeProviderSettings,
  projectT3CodeModelSettings,
  updateT3CodeProviderSettings,
} from './settings';
import { t3codeModelPolicy } from './T3CodeModelPolicy';
import { t3codeChatUIConfig } from './ui/T3CodeChatUIConfig';

export const t3codeProviderRegistration: ProviderModule = {
  id: 't3code',
  displayName: 'T3 Code',
  blankTabOrder: 12,
  capabilities: T3CODE_PROVIDER_CAPABILITIES,
  modelPolicy: t3codeModelPolicy,
  chatUIConfig: t3codeChatUIConfig,
  createExecutionBackend: (plugin) => {
    const workspace = getT3CodeWorkspaceServices();
    return new T3CodeExecutionBackend(plugin.getRuntimeHost('t3code'), {
      serverService: workspace.serverService,
    });
  },
  environmentKeyPatterns: [/^T3CODE_/i],
  historyService: new T3CodeConversationHistoryService({
    getServerService: async (context) => {
      if (!maybeGetT3CodeWorkspaceServices()) {
        await context?.ensureWorkspace?.();
      }
      return maybeGetT3CodeWorkspaceServices()?.serverService;
    },
  }),
  isEnabled: (settings) => getT3CodeProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateT3CodeProviderSettings(settings, { enabled }),
  settingsReconciler: t3codeSettingsReconciler,
  settingsStorage: {
    projectPersistedConfig: projectT3CodeModelSettings,
    needsReasoningMetadata(settings) {
      const current = getT3CodeProviderSettings(settings);
      return current.visibleModels.some(id => !current.discoveredModels.some(model => model.rawId === id));
    },
    hostScopedFields: ['serverUrl', 'accessToken', 'tokenExpiresAt', 'environmentId', 'deviceBound'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 't3code');
      const normalized = getT3CodeProviderSettings(stored);
      updateT3CodeProviderSettings(target, normalized);
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 't3code'),
      );
    },
  },
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: t3codeWorkspaceRegistration,
};
