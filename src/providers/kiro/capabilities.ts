import type { ProviderCapabilities } from '../../core/providers/types';

/**
 * Kiro CLI provider capabilities.
 * Based on Kiro CLI V3 agent harness features.
 */
export const KIRO_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'kiro',
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  rewindModes: Object.freeze([] as const), // Kiro doesn't support rewind yet
  supportsFork: false,
  supportsProviderCommands: true, // /guide, /context, /model, etc.
  supportsImageAttachments: true,
  supportsTurnSteer: false,
  supportsFastMode: false,
  supportsAutoReviewOverride: false,
  supportsResponseThroughput: false,
  reasoningControl: 'effort', // Kiro supports --effort flag (low, medium, high, xhigh, max)
});
