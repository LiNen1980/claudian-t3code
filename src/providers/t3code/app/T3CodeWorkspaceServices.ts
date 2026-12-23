import type { ProviderHost } from '../../../core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import { decodeT3CodeConfig, updateT3CodeConfig } from '../config';
import { T3CodeExecutionSession } from '../execution/T3CodeExecutionSession';
import { isLocalT3ServerUrl } from '../rpc/T3CodeLocalLauncher';
import { T3CodeServerService } from '../rpc/T3CodeServerService';
import { createT3CodeModels, getT3CodeConnectionFromConfig } from '../runtime/T3CodeModels';
import { getT3CodeProviderSettings } from '../settings';
import { createT3CodeSettingsTabRenderer } from '../ui/T3CodeSettingsTab';

const RENEWAL_POLL_MS = 60_000;

export interface T3CodeWorkspaceServices extends ProviderWorkspaceServices {
  serverService: T3CodeServerService;
}

export async function createT3CodeWorkspaceServices(
  plugin: ProviderHost,
): Promise<T3CodeWorkspaceServices> {
  const runtimeHost = plugin.getRuntimeHost('t3code');
  const readConnection = () => getT3CodeConnectionFromConfig(runtimeHost.config);
  const serverService = new T3CodeServerService({
    sessionStore: {
      read: readConnection,
      replace: (previous, renewed) => runtimeHost.updateConfig((config) => {
        const current = decodeT3CodeConfig(config);
        if (
          !current.enabled
          || !current.deviceBound
          || current.accessToken !== previous.accessToken
          || current.serverUrl !== previous.serverUrl
          || current.environmentId !== previous.environmentId
        ) {
          return false;
        }
        updateT3CodeConfig(config, {
          accessToken: renewed.accessToken,
          tokenExpiresAt: renewed.tokenExpiresAt,
        });
        return true;
      }),
    },
  });
  const modelCatalog = createT3CodeModels(runtimeHost, serverService);

  const maybeAutoStartLocalServer = async (): Promise<void> => {
    const settings = getT3CodeProviderSettings(plugin.settings);
    if (!settings.enabled || !settings.autoStartLocalServer || !isLocalT3ServerUrl(settings.serverUrl)) {
      return;
    }
    try {
      await serverService.ensureLocalServerStarted(settings.serverUrl);
    } catch {
      // Best-effort background launch on startup; execution surfaces any connection errors.
    }
  };

  const renewIfEnabled = async (): Promise<void> => {
    if (!getT3CodeProviderSettings(plugin.settings).enabled) return;
    try {
      await serverService.renewInBackground(readConnection());
    } catch {
      // The next authenticated action reports pairing errors. Transient outages are retried.
    }
  };
  const startRuntime = async (): Promise<void> => {
    await maybeAutoStartLocalServer();
    await renewIfEnabled();
  };
  void startRuntime();
  const renewalTimer = typeof window === 'undefined'
    ? undefined
    : window.setInterval(() => { void renewIfEnabled(); }, RENEWAL_POLL_MS);

  const unregisterSessionHook = plugin.executionLifecycleRegistry.registerTransitionHook('t3code', {
    preserveSessions: session => (
      getT3CodeProviderSettings(plugin.settings).enabled
      && session instanceof T3CodeExecutionSession
    ),
    beforeTransition: () => {
      serverService.clearCaches();
    },
    afterTransition: () => {},
  });

  const unregisterModels = plugin.executionLifecycleRegistry.registerTransitionHook('t3code', {
    beforeTransition: () => modelCatalog.beginTransition(),
    afterTransition: () => modelCatalog.endTransition(),
  });

  return {
    modelCatalog,
    serverService,
    startRuntime,
    settingsTabRenderer: createT3CodeSettingsTabRenderer({
      modelCatalog,
      serverService,
    }),
    dispose: async () => {
      if (renewalTimer !== undefined) window.clearInterval(renewalTimer);
      unregisterSessionHook();
      unregisterModels();
      await Promise.all([
        serverService.dispose(),
        modelCatalog.dispose(),
      ]);
    },
  };
}

export const t3codeWorkspaceRegistration: ProviderWorkspaceRegistration<T3CodeWorkspaceServices> = {
  initialize: async ({ plugin }) => createT3CodeWorkspaceServices(plugin),
};

export function maybeGetT3CodeWorkspaceServices(): T3CodeWorkspaceServices | null {
  return ProviderWorkspaceRegistry.getServices('t3code') as T3CodeWorkspaceServices | null;
}

export function getT3CodeWorkspaceServices(): T3CodeWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices('t3code') as T3CodeWorkspaceServices;
}
