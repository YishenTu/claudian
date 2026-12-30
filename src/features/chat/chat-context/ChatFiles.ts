import type { App, TFile } from 'obsidian';

import { readChatArtifacts } from '@/features/chat/conversation/ChatArtifacts';
import { deriveLinkedContentPresentation, type LinkedContentController } from '@/features/chat/linked-content';
import { getVaultFileByPath } from '@/utils/obsidianCompat';

export interface ChatFile {
  readonly path: string;
  readonly label: string;
  readonly alias?: string;
  readonly icon: string;
  readonly missing: boolean;
}

interface LinkedFiles {
  readonly kind: 'context';
  readonly editable: boolean;
  readonly files: readonly [] | readonly [ChatFile];
}

/** Experimental chats share task artifacts. Other chats show linked content. */
export type ChatFiles =
  | LinkedFiles
  | {
      readonly kind: 'artifacts';
      readonly folderPath: string | null;
      readonly taskPath: string | null;
      readonly files: readonly ChatFile[];
    };

export function hasChatFileControls(files: ChatFiles): boolean {
  return files.files.length > 0 || (files.kind === 'context' ? files.editable : files.taskPath !== null);
}

const HTML_FILE = /\.html?$/i;

function describe(app: App, path: string, icon?: string): ChatFile {
  const { label, icon: ownIcon, missing } = deriveLinkedContentPresentation(app, path);
  return { path, label, missing, icon: missing ? ownIcon : icon ?? (HTML_FILE.test(path) ? 'file-code' : ownIcon) };
}

export function readLinkedFiles(
  app: App,
  linkedContent: Pick<LinkedContentController, 'getSnapshot' | 'isEditable'>,
): LinkedFiles {
  const { path } = linkedContent.getSnapshot();
  return { kind: 'context', editable: linkedContent.isEditable, files: path === null ? [] : [describe(app, path)] };
}

// Only links in the task note's Artifacts section can promote files already in the task's inventory.
function orderArtifactFiles({ metadataCache }: App, task: TFile, files: ChatFile[]): ChatFile[] {
  const { headings = [], links = [] } = metadataCache.getFileCache(task) ?? {};
  const heading = headings.find(h => h.level === 2 && h.heading.trim().toLowerCase() === 'artifacts');
  if (!heading) return files;
  const start = heading.position.end.offset;
  const end = headings.find(h => h.level <= 2 && h.position.start.offset > start)?.position.start.offset ?? Infinity;
  const remaining = new Map(files.map(file => [file.path, file]));
  const ordered: ChatFile[] = [];
  for (const link of links) {
    const offset = link.position.start.offset;
    if (offset < start || offset >= end) continue;
    const [path] = link.link.split('#');
    if (!path) continue;
    const target = metadataCache.getFirstLinkpathDest(path, task.path);
    if (!target) continue;
    const file = remaining.get(target.path);
    if (!file) continue;
    remaining.delete(target.path);
    // Obsidian also generates display text for unaliased heading links.
    const unaliasedWikiLink = link.original.startsWith('[[') && !link.original.includes('|');
    const alias = unaliasedWikiLink ? undefined : link.displayText?.trim();
    ordered.push(alias ? { ...file, alias } : file);
  }
  return ordered.concat([...remaining.values()]);
}

export function readArtifactFiles(app: App, folderPath: string | undefined): ChatFiles {
  const artifacts = folderPath ? readChatArtifacts(app, folderPath) : null;
  if (!artifacts) return { kind: 'artifacts', folderPath: null, taskPath: null, files: [] };
  const taskPath = `${artifacts.folderPath}/Task.md`;
  const task = artifacts.files.includes(taskPath) ? getVaultFileByPath(app, taskPath) : null;
  const files = [
    ...artifacts.files.filter(path => path !== task?.path)
      .sort((left, right) => Number(HTML_FILE.test(left)) - Number(HTML_FILE.test(right)))
      .map(path => describe(app, path)),
    ...artifacts.backlinks.map(path => describe(app, path, 'corner-down-right')),
  ];
  return {
    kind: 'artifacts',
    folderPath: artifacts.folderPath,
    taskPath: task?.path ?? null,
    files: task ? orderArtifactFiles(app, task, files) : files,
  };
}
