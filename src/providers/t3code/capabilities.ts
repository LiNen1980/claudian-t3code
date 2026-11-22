import type { ProviderCapabilities } from '../../core/providers/types';

export const T3CODE_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 't3code',
  supportsResponseThroughput: false,
  supportsNativeHistory: true,
  startsSharedRuntimeOnTabPresence: false,
  supportsEphemeralSessions: true,
  supportsRewind: false,
  supportsFork: false,
  supportsProviderCommands: false,
  supportsImageAttachments: true,
  supportsTurnSteer: false,
  reasoningControl: 'effort',
});
