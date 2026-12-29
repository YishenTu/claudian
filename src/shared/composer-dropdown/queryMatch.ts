import type { ComposerTextMatch } from './types';

/** Maps search-key offsets to enclosing boundaries in the unchanged text. */
function originalMatchRange(text: string, key: string, start: number, end: number): ComposerTextMatch {
  if (key.length === text.length) return { start, end };
  let originalStart = 0;
  let originalEnd = text.length;
  let boundary = 0;
  for (const character of text) {
    boundary += character.length;
    const foldedBoundary = text.slice(0, boundary).toLocaleLowerCase().length;
    if (foldedBoundary <= start) originalStart = boundary;
    if (foldedBoundary >= end) {
      originalEnd = boundary;
      break;
    }
  }
  return { start: originalStart, end: originalEnd };
}

/** First occurrence of a lowercase query in the text as displayed; undefined for an empty query or no match. */
export function findQueryMatch(text: string, query: string): ComposerTextMatch | undefined {
  if (!query) return undefined;
  const key = text.toLocaleLowerCase();
  const start = key.indexOf(query);
  return start < 0 ? undefined : originalMatchRange(text, key, start, start + query.length);
}
