import { type App, TFile } from 'obsidian';

import {
  assertLinkedContentPath,
  normalizeLinkedContentPath,
} from '@/core/path/LinkedContentPath';
import { isEligibleNote } from '@/features/chat/linked-content/activeNote';

export type LinkedContentMode = 'auto-draft' | 'explicit-draft' | 'submitting' | 'locked';

export interface LinkedContentSnapshot {
  readonly mode: LinkedContentMode;
  readonly path: string | null;
}

export interface LinkedContentSubmissionToken {
  readonly path?: string;
}

export type LinkedContentPathEvent =
  | {
    readonly kind: 'rename';
    readonly oldPath: string;
    readonly newPath: string;
    readonly includeDescendants: boolean;
  }
  | {
    readonly kind: 'delete';
    readonly path: string;
    readonly includeDescendants: boolean;
  };

export interface LinkedContentControllerOptions {
  readonly app: App;
  /**
   * False for an Experimental Chat, which has no Linked content: its snapshot is empty and nothing can be linked or
   * submitted. Read on use, since a draft takes its kind after it is created.
   */
  readonly isSupported?: () => boolean;
  readonly getExcludedTags: () => readonly string[];
}

interface DraftCheckpoint {
  readonly mode: 'auto-draft' | 'explicit-draft';
  readonly path: string | null;
}

interface ActiveSubmission {
  readonly token: LinkedContentSubmissionToken;
  readonly checkpoint: DraftCheckpoint;
  readonly queuedEvents: LinkedContentPathEvent[];
}

/** Only a submission in flight holds a checkpoint and queues path events until it settles. */
type LinkedContentState =
  | DraftCheckpoint
  | { readonly mode: 'locked'; readonly path: string | null }
  | { readonly mode: 'submitting'; readonly submission: ActiveSubmission };

function isSameOrDescendant(path: string, parentPath: string, includeDescendants: boolean): boolean {
  return path === parentPath
    || (includeDescendants && path.startsWith(`${parentPath}/`));
}

function rewritePath(
  path: string,
  oldPath: string,
  newPath: string,
  includeDescendants: boolean,
): string | null {
  if (path === oldPath) return newPath;
  if (includeDescendants && path.startsWith(`${oldPath}/`)) {
    return `${newPath}${path.slice(oldPath.length)}`;
  }
  return null;
}

export class LinkedContentController {
  private readonly app: App;
  private readonly options: LinkedContentControllerOptions;
  private state: LinkedContentState = { mode: 'auto-draft', path: null };
  /** The attached presentation's refresh. The snapshot outlives every presentation. */
  private onChanged: (() => void) | null = null;
  private destroyed = false;

  constructor(options: LinkedContentControllerOptions) {
    this.options = options;
    this.app = options.app;
  }

