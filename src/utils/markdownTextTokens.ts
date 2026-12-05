import { parser } from '@lezer/markdown';

interface TextToken { index: number; fullMatch: string }

/** Drops tokens that Markdown renders literally: escaped, multi-line, or within code. */
export type MarkdownTextTokenFilter = <T extends TextToken>(tokens: T[], allowCodeInToken?: boolean) => T[];

function findCodeRanges(text: string): Array<{ from: number; to: number }> {
  const codeRanges: Array<{ from: number; to: number }> = [];
  parser.parse(text).iterate({
    enter(node) {
      if (node.name === 'InlineCode' || node.name === 'FencedCode' || node.name === 'CodeBlock') {
        codeRanges.push({ from: node.from, to: node.to });
        return false;
      }
    },
  });
  return codeRanges;
}

function isEscaped(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && text.charCodeAt(start - 1) === 92 /* \ */) start--;
  return (index - start) % 2 === 1;
}

/** Filters any number of token sets for one text while parsing its Markdown at most once, and only when needed. */
export function createMarkdownTextTokenFilter(text: string): MarkdownTextTokenFilter {
  let codeRanges: Array<{ from: number; to: number }> | null = null;
  return (tokens, allowCodeInToken = false) => {
    if (!tokens.length) return [];
    const ranges = codeRanges ??= findCodeRanges(text);
    return tokens.filter(link => !isEscaped(text, link.index) && !/[\r\n]/.test(link.fullMatch)
      && !ranges.some(range => link.index < range.to
        && (allowCodeInToken ? link.index >= range.from : link.index + link.fullMatch.length > range.from)));
  };
}

export function filterMarkdownTextTokens<T extends TextToken>(
  text: string, tokens: T[], allowCodeInToken = false,
): T[] {
  return createMarkdownTextTokenFilter(text)(tokens, allowCodeInToken);
}
