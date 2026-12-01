import { escapeTableWikilinkPipes, parseWikilinks } from '@/utils/fileLink';

describe('parseWikilinks', () => {
  describe('basic wikilinks', () => {
    it('matches simple wikilink', () => {
      const matches = parseWikilinks('[[note.md]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note.md');
      expect(matches[0].displayText).toBe('note.md');
    });

    it('matches wikilink without extension', () => {
      const matches = parseWikilinks('[[note]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note');
    });

    it('matches wikilink with folder path', () => {
      const matches = parseWikilinks('[[folder/subfolder/note.md]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('folder/subfolder/note.md');
    });

    it('matches wikilink in surrounding text', () => {
      const matches = parseWikilinks('Check [[note.md]] for info');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note.md');
      expect(matches[0].index).toBe(6);
    });
  });

  describe('wikilinks with display text', () => {
    it('matches wikilink with pipe alias', () => {
      const matches = parseWikilinks('[[note.md|My Note]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note.md');
      expect(matches[0].fullMatch).toBe('[[note.md|My Note]]');
    });

    it.each([
      ['[[note.md|My Display Text]]', 'note.md', 'My Display Text'],
      ['[[note.md|Left | Right]]', 'note.md', 'Left | Right'],
      ['[[note.md#section|Left | Right]]', 'note.md#section', 'Left | Right'],
      ['[[note.md|Trailing |]]', 'note.md', 'Trailing |'],
    ])('extracts complete display text from %s', (fullMatch, linkTarget, displayText) => {
      expect(parseWikilinks(`See ${fullMatch} here`)).toEqual([{
        index: 4,
        fullMatch,
        linkPath: 'note.md',
        linkTarget,
        displayText,
      }]);
    });
  });

  describe('wikilinks with headings and blocks', () => {
    it('matches wikilink with heading reference', () => {
      const matches = parseWikilinks('[[note.md#section]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note.md');
    });

    it('matches wikilink with block reference', () => {
      const matches = parseWikilinks('[[note.md^blockid]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note.md');
    });

    it('matches wikilink with heading and display text', () => {
      const matches = parseWikilinks('[[note.md#section|Section Link]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note.md');
    });
  });

  describe('multiple wikilinks', () => {
    it('matches multiple wikilinks in text', () => {
      const matches = parseWikilinks('See [[note1.md]] and [[note2.md]]');
      expect(matches).toHaveLength(2);
      expect(matches[0].linkPath).toBe('note2.md');
      expect(matches[1].linkPath).toBe('note1.md');
    });

    it('matches consecutive wikilinks', () => {
      const matches = parseWikilinks('[[a.md]][[b.md]]');
      expect(matches).toHaveLength(2);
    });

    it('captures correct indices for multiple matches', () => {
      const text = '[[first.md]] middle [[second.md]]';
      const matches = parseWikilinks(text);
      expect(matches[0].index).toBe(20);
      expect(matches[1].index).toBe(0);
    });
  });

  describe('image embeds (should NOT match)', () => {
    it('does not match image embed', () => {
      const matches = parseWikilinks('![[image.png]]');
      expect(matches).toHaveLength(0);
    });

    it('does not match image embed with alt text', () => {
      const matches = parseWikilinks('![[image.png|alt text]]');
      expect(matches).toHaveLength(0);
    });

    it('matches file link but not image embed', () => {
      const matches = parseWikilinks('[[note.md]] and ![[image.png]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('note.md');
    });

    it('handles mixed file links and image embeds', () => {
      const text = '![[img1.png]] [[file.md]] ![[img2.png]] [[other.md]]';
      const matches = parseWikilinks(text);
      expect(matches).toHaveLength(2);
      expect(matches[0].linkPath).toBe('other.md');
      expect(matches[1].linkPath).toBe('file.md');
    });
  });

  describe('edge cases', () => {
    it('handles empty text', () => {
      const matches = parseWikilinks('');
      expect(matches).toHaveLength(0);
    });

    it('handles text without wikilinks', () => {
      const matches = parseWikilinks('Just plain text here');
      expect(matches).toHaveLength(0);
    });

    it('handles incomplete wikilink syntax', () => {
      const matches = parseWikilinks('[[incomplete');
      expect(matches).toHaveLength(0);
    });

    it('matches wikilink at start of text', () => {
      const matches = parseWikilinks('[[note.md]] is first');
      expect(matches).toHaveLength(1);
      expect(matches[0].index).toBe(0);
    });

    it('matches wikilink at end of text', () => {
      const matches = parseWikilinks('last is [[note.md]]');
      expect(matches).toHaveLength(1);
    });

    it('handles special characters in path', () => {
      const matches = parseWikilinks('[[folder/my note (2024).md]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('folder/my note (2024).md');
    });

    it('handles spaces in filename', () => {
      const matches = parseWikilinks('[[my long filename.md]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('my long filename.md');
    });

    it('handles deep folder paths', () => {
      const matches = parseWikilinks('[[a/b/c/d/e/note.md]]');
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('a/b/c/d/e/note.md');
    });
  });

  describe('real-world examples', () => {
    it('matches typical vault path from screenshot', () => {
      const text = 'Found in [[30.areas/a.finance/Investment lessons/2024.Current trading lessons.md]]';
      const matches = parseWikilinks(text);
      expect(matches).toHaveLength(1);
      expect(matches[0].linkPath).toBe('30.areas/a.finance/Investment lessons/2024.Current trading lessons.md');
    });

    it('matches multiple paths in a list', () => {
      const text = `
1. [[30.areas/finance/note1.md]] - First
2. [[30.areas/finance/note2.md]] - Second
      `;
      const matches = parseWikilinks(text);
      expect(matches).toHaveLength(2);
    });

    it('handles markdown formatting around links', () => {
      const text = 'Check **[[important.md]]** for *[[details.md]]*';
      const matches = parseWikilinks(text);
      expect(matches).toHaveLength(2);
    });
  });

  describe('wikilink target extraction', () => {
    it('keeps heading references in target', () => {
      expect(parseWikilinks('[[note#section]]')[0].linkTarget).toBe('note#section');
    });

    it('keeps block references in target', () => {
      expect(parseWikilinks('[[note^block]]')[0].linkTarget).toBe('note^block');
    });

    it('drops display text while preserving anchors', () => {
      expect(parseWikilinks('[[note#section|Alias]]')[0].linkTarget).toBe('note#section');
    });
  });
});

describe('escapeTableWikilinkPipes', () => {
  it('escapes unescaped pipes inside wikilinks on Markdown table rows', () => {
    const markdown = [
      '| Operation | Note |',
      '|---|---|',
      '| Dot Product | [[References/Dot Product.md|Dot Product]] |',
      '| Cross Product | [[References/Cross Product.md#Formula|Cross]] |',
      '| Block | [[note.md^blk|Block Ref]] |',
    ].join('\n');

    expect(escapeTableWikilinkPipes(markdown)).toBe([
      '| Operation | Note |',
      '|---|---|',
      '| Dot Product | [[References/Dot Product.md\\|Dot Product]] |',
      '| Cross Product | [[References/Cross Product.md#Formula\\|Cross]] |',
      '| Block | [[note.md^blk\\|Block Ref]] |',
    ].join('\n'));
  });

  it('escapes header wikilinks, multi-link cells, and non-image embeds in tables', () => {
    const markdown = [
      '| [[header.md|Header]] | Embeds |',
      '|:---|---:|',
      '| [[a.md|A]] and [[b.md|B]] | ![[note.md|Embedded Note]] |',
    ].join('\n');

    expect(escapeTableWikilinkPipes(markdown)).toBe([
      '| [[header.md\\|Header]] | Embeds |',
      '|:---|---:|',
      '| [[a.md\\|A]] and [[b.md\\|B]] | ![[note.md\\|Embedded Note]] |',
    ].join('\n'));
  });

  it('does not double-escape already escaped wikilink pipes or alter alias-free links', () => {
    const markdown = [
      '| A | B |',
      '|---|---|',
      '| [[note.md\\|Already Escaped]] | [[plain.md]] |',
    ].join('\n');

    expect(escapeTableWikilinkPipes(markdown)).toBe(markdown);
  });

  it('supports single-column, pipe-less outer border, and blockquoted tables', () => {
    const singleColumn = '| Col |\n| --- |\n| [[note.md|Alias]] |';
    expect(escapeTableWikilinkPipes(singleColumn)).toBe('| Col |\n| --- |\n| [[note.md\\|Alias]] |');

    const noOuterPipes = 'Col1 | Col2\n--- | ---\n[[note.md|Alias]] | Value';
    expect(escapeTableWikilinkPipes(noOuterPipes)).toBe('Col1 | Col2\n--- | ---\n[[note.md\\|Alias]] | Value');

    const blockquoted = '> | Col1 | Col2 |\n> |---|---|\n> | 1 | [[note.md|Alias]] |';
    expect(escapeTableWikilinkPipes(blockquoted)).toBe('> | Col1 | Col2 |\n> |---|---|\n> | 1 | [[note.md\\|Alias]] |');

    const trailingSpaces = '  | Col1 | Col2 |   \n  |---|---|   \n  | 1 | [[note.md|Alias]] |   ';
    expect(escapeTableWikilinkPipes(trailingSpaces)).toBe(
      '  | Col1 | Col2 |   \n  |---|---|   \n  | 1 | [[note.md\\|Alias]] |   '
    );

    const listNested = '- Item\n\n  | Col1 | Col2 |\n  |---|---|\n  | 1 | [[note.md|Alias]] |';
    expect(escapeTableWikilinkPipes(listNested)).toBe(
      '- Item\n\n  | Col1 | Col2 |\n  |---|---|\n  | 1 | [[note.md\\|Alias]] |'
    );
  });

  it('ignores non-table heading/list interruptions and invalid delimiter rows', () => {
    const markdown = [
      '# [[heading.md|Heading]] | Pipe',
      '|---|---|',
      '| A | B |',
      '|---|---|',
      '| 1 | [[row.md|Row]] |',
      '- [[list.md|Interrupted]] | Item',
      '| Invalid | Delimiter |',
      '| -- -- | --- |',
      '| 1 | [[not-table.md|Not Table]] |',
      '| Long | Dash |',
      `| ${'-'.repeat(40)}x`,
      '| 1 | [[also-not-table.md|Also Not Table]] |',
    ].join('\n');

    expect(escapeTableWikilinkPipes(markdown)).toBe([
      '# [[heading.md|Heading]] | Pipe',
      '|---|---|',
      '| A | B |',
      '|---|---|',
      '| 1 | [[row.md\\|Row]] |',
      '- [[list.md|Interrupted]] | Item',
      '| Invalid | Delimiter |',
      '| -- -- | --- |',
      '| 1 | [[not-table.md|Not Table]] |',
      '| Long | Dash |',
      `| ${'-'.repeat(40)}x`,
      '| 1 | [[also-not-table.md|Also Not Table]] |',
    ].join('\n'));
  });

  it('leaves wikilinks outside tables, in inline code, in fenced code, and in math untouched', () => {
    const markdown = [
      '- [[note.md|List Alias]]',
      'Compare a | b with [[note.md|Prose Alias]].',
      '',
      '| Kind | Example |',
      '|---|---|',
      '| Code | `[[note.md|Inline Code]]` and [[real.md|Real]] |',
      '| Math | $|x| + y$ and [[real.md|After Math]] |',
      '```markdown',
      '| Col | Link |',
      '|---|---|',
      '| 1 | [[note.md|Code Block]] |',
      '```',
      '',
      '| After | Fence |',
      '|---|---|',
      '| 2 | [[after.md|After]] |',
    ].join('\n');

    expect(escapeTableWikilinkPipes(markdown)).toBe([
      '- [[note.md|List Alias]]',
      'Compare a | b with [[note.md|Prose Alias]].',
      '',
      '| Kind | Example |',
      '|---|---|',
      '| Code | `[[note.md|Inline Code]]` and [[real.md\\|Real]] |',
      '| Math | $|x| + y$ and [[real.md\\|After Math]] |',
      '```markdown',
      '| Col | Link |',
      '|---|---|',
      '| 1 | [[note.md|Code Block]] |',
      '```',
      '',
      '| After | Fence |',
      '|---|---|',
      '| 2 | [[after.md\\|After]] |',
    ].join('\n'));
  });
});
