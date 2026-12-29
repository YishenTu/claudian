import type { App, TFile } from 'obsidian';

/** The open note, unless it has an excluded tag or its tags are not indexed yet. */
export function readEligibleActiveNote(
  app: Pick<App, 'workspace' | 'metadataCache'>,
  excludedTags: readonly string[],
): TFile | null {
  const file = app.workspace.getActiveFile();
  return isEligibleNote(app, file, excludedTags) ? file : null;
}

export function isEligibleNote(
  app: Pick<App, 'metadataCache'>, file: TFile | null, excludedTags: readonly string[],
): file is TFile {
  if (file?.extension.toLocaleLowerCase() !== 'md') return false;
  if (excludedTags.length === 0) return true;
  const cache = app.metadataCache.getFileCache(file);
  if (!cache) return false;
  const frontmatterTags: unknown = cache.frontmatter?.tags;
  const fileTags = [
    ...(Array.isArray(frontmatterTags) ? frontmatterTags : [frontmatterTags]).filter(tag => typeof tag === 'string'),
    ...cache.tags?.map(tag => tag.tag) ?? [],
  ];
  const normalizeTag = (tag: string): string => tag.replace(/^#/, '').toLowerCase();
  const excluded = new Set(excludedTags.map(normalizeTag));
  return !fileTags.some(tag => excluded.has(normalizeTag(tag)));
}
