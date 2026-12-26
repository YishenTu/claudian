import { escapeRawHTMLTags } from '@/features/chat/rendering/markdown/markdownHTML';
import { escapeHTML } from '@/utils/html';

describe('markdownHtml', () => {
  describe('escapeRawHTMLTags', () => {
    it('escapes placeholder-style tags and raw HTML exactly', () => {
      expect(
        escapeRawHTMLTags('Use <meta-name> and <span title="A&B">value</span>.')
      ).toBe(
        'Use &lt;meta-name&gt; and &lt;span title=&quot;A&amp;B&quot;&gt;value&lt;/span&gt;.'
      );
    });

    it.each([
      ['every spelling, in header and body cells', '| I<br>J | D |\n| --- | --- |\n| A | 1<br>2<br/>3<br />4<BR><br>5 |'],
      ['rows without outer pipes', 'I | D\n--- | ---\n<br>A | 1<br>2'],
      ['a blockquoted table', '> | I | D |\n> | --- | --- |\n> | A | 1<br>2 |'],
      ['a list-nested table', '- item\n\n  | I | D |\n  | --- | --- |\n  | A | 1<br>2 |'],
      ['a table with CRLF line endings', '| I | D |\r\n| --- | --- |\r\n| A | 1<br>2 |\r\n'],
      ['a table with trailing spaces', '| I | D | \n| --- | --- |  \n| A | 1<br>2 | '],
      ['a table with a wikilink alias in its header', '| [[Note|I]] | D |\n| --- | --- |\n| A | 1<br>2 |'],
      ['a link label', '| I | D |\n| --- | --- |\n| A | [1<br>2](https://example.com) |'],
    ])('keeps table cell line breaks in %s', (_case, markdown) => {
      expect(escapeRawHTMLTags(markdown)).toBe(markdown);
    });

    it('escapes other HTML beside table cell line breaks', () => {
      const table = '| I | D |\n| --- | --- |\n';
      expect(escapeRawHTMLTags(`${table}| <b>A</b><br><i>B</i> | 1<br class="x">2<break>3</br> |`)).toBe(
        `${table}| &lt;b&gt;A&lt;/b&gt;<br>&lt;i&gt;B&lt;/i&gt; | 1&lt;br class=&quot;x&quot;&gt;2&lt;break&gt;3&lt;/br&gt; |`
      );
      expect(escapeRawHTMLTags(`${table}| A | <span title="1<br>2">3</span> |`)).toBe(
        `${table}| A | &lt;span title=&quot;1&lt;br&gt;2&quot;&gt;3&lt;/span&gt; |`
      );
    });

    it('escapes line break tags outside table cells', () => {
      // A line holding only the tag would open an HTML block and leave the Markdown after it unparsed.
      expect(escapeRawHTMLTags('Use <br> | here\n\n<br>\n**bold**\n\n| I |\n| --- |\n| A<br>B |\n\nafter<br>')).toBe(
        'Use &lt;br&gt; | here\n\n&lt;br&gt;\n**bold**\n\n| I |\n| --- |\n| A<br>B |\n\nafter&lt;br&gt;'
      );
      // GFM lets any line continue a table, but Obsidian ends it at a line without a pipe.
      expect(escapeRawHTMLTags('| I |\n| --- |\n| A<br>B |\n<br>\n**bold**')).toBe(
        '| I |\n| --- |\n| A<br>B |\n&lt;br&gt;\n**bold**'
      );
      expect(escapeRawHTMLTags('| I | D |\n| --- | --- |\n| A | 1<br>2 |\nLegend:\n<br> | line break')).toBe(
        '| I | D |\n| --- | --- |\n| A | 1<br>2 |\nLegend:\n&lt;br&gt; | line break'
      );
    });

    it('escapes an HTML block opening tag that spans lines', () => {
      // A line starting with `>` inside the tag would start a blockquote only in a paragraph.
      expect(escapeRawHTMLTags('<div\n class="box"\n>\nhello\n</div>'))
        .toBe('&lt;div\n class=&quot;box&quot;\n&gt;\nhello\n&lt;/div&gt;');
    });

    it('escapes a tag continuing onto a lazy blockquote line', () => {
      expect(escapeRawHTMLTags('> a <b title="x\ny">z</b>')).toBe('> a &lt;b title=&quot;x\ny&quot;&gt;z&lt;/b&gt;');
    });

    it('ends an unclosed tag at its paragraph, so later tags escape on their own', () => {
      expect(escapeRawHTMLTags('a <b c\n\nd <i>x</i>')).toBe('a <b c\n\nd &lt;i&gt;x&lt;/i&gt;');
    });

    it('preserves inline, fenced, and indented code', () => {
      const markdown = [
        '`<meta-name>` and <meta-name>',
        '```html',
        '<my-component>',
        '```',
        '    <indented-code>',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        '`<meta-name>` and &lt;meta-name&gt;',
        '```html',
        '<my-component>',
        '```',
        '    <indented-code>',
      ].join('\n'));
    });

    it('preserves blockquoted and list-nested fences and multiline code spans', () => {
      const markdown = [
        '> ```html',
        '> <blockquote-code>',
        '> ```',
        '- ```html',
        '  <list-code>',
        '  ```',
        '- > ~~~html',
        '  > <nested-code>',
        '  > ~~~',
        '10. ~~~html',
        '    <ordered-list-code>',
        '    ~~~',
        '<after-list>',
        '10. Item',
        '',
        '    ~~~html',
        '    <continued-list-code>',
        '    ~~~',
        '<after-continued-list>',
        '`multiline code',
        '<inline-code>` and <placeholder>',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        '> ```html',
        '> <blockquote-code>',
        '> ```',
        '- ```html',
        '  <list-code>',
        '  ```',
        '- > ~~~html',
        '  > <nested-code>',
        '  > ~~~',
        '10. ~~~html',
        '    <ordered-list-code>',
        '    ~~~',
        '&lt;after-list&gt;',
        '10. Item',
        '',
        '    ~~~html',
        '    <continued-list-code>',
        '    ~~~',
        '&lt;after-continued-list&gt;',
        '`multiline code',
        '<inline-code>` and &lt;placeholder&gt;',
      ].join('\n'));
    });

    it('does not close a root fence on container-like code lines', () => {
      const markdown = [
        '```markdown',
        '- ```',
        '> ```',
        '<inside-code>',
        '```',
        '<after-code>',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        '```markdown',
        '- ```',
        '> ```',
        '<inside-code>',
        '```',
        '&lt;after-code&gt;',
      ].join('\n'));
    });

    it('does not match multiline code spans across blank-line block boundaries', () => {
      const markdown = [
        'unmatched `',
        '',
        '<meta-name>',
        '',
        '`later',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        'unmatched `',
        '',
        '&lt;meta-name&gt;',
        '',
        '`later',
      ].join('\n'));

      const headingBoundary = [
        'unmatched `',
        '# Heading',
        '<meta-name>',
        '`later',
      ].join('\n');
      expect(escapeRawHTMLTags(headingBoundary)).toBe([
        'unmatched `',
        '# Heading',
        '&lt;meta-name&gt;',
        '`later',
      ].join('\n'));
    });

    it('does not match multiline inline spans across container boundaries', () => {
      const markdown = [
        'unmatched `',
        '- <list-placeholder>`',
        'unmatched `',
        '> <quote-placeholder>`',
        'unmatched $x',
        '- <math-list-placeholder>$',
        'unmatched $x',
        '> <math-quote-placeholder>$',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        'unmatched `',
        '- &lt;list-placeholder&gt;`',
        'unmatched `',
        '> &lt;quote-placeholder&gt;`',
        'unmatched $x',
        '- &lt;math-list-placeholder&gt;$',
        'unmatched $x',
        '> &lt;math-quote-placeholder&gt;$',
      ].join('\n'));
    });

    it('preserves multiline code spans within the same container paragraph', () => {
      const markdown = [
        '- `list code',
        '  <inside-list>` and <after-list>',
        '> `quote code',
        '> <inside-quote>` and <after-quote>',
        '- > `nested code',
        '  > <inside-nested>` and <after-nested>',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        '- `list code',
        '  <inside-list>` and &lt;after-list&gt;',
        '> `quote code',
        '> <inside-quote>` and &lt;after-quote&gt;',
        '- > `nested code',
        '  > <inside-nested>` and &lt;after-nested&gt;',
      ].join('\n'));
    });

    it('preserves angle comparisons inside inline and display math', () => {
      const markdown = '$x<y$ and $a>b$.\n$$c<d \\land d>e$$';
      expect(escapeRawHTMLTags(markdown)).toBe(markdown);
    });

    it('escapes HTML inside invalid inline math delimiters', () => {
      expect(
        escapeRawHTMLTags('Prices are $5 <meta-name> and $10.')
      ).toBe(
        'Prices are $5 &lt;meta-name&gt; and $10.'
      );
      expect(escapeRawHTMLTags('$ x<meta-name>$')).toBe('$ x&lt;meta-name&gt;$');
      expect(escapeRawHTMLTags('$x<meta-name> $')).toBe('$x&lt;meta-name&gt; $');
      expect(escapeRawHTMLTags('$x<meta-name>$10')).toBe('$x&lt;meta-name&gt;$10');
    });

    it('preserves backslash-escaped HTML-like text', () => {
      expect(escapeRawHTMLTags(String.raw`\<meta-name\> and <name>`)).toBe(
        String.raw`\<meta-name\> and &lt;name&gt;`
      );
      expect(escapeRawHTMLTags("\\`<name>\\`")).toBe("\\`&lt;name&gt;\\`");
    });

    it('preserves URI and email autolinks', () => {
      expect(
        escapeRawHTMLTags('<https://example.com/a> <user@example.com> <placeholder>')
      ).toBe(
        '<https://example.com/a> <user@example.com> &lt;placeholder&gt;'
      );
    });

    it('preserves image wikilinks for later embed processing', () => {
      expect(escapeRawHTMLTags('![[<image-name>.png|<alt>]]')).toBe(
        '![[<image-name>.png|<alt>]]'
      );
    });

    it('escapes multiline HTML constructs and declarations', () => {
      const markdown = [
        '<!--',
        '<comment-body>',
        '-->',
        '<span',
        ' title="A&B">',
        'value',
        '</span>',
        '<!DOCTYPE html>',
        '<!doctype html>',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        '&lt;!--',
        '&lt;comment-body&gt;',
        '--&gt;',
        '&lt;span',
        ' title=&quot;A&amp;B&quot;&gt;',
        'value',
        '&lt;/span&gt;',
        '&lt;!DOCTYPE html&gt;',
        '&lt;!doctype html&gt;',
      ].join('\n'));
    });

    it.each([
      ['comment', '<!--\n<meta-name>'],
      ['CDATA section', '<![CDATA[\n<meta-name>'],
      ['processing instruction', '<?target\n<meta-name>'],
    ])('escapes an unclosed HTML %s through EOF', (_kind, markdown) => {
      expect(escapeRawHTMLTags(markdown)).toBe(escapeHTML(markdown));
    });

    it('distinguishes paragraph continuation indentation from indented code', () => {
      const markdown = [
        'Use:',
        '    <paragraph-placeholder>',
        '',
        '    <root-code>',
        '',
        '>     <quote-code>',
        '',
        '> Use:',
        '>     <quote-paragraph-placeholder>',
        '',
        '- Use:',
        '      <list-paragraph-placeholder>',
        '',
        '      <list-code>',
        '',
        '# Heading',
        '    <heading-code>',
        '',
        '<!-- closed -->',
        '    <html-following-code>',
      ].join('\n');

      expect(escapeRawHTMLTags(markdown)).toBe([
        'Use:',
        '    &lt;paragraph-placeholder&gt;',
        '',
        '    <root-code>',
        '',
        '>     <quote-code>',
        '',
        '> Use:',
        '>     &lt;quote-paragraph-placeholder&gt;',
        '',
        '- Use:',
        '      &lt;list-paragraph-placeholder&gt;',
        '',
        '      <list-code>',
        '',
        '# Heading',
        '    <heading-code>',
        '',
        '&lt;!-- closed --&gt;',
        '    <html-following-code>',
      ].join('\n'));
    });
  });
});
