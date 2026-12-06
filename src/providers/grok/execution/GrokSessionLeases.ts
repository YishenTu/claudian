/** A chat session whose Grok process may hold a native session. */
export interface GrokSessionLeaseHolder {
  /** Closes `sessionId` in its process if that process holds it and runs nothing; true once it is closed. */
  releaseIdleNativeSession(sessionId: string): Promise<boolean>;
}

/**
 * The workspace's chat sessions. Grok lets one process load a session at a time, so a history read refused
 * by the chat's own idle process asks that chat session to close it; its next send loads it again.
 */
export class GrokSessionLeases {
  readonly #holders = new Set<GrokSessionLeaseHolder>();

  add(holder: GrokSessionLeaseHolder): () => void {
    this.#holders.add(holder);
    return () => { this.#holders.delete(holder); };
  }

  async release(sessionId: string): Promise<boolean> {
    const released = await Promise.all([...this.#holders].map(holder => (
      holder.releaseIdleNativeSession(sessionId).catch(() => false)
    )));
    return released.includes(true);
  }
}
