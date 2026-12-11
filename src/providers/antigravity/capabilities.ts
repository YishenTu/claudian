import type { ProviderCapabilities } from '../../core/providers/types';

/**
 * agy's ACP server has no non-persistent sessions or rewind; it forks after a reply's turn, so a conversation rewind
 * continues in a fork that ends before the prompt.
 */
export const ANTIGRAVITY_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'antigravity',
  rewindModes: Object.freeze(['conversation'] as const),
  supportsResponseThroughput: false,
  supportsNativeHistory: true,
  supportsEphemeralSessions: false,
  supportsFork: true,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: true,
  reasoningControl: 'effort',
});
