import type { TFile } from 'obsidian';

import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import { vaultFileIcon } from '@/shared/composer-dropdown/dropdownText';

export interface LinkedContentPickerItem {
  readonly kind: 'file' | 'folder';
  readonly path: string;
  readonly icon: string;
  /** Fold the full path once per vault snapshot. Only displayed rows need formatting. */
  readonly searchPath: string;
}

type VaultFolder = { readonly name: string; readonly path: string };

export interface LinkedContentPickerSourceOptions {
  readonly getCachedVaultFiles: () => readonly TFile[];
  readonly getCachedVaultFolders: () => readonly VaultFolder[];
}

function isVisiblePath(path: string): boolean {
  return !path.split('/').some(segment => segment.startsWith('.'));
}

function deriveVaultItems(
  files: readonly TFile[],
  folders: readonly VaultFolder[],
): readonly LinkedContentPickerItem[] {
  const items: LinkedContentPickerItem[] = [];
  const seenPaths = new Set<string>();

  function append(entries: readonly { readonly path: string }[], kind: LinkedContentPickerItem['kind']): void {
    const paths = entries.map(entry => normalizeLinkedContentPath(entry.path))
      .filter((path): path is string => path !== null && isVisiblePath(path))
      .sort((a, b) => a.localeCompare(b));
    for (const path of paths) {
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      const icon = kind === 'folder' ? 'folder' : vaultFileIcon(path);
      items.push({ kind, path, icon, searchPath: path.toLocaleLowerCase() });
    }
  }

  append(folders, 'folder');
  append(files, 'file');
  return items;
}

/**
 * Derived choices keyed on the vault index's arrays, which keep their identity until the vault's structure
 * changes; every picker shares them and they are released with the arrays they were derived from.
 */
const vaultItemsByFiles = new WeakMap<readonly TFile[], {
  readonly folders: readonly VaultFolder[];
  readonly items: readonly LinkedContentPickerItem[];
}>();

export class LinkedContentPickerSource {
  constructor(private readonly options: LinkedContentPickerSourceOptions) {}

  list(): readonly LinkedContentPickerItem[] {
    const files = this.options.getCachedVaultFiles();
    const folders = this.options.getCachedVaultFolders();
    let derived = vaultItemsByFiles.get(files);
    if (derived?.folders !== folders) {
      derived = { folders, items: deriveVaultItems(files, folders) };
      vaultItemsByFiles.set(files, derived);
    }
    return derived.items;
  }
}
