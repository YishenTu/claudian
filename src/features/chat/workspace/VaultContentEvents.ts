import type { EventRef, TAbstractFile, Vault } from 'obsidian';
import { Notice, TFolder } from 'obsidian';

import type { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';
import { t } from '@/i18n/i18n';

const VAULT_REFRESH_DELAY_MS = 50;

export interface VaultContentEventsDeps {
  readonly sessions: Pick<SessionRuntimePool, 'getAll'>;
  readonly vault: Pick<Vault, 'on'>;
  readonly conversations: {
    /** Reconciles Linked content identity and pinned paths; publication stays with this owner. */
    applyVaultRename(oldPath: string, newPath: string, includeDescendants: boolean): Promise<void>;
    applyVaultDeletion(path: string, includeDescendants: boolean): Promise<void>;
  };
  renameMailFolders(oldPath: string, newPath: string): void;
  notifyConversationListChanged(): void;
}

/**
 * Delivers Vault create, rename, and delete events to every live session model immediately, applies the
 * durable Linked content reconciliation, and coalesces the resulting list refreshes.
 */
export class VaultContentEvents {
  private refresh: 'idle' | 'disposed' | { timer: number } = 'idle';

  constructor(private readonly deps: VaultContentEventsDeps) {}

  register(registerEvent: (eventRef: EventRef) => void): void {
    const { vault } = this.deps;
    registerEvent(vault.on('rename', (file, oldPath) => {
      void this.handleRename(file, oldPath).catch(() => {
        new Notice(t('chat.linkedContent.updatePathsFailed'));
      });
    }));
    registerEvent(vault.on('delete', (file) => {
      void this.handleDelete(file).catch(() => {
        new Notice(t('chat.linkedContent.updatePinnedFailed'));
      });
    }));
    registerEvent(vault.on('create', file => this.handleCreate(file)));
  }

  dispose(): void {
    if (typeof this.refresh === 'object') window.clearTimeout(this.refresh.timer);
    this.refresh = 'disposed';
  }

  async handleRename(file: TAbstractFile, oldPath: string): Promise<void> {
    const includeDescendants = file instanceof TFolder;
    for (const session of this.deps.sessions.getAll()) {
      const model = session.peekModel;
      if (includeDescendants) model?.conversationController.renameDraftFolder(oldPath, file.path);
      model?.linkedContentController.handleRenamed(oldPath, file.path, includeDescendants);
    }
    if (includeDescendants) {
      try { this.deps.renameMailFolders(oldPath, file.path); }
      catch { new Notice(t('chat.inbox.changeFailed')); }
    }
    try {
      await this.deps.conversations.applyVaultRename(oldPath, file.path, includeDescendants);
    } finally {
      this.scheduleRefresh();
    }
  }

  async handleDelete(file: TAbstractFile): Promise<void> {
    const includeDescendants = file instanceof TFolder;
    for (const session of this.deps.sessions.getAll()) {
      session.peekModel?.linkedContentController.handleDeleted(file.path, includeDescendants);
    }
    try {
      await this.deps.conversations.applyVaultDeletion(file.path, includeDescendants);
    } finally {
      this.scheduleRefresh();
    }
  }

  handleCreate(file: TAbstractFile): void {
    for (const session of this.deps.sessions.getAll()) {
      session.peekModel?.linkedContentController.handleCreated(file.path);
    }
    this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (this.refresh !== 'idle') return;
    const timer = window.setTimeout(() => {
      this.refresh = 'idle';
      this.deps.notifyConversationListChanged();
    }, VAULT_REFRESH_DELAY_MS);
    this.refresh = { timer };
  }
}
