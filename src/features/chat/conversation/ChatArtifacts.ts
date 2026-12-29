import type { App } from 'obsidian';
import { TFile, TFolder } from 'obsidian';

export interface ChatArtifacts {
  readonly folderPath: string;
  readonly files: readonly string[];
  readonly backlinks: readonly string[];
}

/** Read the current vault tree and link index. No transcript access or per-file registry is needed. */
export function readChatArtifacts(
  { vault, metadataCache }: Pick<App, 'vault' | 'metadataCache'>,
  folderPath: string,
): ChatArtifacts | null {
  const folder = vault.getAbstractFileByPath(folderPath);
  if (!(folder instanceof TFolder)) return null;

  const folderFiles = new Set<string>();
  const collect = (directory: TFolder): void => {
    for (const entry of directory.children) {
      if (entry instanceof TFolder) collect(entry);
      else if (entry instanceof TFile) folderFiles.add(entry.path);
    }
  };
  collect(folder);

  // Only Task.md curates outside files. A reference never expands the set of backlink targets.
  const task = `${folder.path}/Task.md`;
  const files = new Set(folderFiles);
  if (folderFiles.has(task)) {
    for (const path of Object.keys(metadataCache.resolvedLinks[task] ?? {})) {
      if (!files.has(path) && vault.getAbstractFileByPath(path) instanceof TFile) files.add(path);
    }
  }

  const backlinks: string[] = [];
  for (const [source, targets] of Object.entries(metadataCache.resolvedLinks)) {
    if (files.has(source) || !source.endsWith('.md')) continue;
    if (Object.keys(targets).some(target => folderFiles.has(target)) && vault.getAbstractFileByPath(source) instanceof TFile) {
      backlinks.push(source);
    }
  }
  return { folderPath, files: [...files].sort(), backlinks: backlinks.sort() };
}
