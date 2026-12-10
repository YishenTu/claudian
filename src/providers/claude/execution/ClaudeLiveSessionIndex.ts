/** What the index reads from an open Claude session; each session stays the owner of both facts. */
export interface ClaudeLiveSession {
  readonly providerSessionId: string | null;
  /** A live background task was launched in the transcript up to `checkpoint`. */
  hasLiveBackgroundTaskWithin(checkpoint: string): boolean;
}

/**
 * The Claude sessions open in this plugin, so a fork's first send can tell whether its source process still runs
 * background work its fork point shows unfinished. Claude Code decides a resumed transcript's unfinished background
 * tasks ended unless it is told the source is alive, and that marker also skips copying the source's file-history
 * snapshots, so it is set only when needed.
 */
export class ClaudeLiveSessionIndex {
  readonly #sessions = new Set<ClaudeLiveSession>();

  add(session: ClaudeLiveSession): () => void {
    this.#sessions.add(session);
    return () => { this.#sessions.delete(session); };
  }

  runsBackgroundWorkWithin(providerSessionId: string, checkpoint: string): boolean {
    for (const session of this.#sessions) {
      if (session.providerSessionId === providerSessionId && session.hasLiveBackgroundTaskWithin(checkpoint)) return true;
    }
    return false;
  }
}
