import type { ProviderCapabilities } from '../../core/providers/types';

export const ROVO_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'rovo',
  supportsResponseThroughput: false,
  supportsNativeHistory: false,
  supportsEphemeralSessions: false,
  supportsFork: false,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: false,
  reasoningControl: 'none',
});
