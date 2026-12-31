import { normalizePath, TFolder, type Vault } from 'obsidian';
import { posix, win32 } from 'path';

import { findVaultEntry } from '@/utils/obsidianCompat';

export interface AttachmentFolder {
  readonly relativeTo: 'vault' | 'note';
  /** Empty for the vault root or the source note's own folder. */
  readonly path: string;
}

// Obsidian omits getConfig from the public vault type.
type AttachmentVault = Vault & {
  getConfig?(key: 'attachmentFolderPath'): unknown;
};

/** Match Obsidian's folder spelling without asking its save-path API to create a folder. */
function resolveFolder(vault: AttachmentVault, path: string): string {
  const folder = findVaultEntry(vault, path);
  return folder instanceof TFolder ? folder.path : path;
}

export function readAttachmentFolder(vault: AttachmentVault): AttachmentFolder | undefined {
  const value = vault.getConfig?.('attachmentFolderPath');
  if (typeof value !== 'string' || !value) return undefined;
  if (value === '/') return { relativeTo: 'vault', path: '' };
  if (win32.isAbsolute(value)) return undefined;

  const path = normalizePath(value);
  if (path.split('/').includes('..')) return undefined;
  if (path === '.' || path.startsWith('./')) return { relativeTo: 'note', path: path.slice(2) };
  return { relativeTo: 'vault', path: resolveFolder(vault, path) };
}

export function attachmentPath(vault: Vault, sourcePath: string): string | undefined {
  const folder = readAttachmentFolder(vault);
  if (!folder || folder.relativeTo === 'vault') return folder?.path;
  if (!sourcePath) return undefined;
  return resolveFolder(vault, posix.join(posix.dirname(sourcePath), folder.path));
}
