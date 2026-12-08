import { parser } from '@lezer/markdown';

import {
  escapeMathDelimitersForStreaming,
  extractMarkdownMath,
  normalizeLatexMathDelimiters,
} from '@/utils/markdownMath';

describe('markdownMath', () => {
  describe('normalizeLatexMathDelimiters', () => {
    it.each([
      String.raw`Escaped \*punctuation\* and C:\Users\example\notes.`,
      String.raw`Unmatched closing delimiters \) and \].`,
      String.raw`An escaped price \$5 and dollar math $x$.`,
    ])('skips parsing without a LaTeX opening delimiter: %s', markdown => {
      const parse = vi.spyOn(parser, 'parse');
      try {
        expect(normalizeLatexMathDelimiters(markdown)).toBe(markdown);
        expect(parse).not.toHaveBeenCalled();
      } finally {
        parse.mockRestore();
      }
    });

    it('normalizes inline and display LaTeX delimiters', () => {
      const markdown = [
        'Inline \\(x<y\\).',
        '\\[',
        'y^2',
        '\\]',
      ].join('\n');

      expect(normalizeLatexMathDelimiters(markdown)).toBe([
        'Inline $x<y$.',
        '$$',
        'y^2',
        '$$',
      ].join('\n'));
    });

    it('preserves existing dollars and unmatched or escaped LaTeX delimiters', () => {
      expect(
        normalizeLatexMathDelimiters('Keep $x$ and $$y$$. Unmatched \\(z. Escaped \\\\(x\\\\).')
      ).toBe(
        'Keep $x$ and $$y$$. Unmatched \\(z. Escaped \\\\(x\\\\).'
      );
    });

    it('preserves delimiters in inline, fenced, and indented code', () => {
      const markdown = [
        '`inline \\(code\\)` and \\(math\\)',
        '```tex',
        '\\[fenced\\]',
        '```',
        '    \\(indented\\)',
      ].join('\n');

      expect(normalizeLatexMathDelimiters(markdown)).toBe([
        '`inline \\(code\\)` and $math$',
        '```tex',
        '\\[fenced\\]',
        '```',
        '    \\(indented\\)',
      ].join('\n'));
    });

    it('preserves link destinations, autolinks, wikilinks, and HTML tags', () => {
      const markdown = [
        '[\\(label\\)](https://host/a\\(b\\))',
        '<https://host/a\\(b\\)>',
        '[[page\\(id\\)]]',
        '<span title="\\(raw\\)">\\(visible\\)</span>',
      ].join('\n');

      expect(normalizeLatexMathDelimiters(markdown)).toBe([
        '[$label$](https://host/a\\(b\\))',
        '<https://host/a\\(b\\)>',
        '[[page\\(id\\)]]',
        '<span title="\\(raw\\)">$visible$</span>',
      ].join('\n'));
    });

    it.each([
      ['trims leading inline-boundary padding', 'Inline \\( x + y\\).', 'Inline $x + y$.'],
      ['trims trailing inline-boundary padding', 'Inline \\(x + y \\).', 'Inline $x + y$.'],
      ['trims both inline boundaries', 'Inline \\(  x + y  \\).', 'Inline $x + y$.'],
      ['trims multiple padded inline expressions', String.raw`Inline \( a \) and \( b \).`, String.raw`Inline $a$ and $b$.`],
      ['trims inline-boundary tabs', 'Inline \\(	x + y	\\).', 'Inline $x + y$.'],
      ['keeps internal expression spacing', 'Inline \\(  x   +   y  \\).', 'Inline $x   +   y$.'],
      ['keeps backslash-escaped TeX spaces at boundaries', String.raw`Inline \(\ x\ \).`, String.raw`Inline $\ x\ $.`],
      ['keeps explicit TeX spacing commands against trimmed padding', String.raw`Inline \( \,x\, \).`, String.raw`Inline $\,x\,$.`],
      ['keeps whitespace-only inline expressions', 'Inline \\(  \\).', 'Inline $  $.'],
      ['keeps whitespace-only inline expressions containing a newline', 'Inline \\( \n \\).', 'Inline $ \n $.'],
      ['keeps whitespace-only inline expressions containing NBSP', 'Inline \\( \u00a0 \\).', 'Inline $ \u00a0 $.'],
      ['keeps empty inline expressions', 'Inline \\(\\).', 'Inline $$.'],
      ['keeps unmatched inline closers with padding', 'Keep x + y \\).', 'Keep x + y \\).'],
      ['keeps unmatched inline openers with padding', 'Keep \\( x + y.', 'Keep \\( x + y.'],
      ['keeps display expression padding', 'Display \\[  x + y  \\].', 'Display $$  x + y  $$.'],
      ['keeps padded inline delimiters in protected Markdown', '`\\(  x  \\)` and [label](https://host/a\\(  x  \\)) and <span title="\\(  x  \\)">ok</span>', '`\\(  x  \\)` and [label](https://host/a\\(  x  \\)) and <span title="\\(  x  \\)">ok</span>'],
    ])('%s', (_name, markdown, expected) => {
      expect(normalizeLatexMathDelimiters(markdown)).toBe(expected);
    });

    it('preserves raw HTML bodies', () => {
      const markdown = '<pre>\n\\(literal\\)\n</pre>\n\\(visible\\)';
      expect(normalizeLatexMathDelimiters(markdown)).toBe(
        '<pre>\n\\(literal\\)\n</pre>\n$visible$'
      );
    });
  });

  describe('escapeMathDelimitersForStreaming', () => {
    it('bounds paragraph scans for currency tables followed by real math', () => {
      const rows = Array.from({ length: 400 }, (_, index) => `| Item ${index} | $${100 + index} |`);
      const markdown = `${rows.join('\n')}\n\n$x$`;
      const indexOf = String.prototype.indexOf;
      let newlineSearches = 0;
      let result: string;
      String.prototype.indexOf = function (search, position) {
        if (String(this) === markdown && search === '\n') newlineSearches += 1;
        return indexOf.call(this, search, position);
      };
      try {
        result = escapeMathDelimitersForStreaming(markdown);
      } finally {
        String.prototype.indexOf = indexOf;
      }
      expect(result).toBe(`${rows.map(row => row.replace('$', '\\$')).join('\n')}\n\n\\$x\\$`);
      expect(newlineSearches).toBeLessThan(rows.length * 10);
    });

    it('escapes inline and display math outside code', () => {
      expect(escapeMathDelimitersForStreaming('Use $x + y$ and $$z^2$$.')).toBe(
        'Use \\$x + y\\$ and \\$\\$z^2\\$\\$.'
      );
    });

    it('preserves inline and fenced code dollars', () => {
      const markdown = [
        'Text $x$',
        '`echo $PATH`',
        '```bash',
        'echo "$HOME"',
        '```',
      ].join('\n');

      expect(escapeMathDelimitersForStreaming(markdown)).toBe([
        'Text \\$x\\$',
        '`echo $PATH`',
        '```bash',
        'echo "$HOME"',
        '```',
      ].join('\n'));
    });

    it('keeps odd-backslash dollar escapes and escapes after even runs', () => {
      expect(escapeMathDelimitersForStreaming(String.raw`\$5 \\$x$`)).toBe(
        String.raw`\$5 \\\$x\$`
      );
    });

    it.each([
      "[guide](https://example.com/it's/$id)",
      '[guide](https://example.com/say"hi/$id)',
      '[guide](<https://example.com/a(b/$id>)',
      '[guide](<https://example.com/a)b/$id> "title")',
      "[guide](https://example.com/it's/$id 'title with ) inside')",
      '[guide](<https://example.com/a(b/$id> "title with ) inside")',
    ])('preserves valid link destinations with quotes or angle brackets: %s', destination => {
      const markdown = `${destination} and $visible$`;
      expect(escapeMathDelimitersForStreaming(markdown)).toBe(`${destination} and \\$visible\\$`);
    });

    it('does not alter dollars inside HTML attributes', () => {
      expect(escapeMathDelimitersForStreaming('<span title="$x$">value $y$</span>')).toBe(
        '<span title="$x$">value \\$y\\$</span>'
      );
    });
  });

  describe('extractMarkdownMath', () => {
    it('extracts inline and display math in source order while ignoring currency and escaped dollars', () => {
      const markdown = [
        'Cost is $10 and $20 (or $10-$20).',
        '',
        String.raw`Escaped \$5 stays text, while $a + b$ and $c = \text{\$1}$ hold.`,
        '',
        '$$',
        String.raw`\sum_{i=1}^n i = \frac{n(n+1)}{2}`,
        '$$',
      ].join('\n');

      expect(extractMarkdownMath(markdown)).toEqual([
        { source: '$a + b$', display: false, inFootnote: false },
        { source: String.raw`$c = \text{\$1}$`, display: false, inFootnote: false },
        { source: '$$\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n$$', display: true, inFootnote: false },
      ]);
    });

    it('skips code, links, images, wikilinks, raw HTML, and Obsidian comments', () => {
      const markdown = [
        '`$inline_code$` and [label $in_link$](https://host/$url1/$url2 "title $t1$ $t2$")',
        '![alt $in_img$](https://host/img.png) and [[note $wiki$]] and <span title="$attr$">$visible$</span>',
        '<!-- $html_comment$ --> and %% $obsidian_comment$ %%',
        '```tex',
        '$fenced$',
        '```',
        '    $indented$',
      ].join('\n');

      expect(extractMarkdownMath(markdown)).toEqual([
        { source: '$in_link$', display: false, inFootnote: false },
        { source: '$visible$', display: false, inFootnote: false },
      ]);
    });

    it('strips blockquote and list continuation prefixes from multiline display math', () => {
      const markdown = [
        '> [!note] Proof',
        '> $$',
        '> a^2 + b^2 = c^2',
        '>',
        '> d = 0',
        '> $$',
        '',
        '- Item:',
        '  $$',
        '  x + y = z',
        '  $$',
      ].join('\n');

      expect(extractMarkdownMath(markdown)).toEqual([
        { source: '$$\na^2 + b^2 = c^2\n\nd = 0\n$$', display: true, inFootnote: false },
        { source: '$$\nx + y = z\n$$', display: true, inFootnote: false },
      ]);
    });

    it('tags math inside block and inline footnotes', () => {
      const markdown = [
        '[^1]: Footnote with $f_1$',
        '    and continuation $f_2$.',
        '',
        'Body $b_1$ and inline^[note $f_3$] and $b_2$.[^1]',
      ].join('\n');

      expect(extractMarkdownMath(markdown)).toEqual([
        { source: '$f_1$', display: false, inFootnote: true },
        { source: '$f_2$', display: false, inFootnote: true },
        { source: '$b_1$', display: false, inFootnote: false },
        { source: '$f_3$', display: false, inFootnote: true },
        { source: '$b_2$', display: false, inFootnote: false },
      ]);
    });
  });

});
