import type { App, TFile, Vault } from 'obsidian';

import type { FolderMentionItem } from './types';
import { VaultFileCache, VaultFolderCache } from './VaultMentionCache';

export interface VaultMentionDataProviderOptions {
  onFileLoadError?: () => void;
}

/**
 * Owns the vault file/folder index for mention and picker consumers. The vault is enumerated on first
 * read. Each getter returns the same array instance until a structural change (create, delete, rename)
 * is reloaded, so consumers may key derived caches on array identity. Treat the arrays as immutable.
 */
export class VaultMentionDataProvider {
  private fileCache: VaultFileCache;
  private folderCache: VaultFolderCache;
  private hasReportedFileLoadError = false;

  constructor(
    app: App,
    options: VaultMentionDataProviderOptions = {}
  ) {
    this.fileCache = new VaultFileCache(app, {
      onLoadError: () => {
        if (this.hasReportedFileLoadError) return;
        this.hasReportedFileLoadError = true;
        options.onFileLoadError?.();
      },
    });
    this.folderCache = new VaultFolderCache(app);
  }

  /**
   * Subscribes once for a shared view cache and releases all listeners on view close.
   * Content changes (`modify`) need no subscription: they update `stat` on the cached TFile itself.
   */
  register(vault: Pick<Vault, 'on' | 'offref'>): () => void {
    this.markFilesDirty();
    this.markFoldersDirty();
    const structuralChange = (): void => {
      this.markFilesDirty();
      this.markFoldersDirty();
    };
    const refs = [
      vault.on('create', structuralChange),
      vault.on('delete', structuralChange),
      vault.on('rename', structuralChange),
    ];
    return () => {
      for (const ref of refs.splice(0)) vault.offref(ref);
    };
  }

  markFilesDirty(): void {
    this.fileCache.markDirty();
  }

  markFoldersDirty(): void {
    this.folderCache.markDirty();
  }

  getCachedVaultFiles(): readonly TFile[] {
    return this.fileCache.getFiles();
  }

  getCachedVaultFolders(): readonly FolderMentionItem[] {
    return this.folderCache.getFolders();
  }
}
