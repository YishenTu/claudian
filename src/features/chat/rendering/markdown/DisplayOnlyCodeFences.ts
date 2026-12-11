import { loadPrism } from 'obsidian';

import { transformMarkdownSegments } from '@/utils/markdownSegments';

const PLACEHOLDER_LANGUAGE_PREFIX = 'claudian-display-only-fence-';

interface PrismHighlighter {
  highlightElement(element: Element): void;
}

function isPrismHighlighter(value: unknown): value is PrismHighlighter {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  return typeof (value as Record<string, unknown>).highlightElement === 'function';
}

export interface DisplayOnlyCodeFence {
  placeholderLanguage: string;
  originalLanguage: string;
  /** The info string after the language, which the rendered DOM does not keep. */
  attributes: string;
  /** False while a streaming fence still lacks its closing fence. */
  closed: boolean;
}

/** A fence's rendered `code` element, once its display language is restored. */
export interface RestoredCodeFence {
  fence: DisplayOnlyCodeFence;
  code: HTMLElement;
}

export interface PreparedDisplayOnlyCodeFences {
  markdown: string;
  fences: DisplayOnlyCodeFence[];
}

/**
 * Replaces fence languages so Obsidian cannot dispatch registered code-block processors,
 * except languages in `pluginLanguages` (lowercase), which reach their processors untouched.
 */
export function prepareDisplayOnlyCodeFences(
  markdown: string,
  pluginLanguages: ReadonlySet<string> = new Set(),
): PreparedDisplayOnlyCodeFences {
  const fences: DisplayOnlyCodeFence[] = [];
  // A fence needs at least three consecutive backticks or tildes, even in a container.
  // Ordinary prose reaches this path on every streaming render.
  if (!markdown.includes('```') && !markdown.includes('~~~')) {
    return { markdown, fences };
  }
  const preparedMarkdown = transformMarkdownSegments(markdown, {
    fence: (opener, fence) => {
      const languageMatch = fence.info.match(/^([\t ]*)(\S+)(.*)$/);
      if (!languageMatch) {
        return opener;
      }

      const originalLanguage = languageMatch[2];
      if (pluginLanguages.has(originalLanguage.toLowerCase())) {
        return opener;
      }

      const placeholderLanguage = `${PLACEHOLDER_LANGUAGE_PREFIX}${fences.length}`;
      fences.push({ placeholderLanguage, originalLanguage, attributes: languageMatch[3].trim(), closed: fence.closed });

      const transformedInfo = `${languageMatch[1]}${placeholderLanguage}${languageMatch[3]}`;
      return opener.slice(0, fence.infoStart)
        + transformedInfo
        + opener.slice(fence.infoStart + fence.info.length);
    },
  });

  return { markdown: preparedMarkdown, fences };
}

/**
 * Restores display metadata after Markdown post-processors finish, then highlights the code.
 * A streaming render can leave still-open fences unhighlighted: their code changes every update.
 */
export async function restoreDisplayOnlyCodeFences(
  container: HTMLElement,
  fences: readonly DisplayOnlyCodeFence[],
  options?: { highlightOpenFences?: boolean },
): Promise<RestoredCodeFence[]> {
  const restored: RestoredCodeFence[] = [];
  const codeBlocks: HTMLElement[] = [];

  for (const fence of fences) {
    const placeholderClass = `language-${fence.placeholderLanguage}`;
    const code = container.querySelector<HTMLElement>(`code.${placeholderClass}`);
    if (!code) {
      continue;
    }

    code.classList.remove(placeholderClass);
    code.classList.add(`language-${fence.originalLanguage}`);
    restored.push({ fence, code });
    if (fence.closed || options?.highlightOpenFences !== false) codeBlocks.push(code);
  }

  if (codeBlocks.length === 0) {
    return restored;
  }

  try {
    const prism: unknown = await loadPrism();
    if (!isPrismHighlighter(prism)) {
      return restored;
    }
    for (const code of codeBlocks) {
      prism.highlightElement(code);
    }
  } catch {
    // Language restoration is authoritative; highlighting is best-effort.
  }
  return restored;
}

/** Highlights one code element whose text changed after its fence was restored; best-effort like the rest. */
export async function highlightCode(code: HTMLElement): Promise<void> {
  try {
    const prism: unknown = await loadPrism();
    if (isPrismHighlighter(prism)) prism.highlightElement(code);
  } catch {
    // The plain text stays readable and copyable.
  }
}

/** Normalizes the user's plugin-rendered fence languages for case-insensitive matching. */
export function getPluginFenceLanguageSet(languages: readonly string[] | undefined): Set<string> {
  return new Set((languages ?? []).map(language => language.trim().toLowerCase()).filter(Boolean));
}
