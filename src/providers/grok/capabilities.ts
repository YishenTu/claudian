import type { ProviderCapabilities } from '../../core/providers/types';

export const GROK_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'grok',
  supportsResponseThroughput: true,
  supportsNativeHistory: true,
  // Grok saves every session; one Claudian does not keep is deleted once its execution session is disposed.
  supportsEphemeralSessions: true,
  rewindModes: Object.freeze(['conversation', 'code-and-conversation'] as const),
  supportsFork: true,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: true,
  reasoningControl: 'effort',
});

/** Grok Build unified rewinds only the conversation, at the prompt it locates by id. */
export const GROK_UNIFIED_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  ...GROK_PROVIDER_CAPABILITIES,
  rewindModes: Object.freeze(['conversation'] as const),
});
