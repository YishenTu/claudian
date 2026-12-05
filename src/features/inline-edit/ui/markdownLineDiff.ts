export interface DiffOp { type: 'equal' | 'insert' | 'delete'; text: string; }

function splitLinesPreservingEndings(text: string): string[] {
  if (!text) return [];
  return text.match(/[^\n]*(?:\n|$)/g)?.filter(line => line.length > 0) ?? [];
}

/** A run of consecutive lines with one diff type; `equal` runs consume lines from both sides. */
export interface LineRun { type: DiffOp['type']; count: number; }

/** Line diff that keeps line endings, so each side stays renderable Markdown. */
export function computeMarkdownDiff(oldText: string, newText: string): DiffOp[] {
  const oldLines = splitLinesPreservingEndings(oldText);
  const newLines = splitLinesPreservingEndings(newText);
  const operations: DiffOp[] = [];
  let oldIndex = 0, newIndex = 0;
  for (const { type, count } of alignLines(oldLines, newLines)) {
    const source = type === 'insert' ? newLines : oldLines;
    const from = type === 'insert' ? newIndex : oldIndex;
    operations.push({ type, text: source.slice(from, from + count).join('') });
    if (type !== 'insert') oldIndex += count;
    if (type !== 'delete') newIndex += count;
  }
  return operations;
}

/**
 * Myers edit steps allowed in a changed middle, counting only lines present on both sides. Past
 * it the middle renders as one deletion followed by one insertion, which bounds the work at
 * O((M+N)·cap) and the trace memory at about cap² integers.
 */
const MAX_LINE_EDIT_DISTANCE = 2_000;

/** Minimal line alignment of two line lists, as runs in document order. */
export function alignLines(allOldLines: readonly string[], allNewLines: readonly string[]): LineRun[] {
  // The unchanged note can dwarf a small edit. Only the changed middle needs
  // the diff; keep the lines around it as equal runs.
  let oldEnd = allOldLines.length, newEnd = allNewLines.length;
  while (oldEnd > 0 && newEnd > 0 && allOldLines[oldEnd - 1] === allNewLines[newEnd - 1]) {
    oldEnd--; newEnd--;
  }
  let prefixLength = 0;
  while (prefixLength < oldEnd && prefixLength < newEnd
    && allOldLines[prefixLength] === allNewLines[prefixLength]) prefixLength++;

  const runs: LineRun[] = [];
  const push = (type: DiffOp['type'], count: number) => {
    if (count === 0) return;
    const last = runs[runs.length - 1];
    if (last?.type === type) last.count += count;
    else runs.push({ type, count });
  };
  push('equal', prefixLength);
  // Each stretch between matched lines reads as its deletions, then its insertions.
  let oldIndex = prefixLength, newIndex = prefixLength;
  for (const [oldMatch, newMatch] of matchLines(allOldLines, allNewLines, prefixLength, oldEnd, newEnd)) {
    push('delete', oldMatch - oldIndex);
    push('insert', newMatch - newIndex);
    push('equal', 1);
    oldIndex = oldMatch + 1;
    newIndex = newMatch + 1;
  }
  push('delete', oldEnd - oldIndex);
  push('insert', newEnd - newIndex);
  push('equal', allOldLines.length - oldEnd);
  return runs;
}

/**
 * Index pairs of a longest common subsequence of the two middles, in order; none when the edit
 * distance exceeds the cap. A line missing from the other side can never match, so only lines
 * present on both sides enter Myers' O((M+N)·D) search, as interned integers.
 */
