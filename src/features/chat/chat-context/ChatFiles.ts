import type { App } from 'obsidian';

import { readChatArtifacts } from '@/features/chat/conversation/ChatArtifacts';
import { deriveLinkedContentPresentation } from '@/features/chat/linked-content';

export interface ChatFile {
  readonly path: string;
  readonly label: string;
  readonly icon: string;
  readonly missing: boolean;
}

/**
 * What a chat works with: an Experimental Chat, which has no linked content, its task's artifacts; any other chat its
 * linked content.
 */
export interface ChatFiles {
  readonly kind: 'artifacts' | 'context';
  readonly files: readonly ChatFile[];
}

const HTML_FILE = /\.html?$/i;

function describe(app: App, path: string, icon?: string): ChatFile {
  const { label, icon: ownIcon, missing } = deriveLinkedContentPresentation(app, path);
  return { path, label, missing, icon: missing ? ownIcon : icon ?? (HTML_FILE.test(path) ? 'file-code' : ownIcon) };
}

export function readLinkedFiles(app: App, linkedPath: string | null): ChatFiles {
  return { kind: 'context', files: linkedPath === null ? [] : [describe(app, linkedPath)] };
}

/** Every path once: the task note, then notes and other files, then HTML, then the notes that link to them. */
export function readArtifactFiles(app: App, folderPath: string | undefined): ChatFiles {
  const artifacts = folderPath ? readChatArtifacts(app, folderPath) : null;
  if (!artifacts) return { kind: 'artifacts', files: [] };
  const taskNote = `${folderPath}/Task.md`;
  const rank = (path: string): number => (path === taskNote ? 0 : HTML_FILE.test(path) ? 2 : 1);
  const paths = new Set(artifacts.files);
  return {
    kind: 'artifacts',
    files: [
      ...[...paths].sort((left, right) => rank(left) - rank(right))
        .map(path => describe(app, path, path === taskNote ? 'list-checks' : undefined)),
      ...artifacts.backlinks.filter(path => !paths.has(path)).map(path => describe(app, path, 'corner-down-right')),
    ],
  };
}
