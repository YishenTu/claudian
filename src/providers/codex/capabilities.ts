import type { ProviderCapabilities } from '../../core/providers/types';

export const CODEX_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'codex',
  startsSharedRuntimeOnTabPresence: true,
  supportsResponseThroughput: true,
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  rewindModes: Object.freeze(['conversation'] as const),
  supportsFastMode: true,
  supportsAutoReviewOverride: true,
  supportsFork: true,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: true,
  reasoningControl: 'effort',
});
