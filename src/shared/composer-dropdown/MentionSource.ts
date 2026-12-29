import type { TFile } from 'obsidian';

import { formatVaultFileMention } from '../mention/formatMention';
import type { FolderMentionItem } from '../mention/types';
import { findQueryMatch } from './queryMatch';
import type {
  ComposerDropdownSource,
  ComposerDropdownValueItem,
  ComposerSelectionAction,
  ComposerTriggerMatch,
} from './types';

export interface MentionSourceCallbacks {
  /** Same instance until the vault's structure changes (see VaultMentionDataProvider); never mutated. */
  readonly getCachedVaultFiles: () => readonly TFile[];
  /** Same instance until the vault's structure changes (see VaultMentionDataProvider); never mutated. */
  readonly getCachedVaultFolders: () => readonly FolderMentionItem[];
}

export interface MentionSourceOptions {
  readonly getProfileItems?: () => readonly ComposerDropdownValueItem[];
  readonly getSessionItems?: () => readonly SessionMentionItem[];
  readonly formatVaultFileMention?: (path: string) => string;
}

type SessionMentionItem = ComposerDropdownValueItem & { readonly mtime: number };

function normalizeFolderPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

function vaultFileIcon(name: string): string {
  if (/\.(md|markdown|txt|rtf|docx?)$/i.test(name)) return 'file-text';
  if (/\.canvas$/i.test(name)) return 'layout-dashboard';
  if (/\.base$/i.test(name)) return 'database';
  if (/\.pdf$/i.test(name)) return 'book-open';
  if (/\.(png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i.test(name)) return 'image';
  if (/\.(mp3|m4a|wav|ogg|flac|aac|opus|3gp)$/i.test(name)) return 'music';
  if (/\.(mp4|webm|mov|mkv|m4v|ogv)$/i.test(name)) return 'video';
  if (/\.(csv|tsv|xlsx?|ods)$/i.test(name)) return 'table';
  if (/\.(html?|css|[jt]sx?|json|ya?ml|xml|py|sh)$/i.test(name)) return 'file-code';
  return 'file';
}

interface IndexedFile {
  readonly file: TFile;
  readonly lowerName: string;
  readonly lowerPath: string;
  /** Id of the file's directory in its FileIndex, or -1 at the vault root. */
  readonly directory: number;
}

interface FileIndex {
  readonly entries: readonly IndexedFile[];
  /** File directories and all of their ancestors, by path. A parent's id is lower than its children's. */
  readonly directories: ReadonlyMap<string, number>;
  readonly parents: readonly number[];
}

interface IndexedFolder {
  readonly name: string;
  /** Normalized and never empty. */
  readonly path: string;
  readonly lowerName: string;
  readonly lowerPath: string;
}

/** Vault entries matching one lowercase query, in vault order. */
interface VaultScan {
  readonly files: FileIndex;
  readonly folders: readonly IndexedFolder[];
  readonly query: string;
  readonly matchingFiles: readonly IndexedFile[];
  readonly matchingFolders: readonly IndexedFolder[];
}

// Derived once per vault array instance and shared by every MentionSource that reads it. Mtimes are
// not indexed: Obsidian updates them in place on the cached TFile, so ranking reads them live.
const fileIndexes = new WeakMap<readonly TFile[], FileIndex>();
const folderIndexes = new WeakMap<readonly FolderMentionItem[], readonly IndexedFolder[]>();

function indexFiles(files: readonly TFile[]): FileIndex {
  const cached = fileIndexes.get(files);
  if (cached) return cached;
  const directories = new Map<string, number>();
  const parents: number[] = [];
  const directoryId = (path: string): number => {
    const known = directories.get(path);
    if (known !== undefined) return known;
    const separator = path.lastIndexOf('/');
    const parent = separator < 0 ? -1 : directoryId(path.slice(0, separator));
    const id = parents.push(parent) - 1;
    directories.set(path, id);
    return id;
  };
  const entries = files.map((file): IndexedFile => {
    const separator = file.path.lastIndexOf('/');
    return {
      file,
      lowerName: file.name.toLocaleLowerCase(),
      lowerPath: file.path.toLocaleLowerCase(),
      directory: separator < 0 ? -1 : directoryId(file.path.slice(0, separator)),
    };
  });
  const index: FileIndex = { entries, directories, parents };
  fileIndexes.set(files, index);
  return index;
}

function indexFolders(folders: readonly FolderMentionItem[]): readonly IndexedFolder[] {
  const cached = folderIndexes.get(folders);
  if (cached) return cached;
  const index: IndexedFolder[] = [];
  for (const folder of folders) {
    const path = normalizeFolderPath(folder.path);
    if (!path) continue;
    index.push({ name: folder.name, path, lowerName: folder.name.toLocaleLowerCase(), lowerPath: path.toLocaleLowerCase() });
  }
  folderIndexes.set(folders, index);
  return index;
}

/** Newest file mtime at or below each directory id. */
function directoryMtimes(index: FileIndex): Float64Array {
  const mtimes = new Float64Array(index.parents.length);
  for (const { directory, file } of index.entries) {
    if (directory >= 0) mtimes[directory] = Math.max(mtimes[directory], file.stat.mtime);
  }
  // Children have higher ids, so each directory's total is complete before it reaches the parent.
  for (let id = index.parents.length - 1; id >= 0; id--) {
    const parent = index.parents[id];
    if (parent >= 0) mtimes[parent] = Math.max(mtimes[parent], mtimes[id]);
  }
  return mtimes;
}

/**
 * The parent folder is secondary text so a long one cannot push the entry's own name out of a narrow menu.
 * The query is marked in the name when it matches there, otherwise wherever it falls in the path.
 */
function vaultRowText(path: string, query: string): Pick<ComposerDropdownValueItem, 'label' | 'labelMatch' | 'detail' | 'detailMatch'> {
  const separator = path.lastIndexOf('/');
  const nameStart = separator + 1;
  const label = path.slice(nameStart);
  const nameMatch = findQueryMatch(label, query);
  if (separator < 0) return { label, labelMatch: nameMatch };
  const detail = path.slice(0, separator);
  const pathMatch = nameMatch ? undefined : findQueryMatch(path, query);
  if (!pathMatch) return { label, labelMatch: nameMatch, detail };
  return {
    label,
    labelMatch: pathMatch.end > nameStart ? { start: 0, end: pathMatch.end - nameStart } : undefined,
    detail,
    detailMatch: { start: pathMatch.start, end: Math.min(pathMatch.end, separator) },
  };
}

function withLabelMatch(item: ComposerDropdownValueItem, query: string): ComposerDropdownValueItem {
  return { ...item, labelMatch: findQueryMatch(item.label, query) };
}

function containsQuery(entry: { readonly lowerName: string; readonly lowerPath: string }, query: string): boolean {
  return entry.lowerName.includes(query) || entry.lowerPath.includes(query);
}

export class MentionSource implements ComposerDropdownSource {
  readonly id = 'mentions';

  private readonly listeners = new Set<() => void>();
  /**
   * Latest vault scan, reused while the query and vault arrays are unchanged and narrowed as the query extends.
   * It also remembers a miss: extending a query that matched nothing narrows an empty list, until the vault changes.
   */
  #lastScan: VaultScan | null = null;

  constructor(
    private readonly callbacks: MentionSourceCallbacks,
    private readonly options: MentionSourceOptions = {},
  ) {}

  destroy(): void {
    this.listeners.clear();
    this.#lastScan = null;
  }

  load(
    match: ComposerTriggerMatch,
    signal: AbortSignal,
  ): readonly ComposerDropdownValueItem[] {
    if (signal.aborted) throw new DOMException('Mention lookup was cancelled.', 'AbortError');
    const query = match.query.toLocaleLowerCase();
    const exact: ComposerDropdownValueItem[] = [];
    const prefixes: ComposerDropdownValueItem[] = [];
    const substrings: ComposerDropdownValueItem[] = [];
    for (const item of this.options.getProfileItems?.() ?? []) {
      const name = item.label.toLocaleLowerCase();
      const marked = withLabelMatch(item, query);
      if (name === query) exact.push(marked);
      else if (name.startsWith(query)) prefixes.push(marked);
      else if (name.includes(query)) substrings.push(marked);
    }
    const vault = this.#vaultItems(query, this.options.getSessionItems?.() ?? []);
    return [...exact, ...prefixes, ...vault, ...substrings];
  }

  match(input: string, cursor: number): ComposerTriggerMatch | null {
    const before = input.slice(0, cursor);
    const index = before.lastIndexOf('@');
    if (index < 0 || (index > 0 && !/\s/.test(before[index - 1]))) return null;
    const query = before.slice(index + 1);
    // A completed `@[label](target)` mention token is not an open trigger.
    if (/^\[(?:\\[\\\]]|[^\]\\\r\n])*\]\([^\s)]+\)/.test(query)) return null;
    // Once a spaced query matches no name, further typing cannot match again; close for the rest of the line.
    if (/\s/.test(query)) {
      const lowerQuery = query.toLocaleLowerCase();
      if (!this.#hasAnyMatch(lowerQuery)) return null;
    }
    return {
      atInputStart: index === 0,
      end: cursor,
      query,
      start: index,
      trigger: '@',
    };
  }

  select(
    item: ComposerDropdownValueItem,
    _match: ComposerTriggerMatch,
  ): ComposerSelectionAction {
    return {
      kind: 'replace',
      text: item.replacement,
    };
  }

  invalidate(): void {
    this.#lastScan = null;
    this.notify();
  }

  subscribeInvalidation(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  #hasAnyMatch(query: string): boolean {
    const scan = this.#scan(query);
    return scan.matchingFolders.length > 0
      || scan.matchingFiles.length > 0
      || this.options.getProfileItems?.().some(item => item.label.toLocaleLowerCase().includes(query))
      || (this.options.getSessionItems?.() ?? []).some(item => item.label.toLocaleLowerCase().includes(query));
  }

  #scan(query: string): VaultScan {
    const files = indexFiles(this.callbacks.getCachedVaultFiles());
    const folders = indexFolders(this.callbacks.getCachedVaultFolders());
    const last = this.#lastScan;
    // Substring search is monotonic: an extended query matches a subset of the shorter query's matches.
    const base = last && last.files === files && last.folders === folders && query.startsWith(last.query) ? last : null;
    if (base?.query === query) return base;
    const scan: VaultScan = {
      files,
      folders,
      query,
      matchingFiles: query
        ? (base?.matchingFiles ?? files.entries).filter(entry => containsQuery(entry, query))
        : files.entries,
      matchingFolders: query
        ? (base?.matchingFolders ?? folders).filter(entry => containsQuery(entry, query))
        : folders,
    };
    this.#lastScan = scan;
    return scan;
  }

  #vaultItems(query: string, sessions: readonly SessionMentionItem[]): readonly ComposerDropdownValueItem[] {
    type Scored = {
      readonly path: string;
      readonly mtime: number;
      readonly name: string;
      readonly starts: boolean;
      readonly type: 'file' | 'folder' | 'session';
      readonly item?: ComposerDropdownValueItem;
    };
    const compare = (left: Scored, right: Scored): number => {
      if (left.starts !== right.starts) return left.starts ? -1 : 1;
      if (left.mtime !== right.mtime) return right.mtime - left.mtime;
      if (left.type !== right.type) return ['file', 'folder', 'session'].indexOf(left.type) - ['file', 'folder', 'session'].indexOf(right.type);
      return left.name.localeCompare(right.name);
    };
    // Keep a small sorted result set instead of sorting every matching vault entry.
    // Insert after equal entries to preserve the vault's stable tie order.
    const retain = (items: Scored[], item: Scored, limit: number): void => {
      if (items.length === limit && compare(item, items[limit - 1]) >= 0) return;
      let low = 0;
      let high = items.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (compare(item, items[middle]) < 0) high = middle;
        else low = middle + 1;
      }
      items.splice(low, 0, item);
      if (items.length > limit) items.pop();
    };
    const scan = this.#scan(query);
    const fileItems: Scored[] = [];
    for (const { file, lowerName } of scan.matchingFiles) {
      retain(fileItems, {
        path: file.path,
        mtime: file.stat.mtime,
        name: file.name,
        starts: lowerName.startsWith(query),
        type: 'file',
      }, 100);
    }

    // A folder ranks by the newest file anywhere below it.
    const mtimes = scan.matchingFolders.length > 0 ? directoryMtimes(scan.files) : null;
    const folders: Scored[] = [];
    for (const folder of scan.matchingFolders) {
      const directory = scan.files.directories.get(folder.path);
      retain(folders, {
        path: folder.path,
        name: folder.name,
        mtime: mtimes && directory !== undefined ? mtimes[directory] : 0,
        starts: folder.lowerName.startsWith(query),
        type: 'folder',
      }, 50);
    }

    const sessionItems: Scored[] = sessions.filter(item => item.label.toLocaleLowerCase().includes(query))
      .map(item => ({ path: item.id, name: item.label, mtime: item.mtime,
        starts: item.label.toLocaleLowerCase().startsWith(query), type: 'session', item }));
    return [...folders, ...fileItems, ...sessionItems]
      .sort(compare)
      .map((scored): ComposerDropdownValueItem => {
        if (scored.item) return withLabelMatch(scored.item, query);
        const text = vaultRowText(scored.path, query);
        if (scored.type === 'folder') {
          return {
            ...text,
            className: 'is-vault-entry',
            icon: 'folder',
            id: `vault-folder:${scored.path}`,
            kind: 'value',
            label: `${text.label}/`,
            replacement: `@${scored.path}/ `,
            ariaLabel: `${scored.path}/`,
          };
        }
        return {
          ...text,
          className: 'is-vault-entry',
          icon: vaultFileIcon(scored.name),
          id: `vault-file:${scored.path}`,
          kind: 'value',
          replacement: (this.options.formatVaultFileMention ?? formatVaultFileMention)(scored.path),
          ariaLabel: scored.path,
        };
      });
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