function matchLines(
  oldLines: readonly string[], newLines: readonly string[], start: number, oldEnd: number, newEnd: number,
): Array<[number, number]> {
  const ids = new Map<string, number>();
  for (let index = start; index < oldEnd; index++) {
    if (!ids.has(oldLines[index])) ids.set(oldLines[index], ids.size);
  }
  const inNew = new Uint8Array(ids.size);
  const newIds: number[] = [], newIndexes: number[] = [];
  for (let index = start; index < newEnd; index++) {
    const id = ids.get(newLines[index]);
    if (id === undefined) continue;
    inNew[id] = 1;
    newIds.push(id);
    newIndexes.push(index);
  }
  const oldIds: number[] = [], oldIndexes: number[] = [];
  for (let index = start; index < oldEnd; index++) {
    const id = ids.get(oldLines[index])!;
    if (!inNew[id]) continue;
    oldIds.push(id);
    oldIndexes.push(index);
  }
  return myersMatches(oldIds, newIds, MAX_LINE_EDIT_DISTANCE)
    ?.map(([a, b]): [number, number] => [oldIndexes[a], newIndexes[b]]) ?? [];
}

/** Myers' greedy forward search (1986), saving each edit step's frontier for the traceback; `null` past `maxEdits`. */
function myersMatches(a: readonly number[], b: readonly number[], maxEdits: number): Array<[number, number]> | null {
  const n = a.length, m = b.length;
  const limit = Math.min(n + m, maxEdits);
  const offset = limit + 1;
  // frontier[offset + k] is the furthest x reached on diagonal k = x - y.
  const frontier = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let edits = 0; edits <= limit; edits++) {
    for (let k = -edits; k <= edits; k += 2) {
      let x = k === -edits || (k !== edits && frontier[offset + k - 1] < frontier[offset + k + 1])
        ? frontier[offset + k + 1]
        : frontier[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      frontier[offset + k] = x;
      if (x >= n && y >= m) return traceMatches(trace, n, m);
    }
    trace.push(frontier.slice(offset - edits, offset + edits + 1));
  }
  return null;
}

function traceMatches(trace: readonly Int32Array[], n: number, m: number): Array<[number, number]> {
  const matches: Array<[number, number]> = [];
  let x = n, y = m;
  for (let edits = trace.length; edits > 0; edits--) {
    // The frontier after `edits - 1` steps, indexed from diagonal -(edits - 1).
    const previous = trace[edits - 1];
    const k = x - y;
    const down = k === -edits || (k !== edits && previous[k - 1 + edits - 1] < previous[k + 1 + edits - 1]);
    const previousK = down ? k + 1 : k - 1;
    const previousX = previous[previousK + edits - 1];
    const previousY = previousX - previousK;
    const snakeX = down ? previousX : previousX + 1;
    while (x > snakeX) matches.push([--x, --y]);
    x = previousX; y = previousY;
  }
  while (x > 0) matches.push([--x, --y]);
  return matches.reverse();
}

export function buildMarkdownDiffDocuments(diffOps: DiffOp[]): Array<{ type: DiffOp['type']; markdown: string }> {
  const oldMarkdown = diffOps
    .filter(op => op.type !== 'insert')
    .map(op => op.text)
    .join('');
  const newMarkdown = diffOps
    .filter(op => op.type !== 'delete')
    .map(op => op.text)
    .join('');
  const hasDeletion = diffOps.some(op => op.type === 'delete');
  const hasInsertion = diffOps.some(op => op.type === 'insert');

  const documents: Array<{ type: DiffOp['type']; markdown: string }> = [];

  if (hasDeletion && oldMarkdown) {
    documents.push({ type: 'delete', markdown: oldMarkdown });
  }

  if (hasInsertion && newMarkdown) {
    documents.push({ type: 'insert', markdown: newMarkdown });
  }

  if (documents.length === 0 && newMarkdown) {
    documents.push({ type: 'equal', markdown: newMarkdown });
  }

  return documents;
}

export function diffOpsEqual(left: DiffOp[], right: DiffOp[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((op, index) => {
    const other = right[index];
    return op.type === other.type && op.text === other.text;
  });
}

export function countDiffLines(diffOps: DiffOp[], type: DiffOp['type']): number {
  return diffOps
    .filter(op => op.type === type)
    .reduce((count, op) => count + splitLinesPreservingEndings(op.text).length, 0);
}
