import type { App, TFile } from 'obsidian';
import { TFolder } from 'obsidian';

import type { FolderMentionItem } from './types';

export interface VaultFileCacheOptions {
  onLoadError?: (error: unknown) => void;
}

/**
 * Loads on first use and keeps one list instance until it is marked dirty and reloads successfully. While a
 * reload fails it serves the last loaded list and retries on every read; the first success publishes a new one.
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
      // Serve the last loaded list, as the same instance, and retry on the next read.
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
      // Serve the last loaded list, as the same instance, and retry on the next read.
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