  get #isSupported(): boolean {
    return this.options.isSupported?.() ?? true;
  }

  private get mode(): LinkedContentMode {
    return this.state.mode;
  }

  private get path(): string | null {
    if (!this.#isSupported) return null;
    const { state } = this;
    if (state.mode === 'submitting') return state.submission.token.path ?? null;
    if (state.mode !== 'auto-draft' || state.path === null) return state.path;
    // A background draft keeps its own note. Tags can change while it has no presentation.
    const excluded = this.options.getExcludedTags();
    if (!excluded.length) return state.path;
    const file = this.app.vault.getAbstractFileByPath(state.path);
    return file instanceof TFile && isEligibleNote(this.app, file, excluded) ? state.path : null;
  }

  getSnapshot(): LinkedContentSnapshot {
    return {
      mode: this.mode,
      path: this.path,
    };
  }

  /** Whether the choice can still change; the first turn freezes it. */
  get isEditable(): boolean {
    return this.#isSupported && (this.mode === 'auto-draft' || this.mode === 'explicit-draft');
  }

  resetAutoDraft(): void {
    this.#assertLive();
    this.#followNote(this.app.workspace.getActiveFile());
  }

  /** New returning to a draft drops any explicit choice and links the active Note again. */
  reopenAutoDraft(): void {
    if (this.destroyed || !this.isEditable) return;
    this.resetAutoDraft();
  }

  selectExplicit(path: string | null): void {
    this.#assertLive();
    if (!this.#isSupported) throw new Error('This chat has no Linked content');
    if (this.mode === 'submitting') {
      throw new Error('Linked content cannot be changed while submitting');
    }
    if (this.mode === 'locked') {
      throw new Error('Linked content is locked for this Conversation');
    }
    this.state = { mode: 'explicit-draft', path: path === null ? null : assertLinkedContentPath(path) };
    this.publish();
  }

  #followNote(file: TFile | null): void {
    // Capture only the Markdown candidate. The current exclusions apply when reading or submitting it.
    const path = isEligibleNote(this.app, file, []) ? normalizeLinkedContentPath(file.path) : null;
    this.state = { mode: 'auto-draft', path };
    this.publish();
  }

  get #autoDraft(): DraftCheckpoint | null {
    return !this.destroyed && this.state.mode === 'auto-draft' && this.#isSupported ? this.state : null;
  }

  handleActiveFileChanged(file: TFile | null, isActiveOwner: boolean): void {
    if (isActiveOwner && this.#autoDraft) this.#followNote(file);
  }

  handleActiveFileMetadataChanged(file: TFile | null): void {
    const path = this.#autoDraft?.path;
    if (path && (!file || file.path === path) && this.options.getExcludedTags().length) this.publish();
  }

  lock(path: string | undefined): void {
    this.#assertLive();
    this.state = { mode: 'locked', path: path === undefined ? null : assertLinkedContentPath(path) };
    this.publish();
  }

  beginSubmission(): LinkedContentSubmissionToken {
    this.#assertLive();
    if (this.state.mode !== 'auto-draft' && this.state.mode !== 'explicit-draft') {
      throw new Error('Linked content submission requires an editable draft');
    }
    const checkpoint = this.state;
    const { path } = this;
    const token = Object.freeze(path === null ? {} : { path });
    this.state = { mode: 'submitting', submission: { token, checkpoint, queuedEvents: [] } };
    this.publish();
    return token;
  }

  commitSubmission(token: LinkedContentSubmissionToken): void {
    this.#assertLive();
    const submission = this.#requireSubmission(token);
    this.state = { mode: 'locked', path: token.path ?? null };
    for (const event of submission.queuedEvents) this.#applyPathEvent(event);
    this.publish();
  }

  rollbackSubmission(token: LinkedContentSubmissionToken): void {
    this.#assertLive();
    const submission = this.#requireSubmission(token);
    this.state = submission.checkpoint;
    for (const event of submission.queuedEvents) this.#applyPathEvent(event);
    this.publish();
  }

  handleRenamed(
    oldPath: string,
    newPath: string,
    includeDescendants = false,
  ): void {
    if (this.destroyed) return;
    const event: LinkedContentPathEvent = {
      kind: 'rename',
      oldPath: assertLinkedContentPath(oldPath),
      newPath: assertLinkedContentPath(newPath),
      includeDescendants,
    };
    if (this.#applyPathEvent(event)) this.publish();
  }

  handleDeleted(path: string, includeDescendants = false): void {
    if (this.destroyed) return;
    const event: LinkedContentPathEvent = {
      kind: 'delete',
      path: assertLinkedContentPath(path),
      includeDescendants,
    };
    if (this.#applyPathEvent(event)) this.publish();
  }

  handleCreated(path: string): void {
    if (this.destroyed || this.path === null) return;
    const normalizedPath = assertLinkedContentPath(path);
    if (normalizedPath === this.path) this.publish();
  }

  /** One presentation at a time shows the choice; attaching a new one replaces it. */
  attachPresentation(onChanged: () => void): void {
    this.#assertLive();
    this.onChanged = onChanged;
    onChanged();
  }

  detachPresentation(): void {
    this.onChanged = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.detachPresentation();
  }

  #requireSubmission(token: LinkedContentSubmissionToken): ActiveSubmission {
    const { state } = this;
    if (state.mode !== 'submitting' || state.submission.token !== token) {
      throw new Error('Stale Linked content submission');
    }
    return state.submission;
  }

  #applyPathEvent(event: LinkedContentPathEvent): boolean {
    if (this.state.mode === 'submitting') {
      this.state.submission.queuedEvents.push(event);
      return false;
    }
    const { path, mode } = this.state;
    if (path === null) return false;
    if (event.kind === 'rename') {
      const renamed = rewritePath(
        path,
        event.oldPath,
        event.newPath,
        event.includeDescendants,
      );
      if (!renamed) return false;
      this.state = { mode, path: assertLinkedContentPath(renamed) };
      return true;
    }
    if (!isSameOrDescendant(path, event.path, event.includeDescendants)) return false;
    if (mode === 'locked') return true;
    // Deleting a candidate that never linked must not opt an automatic draft out of following notes.
    this.state = { mode: mode === 'auto-draft' && this.path === null ? 'auto-draft' : 'explicit-draft', path: null };
    return true;
  }

  private publish(): void {
    this.onChanged?.();
  }

  #assertLive(): void {
    if (this.destroyed) throw new Error('Linked content controller is destroyed');
  }
}
