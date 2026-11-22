import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { createEnvironmentRuntimeInputFingerprint } from '../../../core/providers/settings/RuntimeInputFingerprint';
import type {
  ProviderEnvironmentReconciliation,
  ProviderSettingsReconciler,
} from '../../../core/providers/types';
import { DEFAULT_T3CODE_SERVER_URL } from '../config';
import {
  getT3CodeProviderSettings,
  updateT3CodeProviderSettings,
} from '../settings';

export const t3codeSettingsReconciler = {
  reconcileModelWithEnvironment(
    settings: Record<string, unknown>,
  ): ProviderEnvironmentReconciliation {
    const envText = getRuntimeEnvironmentText(settings, 't3code');
    const t3codeSettings = getT3CodeProviderSettings(settings);
    const savedHash = t3codeSettings.environmentHash;
    const hasFingerprintInputs = Boolean(
      t3codeSettings.accessToken
      || t3codeSettings.environmentId
      || t3codeSettings.serverUrl !== DEFAULT_T3CODE_SERVER_URL
      || envText.trim(),
    );

    if (!savedHash && !hasFingerprintInputs) {
      return { changed: false };
    }

    const currentHash = createEnvironmentRuntimeInputFingerprint(envText, {
      serverUrl: t3codeSettings.serverUrl,
      environmentId: t3codeSettings.environmentId,
      hasToken: t3codeSettings.accessToken ? '1' : '0',
      tokenExpiresAt: String(t3codeSettings.tokenExpiresAt),
    });
    if (currentHash === savedHash) {
      return { changed: false };
    }

    updateT3CodeProviderSettings(settings, { environmentHash: currentHash });
    return { changed: true };
  },
} satisfies ProviderSettingsReconciler;
