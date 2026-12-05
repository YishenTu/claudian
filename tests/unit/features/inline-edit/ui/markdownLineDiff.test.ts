import {
  alignLines,
  buildMarkdownDiffDocuments,
  computeMarkdownDiff,
  countDiffLines,
  type LineRun,
} from '@/features/inline-edit/ui/markdownLineDiff';

/** Deterministic PRNG so a failing case reproduces from its seed. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Longest-common-subsequence length by the textbook quadratic table. */
function lcsLength(left: readonly string[], right: readonly string[]): number {
  let previous = new Array<number>(right.length + 1).fill(0);
  for (const leftLine of left) {
    const current = [0];
    for (let j = 1; j <= right.length; j++) {
      current[j] = leftLine === right[j - 1] ? previous[j - 1] + 1 : Math.max(current[j - 1], previous[j]);
    }
    previous = current;
  }
  return previous[right.length];
}

const ALLOWED_TRANSITIONS = new Set([
  'start>equal:true', 'start>delete:true', 'start>insert:true',
  'equal>delete:true', 'equal>insert:true', 'delete>equal:true', 'delete>insert:true', 'insert>equal:true',
]);

/** Replays runs against both sides; equal steps must pair identical lines. */
function replayRuns(runs: readonly LineRun[], oldLines: readonly string[], newLines: readonly string[]) {
  const rebuiltOld: string[] = [], rebuiltNew: string[] = [];
  let equal = 0, oldIndex = 0, newIndex = 0;
  for (const { type, count } of runs) {
    for (let step = 0; step < count; step++) {
      if (type === 'equal') {
        expect(oldLines[oldIndex]).toBe(newLines[newIndex]);
        equal++;
      }
      if (type !== 'insert') rebuiltOld.push(oldLines[oldIndex++]);
      if (type !== 'delete') rebuiltNew.push(newLines[newIndex++]);
    }
  }
  return { rebuiltOld, rebuiltNew, equal };
}

