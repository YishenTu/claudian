import { formatFolderMention } from '@/shared/mention/formatMention';
import { parseWikilinks } from '@/utils/fileLink';
import { createMarkdownTextTokenFilter, type MarkdownTextTokenFilter } from '@/utils/markdownTextTokens';

export function formatComposerWikilink(path: string): string {
  const displayName = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '');
  return `[[${path}|${displayName}]] `;
}

/** A note, file or folder as choosing it from the @ menu writes it. */
export function formatComposerVaultMention(path: string, isFolder: boolean): string {
  return isFolder ? formatFolderMention(path) : formatComposerWikilink(path);
}

export function findComposerWikilinks(
  text: string, filter: MarkdownTextTokenFilter = createMarkdownTextTokenFilter(text),
): ReturnType<typeof parseWikilinks> {
  if (!text.includes('[[')) return [];
  return filter(parseWikilinks(text));
}
