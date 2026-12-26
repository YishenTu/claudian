import { escapeHTML } from '@/utils/html';
import { findTableLineBreaks, transformMarkdownSegments } from '@/utils/markdownSegments';

/**
 * Escapes message-authored raw HTML before Obsidian's MarkdownRenderer sees it.
 *
 * This runs *before* trusted HTML injection points such as image embeds, so
 * user text like `<meta-name>` renders as plain text while intentional plugin
 * markup can still be inserted afterward.
 *
 * Bare `<br>` tags in table cells stay, since Markdown has no other line break there. Elsewhere they are
 * escaped too: prose may name the tag, and a line holding only the tag would open an HTML block.
 */
export function escapeRawHTMLTags(markdown: string): string {
  if (!markdown.includes('<')) {
    return markdown;
  }

  const lineBreaks = findTableLineBreaks(markdown);
  return transformMarkdownSegments(markdown, {
    rawHtml: (text, start) => {
      let offset = start;
      // The capture group keeps the tags, at odd indexes.
      return text.split(/(<br[ \t]*\/?>)/i).map((part, index) => {
        const isLineBreak = index % 2 === 1 && lineBreaks.has(offset);
        offset += part.length;
        return isLineBreak ? part : escapeHTML(part);
      }).join('');
    },
  });
}