describe('markdown line diff', () => {
  it.each([
    {
      name: 'small middle replacement between equal boundaries',
      oldMarkdown: 'Intro\nold\nEnd\n',
      newMarkdown: 'Intro\nnew\nEnd\n',
      expectedDiffOps: [
        { type: 'equal', text: 'Intro\n' },
        { type: 'delete', text: 'old\n' },
        { type: 'insert', text: 'new\n' },
        { type: 'equal', text: 'End\n' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'repeated equal line tie retains the matching suffix',
      oldMarkdown: 'Item\nItem\n',
      newMarkdown: 'Item\n',
      expectedDiffOps: [{ type: 'delete', text: 'Item\n' }, { type: 'equal', text: 'Item\n' }],
      expectedDocuments: ['delete'],
    },
    {
      name: 'insertion between equal boundaries',
      oldMarkdown: 'head\nfoot',
      newMarkdown: 'head\nmiddle\nfoot',
      expectedDiffOps: [
        { type: 'equal', text: 'head\n' }, { type: 'insert', text: 'middle\n' }, { type: 'equal', text: 'foot' },
      ],
      expectedDocuments: ['insert'],
    },
    {
      name: 'deletion between equal boundaries',
      oldMarkdown: 'head\nmiddle\nfoot',
      newMarkdown: 'head\nfoot',
      expectedDiffOps: [
        { type: 'equal', text: 'head\n' }, { type: 'delete', text: 'middle\n' }, { type: 'equal', text: 'foot' },
      ],
      expectedDocuments: ['delete'],
    },
    {
      name: 'matching interior regions still use the line diff',
      oldMarkdown: 'A\nold\ncommon\nremove\nZ',
      newMarkdown: 'A\nnew\ncommon\nadd\nZ',
      expectedDiffOps: [
        { type: 'equal', text: 'A\n' }, { type: 'delete', text: 'old\n' }, { type: 'insert', text: 'new\n' },
        { type: 'equal', text: 'common\n' }, { type: 'delete', text: 'remove\n' }, { type: 'insert', text: 'add\n' },
        { type: 'equal', text: 'Z' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'an interior LCS tie keeps delete-before-insert ordering',
      oldMarkdown: 'head\nA\nB\ntail',
      newMarkdown: 'head\nB\nA\ntail',
      expectedDiffOps: [
        { type: 'equal', text: 'head\n' }, { type: 'delete', text: 'A\n' },
        { type: 'equal', text: 'B\n' }, { type: 'insert', text: 'A\n' },
        { type: 'equal', text: 'tail' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'CRLF line endings stay exact around a middle replacement',
      oldMarkdown: 'head\r\nold\r\nfoot\r\n',
      newMarkdown: 'head\r\nnew\r\nfoot\r\n',
      expectedDiffOps: [
        { type: 'equal', text: 'head\r\n' }, { type: 'delete', text: 'old\r\n' },
        { type: 'insert', text: 'new\r\n' }, { type: 'equal', text: 'foot\r\n' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'fenced code with block context',
      oldMarkdown: '```ts\nconst value = 1;\n```',
      newMarkdown: '```ts\nconst value = 2;\n```',
      expectedDiffOps: [
        { type: 'equal', text: '```ts\n' },
        { type: 'delete', text: 'const value = 1;\n' },
        { type: 'insert', text: 'const value = 2;\n' },
        { type: 'equal', text: '```' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'unchanged text',
      oldMarkdown: 'Hello world',
      newMarkdown: 'Hello world',
      expectedDiffOps: [{ type: 'equal', text: 'Hello world' }],
      expectedDocuments: ['equal'],
    },
    {
      name: 'insertion into empty text',
      oldMarkdown: '',
      newMarkdown: 'New text',
      expectedDiffOps: [{ type: 'insert', text: 'New text' }],
      expectedDocuments: ['insert'],
    },
    {
      name: 'complete deletion',
      oldMarkdown: 'Removed text',
      newMarkdown: '',
      expectedDiffOps: [{ type: 'delete', text: 'Removed text' }],
      expectedDocuments: ['delete'],
    },
    {
      name: 'empty documents',
      oldMarkdown: '',
      newMarkdown: '',
      expectedDiffOps: [],
      expectedDocuments: [],
    },
    {
      name: 'word insertion',
      oldMarkdown: 'Hello world',
      newMarkdown: 'Hello beautiful world',
      expectedDiffOps: [
        { type: 'delete', text: 'Hello world' },
        { type: 'insert', text: 'Hello beautiful world' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'word deletion',
      oldMarkdown: 'Hello beautiful world',
      newMarkdown: 'Hello world',
      expectedDiffOps: [
        { type: 'delete', text: 'Hello beautiful world' },
        { type: 'insert', text: 'Hello world' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'whitespace and multiline markdown',
      oldMarkdown: '# Heading\n\n  First paragraph.  \n\tSecond line.\n',
      newMarkdown: '# Heading\n\n  Updated paragraph!  \n\tSecond line.\n',
      expectedDiffOps: [
        { type: 'equal', text: '# Heading\n\n' },
        { type: 'delete', text: '  First paragraph.  \n' },
        { type: 'insert', text: '  Updated paragraph!  \n' },
        { type: 'equal', text: '\tSecond line.\n' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
    {
      name: 'literal HTML and punctuation in code',
      oldMarkdown: '```html\n<div title="old">Hello & goodbye.</div>\n```',
      newMarkdown: '```html\n<div title="new">Hello, world!</div>\n```',
      expectedDiffOps: [
        { type: 'equal', text: '```html\n' },
        { type: 'delete', text: '<div title="old">Hello & goodbye.</div>\n' },
        { type: 'insert', text: '<div title="new">Hello, world!</div>\n' },
        { type: 'equal', text: '```' },
      ],
      expectedDocuments: ['delete', 'insert'],
    },
  ] as const)('diffs $name into whole renderable Markdown documents', ({
    oldMarkdown, newMarkdown, expectedDiffOps, expectedDocuments,
  }) => {
    const diffOps = computeMarkdownDiff(oldMarkdown, newMarkdown);
    expect(diffOps).toEqual(expectedDiffOps);
    // Each side renders as a complete document so block context such as code fences survives.
    expect(buildMarkdownDiffDocuments(diffOps)).toEqual(expectedDocuments.map(type => ({
      type,
      markdown: type === 'delete' ? oldMarkdown : newMarkdown,
    })));
  });
});

describe('alignLines', () => {
  it('finds a longest common subsequence and orders each changed stretch as deletions, then insertions', () => {
    const random = createRandom(2339);
    for (let sample = 0; sample < 400; sample++) {
      const alphabet = 1 + Math.floor(random() * 6);
      const line = () => `line ${Math.floor(random() * alphabet)}`;
      const oldLines = Array.from({ length: Math.floor(random() * 40) }, line);
      const newLines = Array.from({ length: Math.floor(random() * 40) }, line);
      const runs = alignLines(oldLines, newLines);

      const replay = replayRuns(runs, oldLines, newLines);
      expect({ sample, ...replay }).toEqual({
        sample, rebuiltOld: oldLines, rebuiltNew: newLines, equal: lcsLength(oldLines, newLines),
      });
      // Runs are non-empty, never repeat a type, and an insertion never precedes a deletion.
      const transitions = runs.map((run, index) => `${runs[index - 1]?.type ?? 'start'}>${run.type}:${run.count > 0}`);
      expect(transitions.filter(transition => !ALLOWED_TRANSITIONS.has(transition))).toEqual([]);
    }
  });

  it('replaces the whole changed middle once matching it would take more than 2,000 edits', () => {
    const block = (size: number) => Array.from({ length: size }, (_, index) => `Shared line ${index}\n`);
    // Reversing distinct lines leaves a single matchable line and an edit distance of 2 * size - 2.
    // Within the cap one line still matches; which one is a tie-break among equally short alignments.
    const withinCap = block(1_000);
    const runs = alignLines(withinCap, withinCap.slice().reverse());
    expect(runs.filter(run => run.type === 'equal')).toEqual([{ type: 'equal', count: 1 }]);
    expect(runs.reduce((sum, run) => sum + (run.type === 'equal' ? 0 : run.count), 0)).toBe(1_998);

    const overCap = block(1_002);
    expect(alignLines(['head\n', ...overCap, 'tail\n'], ['head\n', ...overCap.slice().reverse(), 'tail\n'])).toEqual([
      { type: 'equal', count: 1 }, { type: 'delete', count: 1_002 }, { type: 'insert', count: 1_002 },
      { type: 'equal', count: 1 },
    ]);
  });

  it('keeps shared lines aligned through a rewrite whose other lines exceed the edit cap', () => {
    const paragraphs = (label: string) => Array.from({ length: 2_500 }, (_, index) => `${label} paragraph ${index}\n`).join('\n');
    // Only the blank separators survive the rewrite; the 5,000 rewritten paragraphs alone exceed the cap.
    const diffOps = computeMarkdownDiff(paragraphs('Old'), paragraphs('New'));

    expect([countDiffLines(diffOps, 'delete'), countDiffLines(diffOps, 'insert'), countDiffLines(diffOps, 'equal')])
      .toEqual([2_500, 2_500, 2_499]);
  });
});
