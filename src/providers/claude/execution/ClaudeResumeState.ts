import type { ProviderNativeResumeSeed } from '../../../core/execution';
import type { ClaudeNativeResume } from './ClaudeExecutionRequestEncoder';

/** Persisted provider-state keys owned by the resume state. */
export interface ClaudeResumeStateStore {
  get(key: string): unknown;
  has(key: string): boolean;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

/**
 * Native resume target and pending fork for one Claude session. The session owns the persisted provider-state record; this
 * class writes only the keys that describe resume.
 */
export class ClaudeResumeState {
  private target:
    | { phase: 'empty' }
    | { phase: 'fork'; sessionId: string; resumeAt: string }
    | { phase: 'session'; sessionId: string; resumeAt?: string };

  constructor(
    seed: ProviderNativeResumeSeed | undefined,
    private readonly store: ClaudeResumeStateStore,
    private readonly nativePersistenceDisabled: boolean,
  ) {
    const forkSource = getValidForkSource(store.get('forkSource'));
    const persistedSessionId = store.get('providerSessionId');
    const establishedSessionId = seed?.providerSessionId
      ?? (typeof persistedSessionId === 'string'
        ? persistedSessionId
        : undefined);
    if (forkSource && !establishedSessionId) {
      this.target = {
        phase: 'fork', sessionId: forkSource.sessionId, resumeAt: seed?.resumeCheckpoint ?? forkSource.resumeAt,
      };
    } else if (establishedSessionId !== undefined) {
      this.target = {
        phase: 'session', sessionId: establishedSessionId, resumeAt: seed?.resumeCheckpoint ?? forkSource?.resumeAt,
      };
    } else {
      this.target = { phase: 'empty' };
    }
  }

  get providerSessionId(): string | null {
    return this.target.phase === 'session' ? this.target.sessionId : null;
  }

  getNativeResume(): ClaudeNativeResume {
    const target = this.target;
    if (target.phase === 'empty' || !target.sessionId) return {};
    if (this.nativePersistenceDisabled && target.phase !== 'fork') return {};
    return {
      sessionId: target.sessionId,
      ...(target.resumeAt ? { resumeAt: target.resumeAt } : {}),
      ...(target.phase === 'fork' ? { fork: true } : {}),
    };
  }

  getNativeResumeSessionId(): string | null {
    return this.target.phase === 'empty' ? null : this.target.sessionId;
  }

  /** Records the session Claude reported; an unexpected switch keeps the earlier one readable as history. */
  capture(sessionId: string, activeRunNativeFork: boolean | undefined): void {
    if (this.nativePersistenceDisabled) {
      this.target = this.target.phase === 'session'
        ? { phase: 'session', sessionId: this.target.sessionId }
        : { phase: 'empty' };
      this.store.delete('forkSource');
      return;
    }
    const previousProviderSessionId = this.getNativeResumeSessionId();
    const nativeFork = activeRunNativeFork ?? (this.target.phase === 'fork');
    if (
      previousProviderSessionId
      && previousProviderSessionId !== sessionId
      && !nativeFork
    ) {
      const storedPriorIds = this.store.get('previousProviderSessionIds');
      const priorIds = Array.isArray(storedPriorIds)
        ? storedPriorIds.filter(
          (value): value is string => typeof value === 'string',
        )
        : [];
      this.store.set('previousProviderSessionIds', [
        ...new Set([...priorIds, previousProviderSessionId]),
      ]);
    }
    this.target = { phase: 'session', sessionId };
    this.store.set('providerSessionId', sessionId);
    if (this.store.has('forkSource')) {
      this.store.delete('forkSource');
    }
  }
}

function getValidForkSource(value: unknown): {
  sessionId: string;
  resumeAt: string;
} | null {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
  ) {
    return null;
  }
  const record = value as Record<string, unknown>;
  return typeof record.sessionId === 'string'
    && typeof record.resumeAt === 'string'
    ? {
      sessionId: record.sessionId,
      resumeAt: record.resumeAt,
    }
    : null;
}
