import type { SettingsTextEdits } from '@/core/providers/types';
import { SettingsPostCommitError } from '@/core/types/settings';
import { tryPublish } from '@/utils/error';

type TextDraft = { value: string };

type Mutations<T> = Map<string, (settings: T) => void>;

type Draft<T> = { mutations: Mutations<T> } & (
  | { phase: 'scheduled'; timer: number }
  | { phase: 'queued'; result: Promise<boolean> }
  | { phase: 'retained' }
);

/** Coalesces text drafts before they enter the host's transactional settings queue. */
export class DebouncedSettingsWriter<T> implements SettingsTextEdits {
  // Catalog and runtime edits commit through their own owners, independently of the debounced settings batch.
  // The displayed draft can be edited or discarded while an earlier submission is pending.
  private readonly text = new Map<string, { draft: TextDraft; submitted?: { draft: TextDraft } }>();
  private readonly textListeners = new Set<(keys: readonly string[]) => void>();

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

  getText(key: string): ReturnType<SettingsTextEdits['getText']> {
    const entry = this.text.get(key);
    if (!entry) return undefined;
    const { draft, submitted } = entry;
    return { value: draft.value, phase: !submitted ? 'editing' : submitted.draft === draft ? 'saving' : 'revised' };
  }

  editText(key: string, value: string): void {
    const entry = this.text.get(key);
    if (entry) entry.draft = { value };
    else this.text.set(key, { draft: { value } });
  }

  discardText(key: string): void {
    this.text.delete(key);
  }

  onTextSettled(listener: (keys: readonly string[]) => void): () => void {
    this.textListeners.add(listener);
    return () => { this.textListeners.delete(listener); };
  }

  /** Only retire the submitted edits, even if a newer draft happens to contain the same text. */
  async saveText(keys: readonly string[], write: () => Promise<void>): Promise<void> {
    const edits = keys.map(key => {
      const entry = this.text.get(key);
      // A blur and a snippet insertion can submit different values against the same visible draft.
      if (entry) entry.submitted = { draft: entry.draft };
      return [key, entry?.submitted] as const;
    });
    const errors: unknown[] = [];
    let committed = false;
    try {
      await write();
      committed = true;
    } catch (error) {
      committed = error instanceof SettingsPostCommitError;
      throw error;
    } finally {
      for (const [key, submission] of edits) {
        const entry = this.text.get(key);
        if (!submission || entry?.submitted !== submission) continue;
        delete entry.submitted;
        if (committed && entry.draft === submission.draft) this.text.delete(key);
      }
      for (const listener of this.textListeners) tryPublish(errors, () => listener(keys));
    }
    if (errors.length) throw new SettingsPostCommitError(new AggregateError(errors));
  }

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
      if (!(error instanceof SettingsPostCommitError)) this.retain(mutations);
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
