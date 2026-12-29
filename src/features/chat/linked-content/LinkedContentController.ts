import type { App, TFile } from 'obsidian';

import {
  assertLinkedContentPath,
  normalizeLinkedContentPath,
} from '@/core/path/LinkedContentPath';
import { isEligibleNote } from '@/features/chat/linked-content/activeNote';
import { type LinkedContentPickerItem, LinkedContentPickerSource } from '@/features/chat/linked-content/LinkedContentPickerSource';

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
  readonly getCachedVaultFiles: () => readonly TFile[];
  readonly getCachedVaultFolders: () => readonly { readonly name: string; readonly path: string }[];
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
  private readonly pickerSource: LinkedContentPickerSource;
  private state: LinkedContentState = { mode: 'auto-draft', path: null };
  /** The attached presentation's refresh. The snapshot outlives every presentation. */
  private onChanged: (() => void) | null = null;
  private destroyed = false;

  constructor(options: LinkedContentControllerOptions) {
    this.options = options;
    this.app = options.app;
    this.pickerSource = new LinkedContentPickerSource({
      getCachedVaultFiles: options.getCachedVaultFiles,
      getCachedVaultFolders: options.getCachedVaultFolders,
    });
  }

  get #isSupported(): boolean {
    return this.options.isSupported?.() ?? true;
  }

  private get mode(): LinkedContentMode {
    return this.state.mode;
  }

  private get path(): string | null {
    if (!this.#isSupported) return null;
    return this.state.mode === 'submitting' ? this.state.submission.token.path ?? null : this.state.path;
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

  /** What a draft can link, from the vault's cached index. */
  listChoices(): readonly LinkedContentPickerItem[] {
    return this.pickerSource.list();
  }

  resetAutoDraft(): void {
    this.#assertLive();
    this.state = { mode: 'auto-draft', path: this.#eligibleActiveFilePath(this.app.workspace.getActiveFile()) };
    this.publish();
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

  get #followsActiveNote(): boolean {
    return !this.destroyed && this.mode === 'auto-draft' && this.#isSupported;
  }

  handleActiveFileChanged(file: TFile | null, isActiveOwner: boolean): void {
    if (!isActiveOwner || !this.#followsActiveNote) return;
    this.#reconcileAutoDraftPath(file);
  }

  handleActiveFileMetadataChanged(file: TFile | null): void {
    if (!this.#followsActiveNote) return;
    const activeFile = this.app.workspace.getActiveFile();
    if (file !== null && activeFile?.path !== file.path) return;
    this.#reconcileAutoDraftPath(activeFile);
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
    this.state = { mode: 'explicit-draft', path: null };
    return true;
  }

  #reconcileAutoDraftPath(file: TFile | null): void {
    const nextPath = this.#eligibleActiveFilePath(file);
    if (nextPath === this.path) return;
    this.state = { mode: 'auto-draft', path: nextPath };
    this.publish();
  }

  #eligibleActiveFilePath(file: TFile | null): string | null {
    return isEligibleNote(this.app, file, this.options.getExcludedTags()) ? normalizeLinkedContentPath(file.path) : null;
  }

  private publish(): void {
    this.onChanged?.();
  }

  #assertLive(): void {
    if (this.destroyed) throw new Error('Linked content controller is destroyed');
  }
}
