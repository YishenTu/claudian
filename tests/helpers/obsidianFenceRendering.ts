/**
 * Obsidian boundary fixture for suites that need rendered code blocks: like Obsidian's renderer, each fenced block
 * becomes `pre > code.language-*` with the native copy button, an unclosed fence runs to the end, and other text
 * becomes paragraphs. Install it as `MarkdownRenderer.render`'s implementation.
 */
export function renderFencesAsHost(markdown: string, target: HTMLElement): void {
  const fence = /^(`{3,}|~{3,})[ \t]*(\S*)[^\n]*\n([\s\S]*?)(?:\n\1[ \t]*(?:\n|(?![\s\S]))|(?![\s\S]))/gm;
  let last = 0;
  for (let match = fence.exec(markdown); match; match = fence.exec(markdown)) {
    const before = markdown.slice(last, match.index).trim();
    if (before) target.createEl('p', { text: before });
    const pre = target.createEl('pre');
    pre.createEl('code', { cls: match[2] ? `language-${match[2]}` : undefined, text: match[3] });
    pre.createEl('button', { text: 'Copy', cls: 'copy-code-button', attr: { type: 'button' } });
    last = match.index + match[0].length;
  }
  const after = markdown.slice(last).trim();
  if (after) target.createEl('p', { text: after });
}
