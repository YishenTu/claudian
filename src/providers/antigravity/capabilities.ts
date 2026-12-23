import type { ProviderCapabilities } from '../../core/providers/types';

/**
 * agy stores every session, so Claudian deletes the ones it does not keep. agy has no rewind over ACP; it forks after a
 * reply's turn, so a conversation rewind continues in a fork that ends before the prompt.
 */
export const ANTIGRAVITY_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'antigravity',
  rewindModes: Object.freeze(['conversation'] as const),
  supportsResponseThroughput: true,
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  supportsFork: true,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: true,
  reasoningControl: 'effort',
});
