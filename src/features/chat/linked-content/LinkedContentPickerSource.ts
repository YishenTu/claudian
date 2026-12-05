import type { TFile } from 'obsidian';

import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import { t } from '@/i18n/i18n';

export type LinkedContentPickerItemKind = 'none' | 'file' | 'folder';

export interface LinkedContentPickerItem {
  readonly id: string;
  readonly kind: LinkedContentPickerItemKind;
  readonly path: string | null;
  readonly label: string;
  readonly detail: string;
  readonly icon: string;
  /** `label` and `detail` lowercased once when the choice is derived, so searching never lowercases per keystroke. */
  readonly searchLabel: string;
  readonly searchDetail: string;
}

type VaultFolder = { readonly name: string; readonly path: string };

export interface LinkedContentPickerSourceOptions {
  readonly getCachedVaultFiles: () => readonly TFile[];
  readonly getCachedVaultFolders: () => readonly VaultFolder[];
}

function isVisiblePath(path: string): boolean {
  return !path.split('/').some(segment => segment.startsWith('.'));
}

function fileLabel(file: TFile): string {
  return file.extension.toLocaleLowerCase() === 'md' ? file.basename : file.name;
}

function pickerItem(item: Omit<LinkedContentPickerItem, 'searchLabel' | 'searchDetail'>): LinkedContentPickerItem {
  return {
    ...item,
    searchLabel: item.label.toLocaleLowerCase(),
    searchDetail: item.detail.toLocaleLowerCase(),
  };
}

/** Whether a choice matches a query already trimmed and lowercased with `toLocaleLowerCase`. */
export function matchesLinkedContentQuery(item: LinkedContentPickerItem, query: string): boolean {
  return item.searchLabel.includes(query) || item.searchDetail.includes(query);
}

function deriveVaultItems(
  files: readonly TFile[],
  folders: readonly VaultFolder[],
): readonly LinkedContentPickerItem[] {
  const items: LinkedContentPickerItem[] = [];
  const seenPaths = new Set<string>();

  const sortedFolders = folders
    .map(folder => ({ folder, path: normalizeLinkedContentPath(folder.path) }))
    .filter((entry): entry is { folder: VaultFolder; path: string } => (
      entry.path !== null && isVisiblePath(entry.path)
    ))
    .sort((left, right) => left.path.localeCompare(right.path));
  for (const { folder, path } of sortedFolders) {
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    items.push(pickerItem({
      id: `folder:${path}`,
      kind: 'folder',
      path,
      label: folder.name || path.split('/').pop() || path,
      detail: path,
      icon: 'folder',
    }));
  }

  const sortedFiles = files
    .map(file => ({ file, path: normalizeLinkedContentPath(file.path) }))
    .filter((entry): entry is { file: TFile; path: string } => (
      entry.path !== null && isVisiblePath(entry.path)
    ))
    .sort((left, right) => left.path.localeCompare(right.path));
  for (const { file, path } of sortedFiles) {
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    items.push(pickerItem({
      id: `file:${path}`,
      kind: 'file',
      path,
      label: fileLabel(file),
      detail: path,
      icon: file.extension.toLocaleLowerCase() === 'md' ? 'file-text' : 'file',
    }));
  }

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
    return [
      // Built per call: its text follows the current locale.
      pickerItem({
        id: 'none',
        kind: 'none',
        path: null,
        label: t('common.none'),
        detail: t('chat.linkedContent.noContent'),
        icon: 'circle-slash',
      }),
      ...derived.items,
    ];
  }
}
