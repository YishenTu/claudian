import type { App, TFile } from 'obsidian';

import { readChatArtifacts } from '@/features/chat/conversation/ChatArtifacts';
import { deriveLinkedContentPresentation } from '@/features/chat/linked-content';
import { getVaultFileByPath } from '@/utils/obsidianCompat';

export interface ChatFile {
  readonly path: string;
  readonly label: string;
  readonly alias?: string;
  readonly icon: string;
  readonly missing: boolean;
}

/** Experimental chats share task artifacts. Other chats show linked content. */
export type ChatFiles =
  | { readonly kind: 'context'; readonly files: readonly ChatFile[] }
  | {
    readonly kind: 'artifacts';
    readonly taskPath: string | null;
    readonly files: readonly ChatFile[];
    readonly otherFiles: readonly ChatFile[];
  };

export function hasChatFiles(files: ChatFiles): boolean {
  return files.files.length > 0 || (files.kind === 'artifacts' && files.taskPath !== null);
}

const HTML_FILE = /\.html?$/i;

function describe(app: App, path: string, icon?: string): ChatFile {
  const { label, icon: ownIcon, missing } = deriveLinkedContentPresentation(app, path);
  return { path, label, missing, icon: missing ? ownIcon : icon ?? (HTML_FILE.test(path) ? 'file-code' : ownIcon) };
}

export function readLinkedFiles(app: App, linkedPath: string | null): ChatFiles {
  return { kind: 'context', files: linkedPath === null ? [] : [describe(app, linkedPath)] };
}

// Only links in the task note's Artifacts section can promote files already in the task's inventory.
function takeFeaturedFiles({ metadataCache }: App, task: TFile, remaining: Map<string, ChatFile>): ChatFile[] {
  const { headings = [], links = [] } = metadataCache.getFileCache(task) ?? {};
  const heading = headings.find(h => h.level === 2 && h.heading.trim().toLowerCase() === 'artifacts');
  if (!heading) return [];
  const start = heading.position.end.offset;
  const end = headings.find(h => h.level <= 2 && h.position.start.offset > start)?.position.start.offset ?? Infinity;
  const featured: ChatFile[] = [];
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
    const alias = link.displayText?.trim();
    featured.push(alias && alias !== link.link ? { ...file, alias } : file);
  }
  return featured;
}

export function readArtifactFiles(app: App, folderPath: string | undefined): ChatFiles {
  const artifacts = folderPath ? readChatArtifacts(app, folderPath) : null;
  if (!artifacts) return { kind: 'artifacts', taskPath: null, files: [], otherFiles: [] };
  const taskPath = `${artifacts.folderPath}/Task.md`;
  const task = artifacts.files.includes(taskPath) ? getVaultFileByPath(app, taskPath) : null;
  const files = [
    ...artifacts.files.filter(path => path !== task?.path)
      .sort((left, right) => Number(HTML_FILE.test(left)) - Number(HTML_FILE.test(right)))
      .map(path => describe(app, path)),
    ...artifacts.backlinks.map(path => describe(app, path, 'corner-down-right')),
  ];
  if (task) {
    const remaining = new Map(files.map(file => [file.path, file]));
    const featured = takeFeaturedFiles(app, task, remaining);
    if (featured.length) return { kind: 'artifacts', taskPath: task.path, files: featured, otherFiles: [...remaining.values()] };
  }
  return { kind: 'artifacts', taskPath: task?.path ?? null, files, otherFiles: [] };
}
