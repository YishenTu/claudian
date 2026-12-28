import type { App } from 'obsidian';
import { TFile, TFolder } from 'obsidian';

export interface CollaborationArtifacts {
  readonly folderPath: string;
  readonly files: readonly string[];
  readonly backlinks: readonly string[];
}

/** Read the current vault tree and link index. No transcript access or per-file registry is needed. */
export function readCollaborationArtifacts(
  { vault, metadataCache }: Pick<App, 'vault' | 'metadataCache'>,
  folderPath: string,
): CollaborationArtifacts | null {
  const folder = vault.getAbstractFileByPath(folderPath);
  if (!(folder instanceof TFolder)) return null;

  const files = new Set<string>();
  const collect = (directory: TFolder): void => {
    for (const entry of directory.children) {
      if (entry instanceof TFolder) collect(entry);
      else if (entry instanceof TFile) files.add(entry.path);
    }
  };
  collect(folder);

  const backlinks: string[] = [];
  for (const [source, targets] of Object.entries(metadataCache.resolvedLinks)) {
    if (files.has(source) || !source.endsWith('.md')) continue;
    if (Object.keys(targets).some(target => files.has(target)) && vault.getAbstractFileByPath(source) instanceof TFile) {
      backlinks.push(source);
    }
  }
  return { folderPath, files: [...files].sort(), backlinks: backlinks.sort() };
}
