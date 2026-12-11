import { trimmedStringOrUndefined } from '@/utils/plainData';
/** Steps before `endStep` of an ancestor session; a fork's own transcript holds only steps from that index on. */
export interface AntigravityInheritedHistory {
  readonly endStep: number;
  readonly sessionId: string;
}

/** Where a fork starts natively on its first send: after the turn containing step `resumeAt` of `sessionId`. */
export interface AntigravityForkSource {
  readonly resumeAt: string;
  readonly sessionId: string;
}

export interface AntigravityProviderState {
  /** A fork not yet created natively; its first send forks the source in place of creating a session. */
  forkSource?: AntigravityForkSource;
  /** A native fork not yet bound as the session, written by earlier versions; execution resumes it. */
  forkSessionId?: string;
  /** Recovery-only locator of a retired native session; never a resume seed. */
  historySessionId?: string;
  /** Ancestor transcripts a fork inherited, oldest first. Kept for the conversation's lifetime. */
  inheritedHistory?: readonly AntigravityInheritedHistory[];
}

export const ANTIGRAVITY_PROVIDER_STATE_KEYS = [
  'forkSessionId',
  'forkSource',
  'historySessionId',
  'inheritedHistory',
  'nativeConversationContextEstablished', // Retired marker written by earlier versions; dropped on the next write.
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

function parseForkSource(value: unknown): AntigravityForkSource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const resumeAt = trimmedStringOrUndefined((value as Record<string, unknown>).resumeAt);
  const sessionId = trimmedStringOrUndefined((value as Record<string, unknown>).sessionId);
  return resumeAt && sessionId ? { resumeAt, sessionId } : undefined;
}

export function parseAntigravityProviderState(value: unknown): AntigravityProviderState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const forkSessionId = trimmedStringOrUndefined(record.forkSessionId);
  const forkSource = parseForkSource(record.forkSource);
  const historySessionId = trimmedStringOrUndefined(record.historySessionId);
  const inheritedHistory = parseInheritedHistory(record.inheritedHistory);
  return {
    ...(forkSessionId ? { forkSessionId } : {}),
    ...(forkSource ? { forkSource } : {}),
    ...(historySessionId ? { historySessionId } : {}),
    ...(inheritedHistory ? { inheritedHistory } : {}),
  };
}

export function buildPersistedAntigravityProviderState(
  state: AntigravityProviderState,
): AntigravityProviderState | undefined {
  const persisted = parseAntigravityProviderState(state);
  return Object.keys(persisted).length > 0 ? persisted : undefined;
}
