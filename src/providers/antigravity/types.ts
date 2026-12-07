import { trimmedStringOrUndefined } from '@/utils/plainData';
/** Steps before `endStep` of an ancestor session; a fork's own transcript holds only steps from that index on. */
export interface AntigravityInheritedHistory {
  readonly endStep: number;
  readonly sessionId: string;
}

export interface AntigravityProviderState {
  /** A native fork not yet bound as the session; execution resumes it in place of creating one. */
  forkSessionId?: string;
  /** Recovery-only locator of a retired native session; never a resume seed. */
  historySessionId?: string;
  /** Ancestor transcripts a fork inherited, oldest first. Kept for the conversation's lifetime. */
  inheritedHistory?: readonly AntigravityInheritedHistory[];
  /** False until a new native session accepts its first prompt; until then history is replayed inline. */
  nativeConversationContextEstablished?: boolean;
}

export const ANTIGRAVITY_PROVIDER_STATE_KEYS = [
  'forkSessionId',
  'historySessionId',
  'inheritedHistory',
  'nativeConversationContextEstablished',
] as const;

function parseInheritedHistory(value: unknown): AntigravityInheritedHistory[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const segments: AntigravityInheritedHistory[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return undefined;
    const sessionId = trimmedStringOrUndefined((entry as Record<string, unknown>).sessionId);
    const endStep = (entry as Record<string, unknown>).endStep;
    if (!sessionId || typeof endStep !== 'number' || !Number.isInteger(endStep) || endStep < 0) return undefined;
    segments.push({ endStep, sessionId });
  }
  return segments.length > 0 ? segments : undefined;
}

export function parseAntigravityProviderState(value: unknown): AntigravityProviderState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const forkSessionId = trimmedStringOrUndefined(record.forkSessionId);
  const historySessionId = trimmedStringOrUndefined(record.historySessionId);
  const inheritedHistory = parseInheritedHistory(record.inheritedHistory);
  return {
    ...(forkSessionId ? { forkSessionId } : {}),
    ...(historySessionId ? { historySessionId } : {}),
    ...(inheritedHistory ? { inheritedHistory } : {}),
    ...(typeof record.nativeConversationContextEstablished === 'boolean'
      ? { nativeConversationContextEstablished: record.nativeConversationContextEstablished }
      : {}),
  };
}

export function buildPersistedAntigravityProviderState(
  state: AntigravityProviderState,
): AntigravityProviderState | undefined {
  const persisted = parseAntigravityProviderState(state);
  return Object.keys(persisted).length > 0 ? persisted : undefined;
}
