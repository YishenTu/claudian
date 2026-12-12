type Mutations<T> = Map<string, (settings: T) => void>;

type Draft<T> = { mutations: Mutations<T> } & (
  | { phase: 'scheduled'; timer: number }
  | { phase: 'queued'; result: Promise<boolean> }
  | { phase: 'retained' }
);

/** Coalesces text drafts before they enter the host's transactional settings queue. */
export class DebouncedSettingsWriter<T> {
  // A newer draft may be edited and queued while the previous save is still publishing.
  private draft: Draft<T> | null = null;
  private latest:
    | { phase: 'settled'; result: Promise<boolean> }
    | { phase: 'saving'; result: Promise<boolean>; mutations: Mutations<T> }
    = { phase: 'settled', result: Promise.resolve(true) };

  constructor(
    private readonly save: (mutation: (settings: T) => void) => Promise<void>,
    private readonly onError: (error: unknown) => void,
  ) {}

  schedule(key: string, mutation: (settings: T) => void): void {
    const mutations = this.draft?.mutations ?? new Map<string, (settings: T) => void>();
    mutations.set(key, mutation);
    if (this.draft?.phase === 'queued') return;
    if (this.draft?.phase === 'scheduled') window.clearTimeout(this.draft.timer);
    const timer = window.setTimeout(() => { void this.flush(); }, 500);
    this.draft = { phase: 'scheduled', mutations, timer };
  }

  /** An invalid edit supersedes a pending value without changing a save already in progress. */
  discard(key: string): void {
    if (!this.draft?.mutations.delete(key) || this.draft.mutations.size || this.draft.phase === 'queued') return;
    if (this.draft.phase === 'scheduled') window.clearTimeout(this.draft.timer);
    this.draft = null;
  }

  /** Initializes settings controls from their newest drafts, including a save still awaiting persistence. */
  projectDraft(committed: T): T {
    const draft = structuredClone(committed);
    const mutations = new Map(this.latest.phase === 'saving' ? this.latest.mutations : []);
    for (const [key, mutation] of this.draft?.mutations ?? []) mutations.set(key, mutation);
    for (const mutation of mutations.values()) mutation(draft);
    return draft;
  }

  flush(): Promise<boolean> {
    if (!this.draft) return this.latest.result;
    if (this.draft.phase === 'queued') return this.draft.result;
    if (this.draft.phase === 'scheduled') window.clearTimeout(this.draft.timer);
    const { mutations } = this.draft;
    const result: Promise<boolean> = this.latest.result.then(() => this.write(mutations, result));
    this.draft = { phase: 'queued', mutations, result };
    return result;
  }

  private async write(mutations: Mutations<T>, result: Promise<boolean>): Promise<boolean> {
    this.draft = null;
    if (!mutations.size) return true;
    this.latest = { phase: 'saving', mutations, result };
    try {
      await this.save(settings => {
        for (const mutation of mutations.values()) mutation(settings);
      });
      return true;
    } catch (error) {
      // A committed save only failed to publish. Retrying it would repeat a durable mutation.
      const committed = error !== null && typeof error === 'object'
        && 'committed' in error && error.committed === true;
      if (!committed) this.retain(mutations);
      this.onError(error);
      return false;
    } finally {
      this.latest = { phase: 'settled', result };
    }
  }

  private retain(mutations: Mutations<T>): void {
    if (!this.draft) {
      this.draft = { phase: 'retained', mutations };
      return;
    }
    for (const [key, mutation] of mutations) {
      if (!this.draft.mutations.has(key)) this.draft.mutations.set(key, mutation);
    }
  }
}
