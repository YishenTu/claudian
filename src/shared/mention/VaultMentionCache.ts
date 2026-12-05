import type { App, TFile } from 'obsidian';
import { TFolder } from 'obsidian';

import type { FolderMentionItem } from './types';

export interface VaultFileCacheOptions {
  onLoadError?: (error: unknown) => void;
}

/**
 * Loads on first use and keeps one list instance until it is marked dirty and reloads successfully.
 * Obsidian updates `stat` on the same TFile when content changes, so readers see fresh mtimes without a reload.
 */
export class VaultFileCache {
  private cachedFiles: readonly TFile[] = [];
  private dirty = true;

  constructor(
    private app: App,
    private options: VaultFileCacheOptions = {}
  ) {}

  markDirty(): void {
    this.dirty = true;
  }

  getFiles(): readonly TFile[] {
    if (this.dirty) {
      this.#tryRefreshFiles();
    }
    return this.cachedFiles;
  }

  #tryRefreshFiles(): void {
    try {
      this.cachedFiles = this.app.vault.getFiles();
      this.dirty = false;
    } catch (error) {
      this.options.onLoadError?.(error);
      // Keep stale cache on failure. If data exists, avoid retrying each call. The kept files may have been
      // renamed in place, so they are republished as a new list: caches derived from the old one rebuild.
      if (this.cachedFiles.length > 0) {
        this.cachedFiles = [...this.cachedFiles];
        this.dirty = false;
      }
    }
  }
}

function isVisibleFolder(folder: TFolder): boolean {
  const normalizedPath = folder.path
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!normalizedPath) return false;
  return !normalizedPath.split('/').some(segment => segment.startsWith('.'));
}

/** Same lifetime as VaultFileCache; folders are mapped to mention items once per load. */
export class VaultFolderCache {
  private cachedFolders: readonly FolderMentionItem[] = [];
  private dirty = true;

  constructor(private app: App) {}

  markDirty(): void {
    this.dirty = true;
  }

  getFolders(): readonly FolderMentionItem[] {
    if (this.dirty) {
      this.tryRefreshFolders();
    }
    return this.cachedFolders;
  }

  private tryRefreshFolders(): void {
    try {
      this.cachedFolders = this.loadFolders();
      this.dirty = false;
    } catch {
      // Keep stale cache on failure. If data exists, avoid retrying each call.
      if (this.cachedFolders.length > 0) {
        this.dirty = false;
      }
    }
  }

  private loadFolders(): FolderMentionItem[] {
    const folders: FolderMentionItem[] = [];
    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (file instanceof TFolder && isVisibleFolder(file)) folders.push({ name: file.name, path: file.path });
    }
    return folders;
  }
}
