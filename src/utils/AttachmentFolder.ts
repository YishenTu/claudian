import type { Vault } from 'obsidian';
import { posix, win32 } from 'path';

export interface AttachmentFolder {
  readonly relativeTo: 'vault' | 'note';
  /** Empty for the vault root or the source note's own folder. */
  readonly path: string;
}

/** Obsidian's public save-path API may create folders and rename duplicates. Lookup must be read-only. */
export function readAttachmentFolder(vault: Vault): AttachmentFolder | undefined {
  const config = vault as Vault & { getConfig?(key: 'attachmentFolderPath'): unknown };
  const value = config.getConfig?.('attachmentFolderPath');
  if (typeof value !== 'string' || !value) return undefined;
  if (value === '/') return { relativeTo: 'vault', path: '' };
  if (win32.isAbsolute(value) || value.split('/').includes('..')) return undefined;

  const relativeTo = value === '.' || value.startsWith('./') ? 'note' : 'vault';
  const path = posix.normalize(value).replace(/\/$/, '');
  return { relativeTo, path: path === '.' ? '' : path };
}

export function attachmentPath(folder: AttachmentFolder | undefined, sourcePath: string): string | undefined {
  if (!folder || folder.relativeTo === 'vault') return folder?.path;
  if (!sourcePath) return undefined;
  return posix.join(posix.dirname(sourcePath), folder.path);
}
