import { blankCode, findSettledBlockBoundary, transformMarkdownSegments } from '@/utils/markdownSegments';

it.each([
  { preserveLiterals: false, expected: 'new [new](same.md) ![new](same.png) $new$\n\n$$\nnew\n$$\n' },
  { preserveLiterals: true, expected: 'new [same](same.md) ![same](same.png) $same$\n\n$$\nsame\n$$\n' },
])('keeps existing transforms compatible while optionally preserving literal math and links ($preserveLiterals)', ({ preserveLiterals, expected }) => {
  const source = 'same [same](same.md) ![same](same.png) $same$\n\n$$\nsame\n$$\n';
  expect(transformMarkdownSegments(source, {
    preserveLiterals,
    text: value => value.replaceAll('same', 'new'),
  })).toBe(expected);
});

it('preserves a complete multiline link while still transforming the surrounding prose', () => {
  const source = 'same [same\n`same` and same](same.md) same';
  expect(transformMarkdownSegments(source, {
    preserveLiterals: true,
    text: value => value.replaceAll('same', 'new'),
  })).toBe('new [same\n`same` and same](same.md) new');
});

it('leaves the line after an empty indented code block to the inline pass', () => {
  // The parser ends this empty code block at the newline, before the next line begins.
  expect(transformMarkdownSegments('>     \n`a', { text: value => value.toUpperCase() })).toBe('>     \n`A');
});

describe('blankCode', () => {
  it('blanks fenced, indented and inline code but keeps prose and line structure', () => {
    const markdown = 'See [^1] and `[^x]`.\n\n```js\nconst a = [b];\n```\n\n    [c]: d\n\n[e]: f\n';
    const blanked = blankCode(markdown);
    expect(blanked).toHaveLength(markdown.length);
    expect(blanked.split('\n').length).toBe(markdown.split('\n').length);
    expect(blanked).toContain('See [^1] and ');
    expect(blanked).toContain('[e]: f');
    expect(blanked).not.toMatch(/\[\^x|\[b\]|\[c\]/);
  });
});

describe('findSettledBlockBoundary', () => {
  // `|` marks the expected boundary; it is removed from the source.
  it.each([
    ['paragraphs after a blank line', 'one\ntwo\n\n|three\n'],
    ['the latest settled boundary', 'one\n\ntwo\n\n|three\n'],
    ['a paragraph before a partial line', 'one\n\n|two'],
    ['nothing while a line after a list is partial', '|1. one\n\n2'],
    ['a list before a complete line', '1. one\n\n|2\n'],
    ['nothing without a blank line', '|# Title\ntext\n'],
    ['nothing inside one loose list', '|- one\n\n- two\n'],
    ['nothing inside an open fence', '|```js\nconst a = 1;\n\nconst b = 2;\n'],
    ['a closed fence', '```js\nconst a = 1;\n\nconst b = 2;\n```\n\n|next\n'],
    ['nothing inside open display math', '|$$\na\n\nb\n'],
    ['after closed display math', 'x\n\n$$\na\n\nb\n$$\n\n|next\n'],
    ['nothing inside open bracket display math', '|\\[\na\n\nb\n'],
    ['after closed bracket display math', 'x\n\n\\[\na\n\nb\n\\]\n\n|next\n'],
    ['past math delimiters inside inline code', 'run `echo $$` here\n\n|next\n'],
    ['past math delimiters inside a fence nested in a list', '- run:\n  ```sh\n  echo $$\n  ```\n\n|$$\na\n\nb\n'],
    ['past escaped math delimiters', 'cost \\$$ here\n\n|next\n'],
    ['nothing inside an open comment', '|%%\nhidden\n\nstill\n'],
    ['after a comment containing a literal math opener', '%% examples: $$ or \\[ %%\n\n|next\n'],
    ['after display math containing a comment marker', '$$\n100%%\n$$\n\n|next\n'],
    ['with an open comment after closed math on the same line', '|$$x$$ %% a\n\nb\n'],
    ['nothing inside an unclosed HTML block', 'a\n\n|<pre>\n\nx\n'],
    ['indented code continued across blank lines', '    one\n\n    two\n\n|next\n'],
    ['nothing before a lazy blockquote continuation', '|> quote\nlazy\n'],
  ])('settles %s', (_name, marked) => {
    const expected = marked.indexOf('|');
    expect(findSettledBlockBoundary(marked.replace('|', ''))).toBe(expected);
  });

  it('reads on from an earlier settled boundary', () => {
    const source = 'one\n\ntwo\n\nthree\n';
    expect(findSettledBlockBoundary(source, 'one\n\n'.length)).toBe('one\n\ntwo\n\n'.length);
    expect(findSettledBlockBoundary(source, 'one\n\ntwo\n\n'.length)).toBe('one\n\ntwo\n\n'.length);
  });
});
