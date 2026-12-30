import type { App } from 'obsidian';
import { TFile, TFolder } from 'obsidian';

export interface ChatArtifacts {
  readonly folderPath: string;
  readonly files: readonly string[];
  readonly backlinks: readonly string[];
}

function* taskFiles(folder: TFolder): Generator<string> {
  for (const entry of folder.children) {
    if (entry instanceof TFolder) yield* taskFiles(entry);
    else if (entry instanceof TFile) yield entry.path;
  }
}

export function getTaskFolder({ vault }: Pick<App, 'vault'>, path: string): TFolder | null {
  const entry = vault.getAbstractFileByPath(path);
  return entry instanceof TFolder ? entry : null;
}

/** Backlinks and external references both require a file in the task folder first. */
export function hasChatArtifacts(app: Pick<App, 'vault'>, folderPath: string): boolean {
  const folder = getTaskFolder(app, folderPath);
  return !!folder && !taskFiles(folder).next().done;
}

/** Read the current vault tree and link index. No transcript access or per-file registry is needed. */
export function readChatArtifacts(
  app: Pick<App, 'vault' | 'metadataCache'>,
  folderPath: string,
): ChatArtifacts | null {
  const folder = getTaskFolder(app, folderPath);
  if (!folder) return null;
  const { vault, metadataCache } = app;

  const folderFiles = new Set(taskFiles(folder));
  if (!folderFiles.size) return { folderPath, files: [], backlinks: [] };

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
