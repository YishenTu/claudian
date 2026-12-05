import type { DiffLine, DiffStats } from '@/core/types/diff';
import { t } from '@/i18n/i18n';
import {
  createInlineDiffBudget,
  createLazyBlockInlineDiffs,
  type InlineDiffBudget,
  type InlineDiffSegment,
  type LazyBlockInlineDiffs,
} from '@/utils/inlineLineDiff';

export interface DiffHunk {
  lines: DiffLine[];
  oldStart: number;
  newStart: number;
}

export function renderDiffStats(statsEl: HTMLElement, stats: DiffStats): void {
  if (stats.added > 0) {
    const addedEl = statsEl.createSpan({ cls: 'added' });
    addedEl.setText(`+${stats.added}`);
  }
  if (stats.removed > 0) {
    if (stats.added > 0) {
      statsEl.createSpan({ text: ' ' });
    }
    const removedEl = statsEl.createSpan({ cls: 'removed' });
    removedEl.setText(`-${stats.removed}`);
  }
}

export function splitIntoHunks(diffLines: DiffLine[], contextLines = 3): DiffHunk[] {
  if (diffLines.length === 0) return [];

  // Find indices of all changed lines
  const changedIndices: number[] = [];
  for (let i = 0; i < diffLines.length; i++) {
    if (diffLines[i].type !== 'equal') {
      changedIndices.push(i);
    }
  }

  // If no changes, return empty
  if (changedIndices.length === 0) return [];

  // Group changed lines into ranges with context
  const ranges: Array<{ start: number; end: number }> = [];

  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(diffLines.length - 1, idx + contextLines);

    // Merge with previous range if overlapping or adjacent
    if (ranges.length > 0 && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  // Convert ranges to hunks
  const hunks: DiffHunk[] = [];

  let oldStart = 1;
  let newStart = 1;
  let cursor = 0;
  for (const range of ranges) {
    const lines = diffLines.slice(range.start, range.end + 1);
    while (cursor < range.start) {
      const type = diffLines[cursor++].type;
      if (type === 'equal' || type === 'delete') oldStart++;
      if (type === 'equal' || type === 'insert') newStart++;
    }

    hunks.push({ lines, oldStart, newStart });
  }

  return hunks;
}

/** Max lines to render for all-inserts diffs (new file creation). */
const NEW_FILE_DISPLAY_CAP = 20;

/**
 * Rows an edit diff renders on its first page and on each "Show more", so a rewritten large file cannot
 * build thousands at once (about 10 ms per page in jsdom).
 */
const EDIT_DIFF_PAGE_ROWS = 500;

/** First-page rows shared by every diff in one card, so a many-file patch cannot build thousands at once. */
const CARD_FIRST_PAGE_ROWS = 1000;

/** What remains of a card's first-page rows; its diffs draw from it in render order. */
export interface DiffRowAllowance {
  remainingRows: number;
}

export function createDiffRowAllowance(): DiffRowAllowance {
  return { remainingRows: CARD_FIRST_PAGE_ROWS };
}

/**
 * Where a diff sits, so "Show more" outlives a rerender: `scope` is an element that persists across its
 * card's rerenders (the card body), `key` names the diff within it (its file). Card bodies rebuild on
 * every update and may receive a fresh copy of the same diff, so the choice follows the place.
 */
export interface DiffRevealPlace {
  readonly scope: HTMLElement;
  readonly key: string;
}

/** Rows the reader has revealed per diff key, per scope; released with the card. */
const revealedRowsByScope = new WeakMap<HTMLElement, Map<string, number>>();

interface DiffRow {
  line: DiffLine;
  /**
   * The row's delete/insert block, which diffs each line pair when one of its rows is first shown. A shown row
   * drops it, so the block's matching data lives only while some row still needs it.
   */
  block: LazyBlockInlineDiffs | null;
  indexInBlock: number;
  startsHunk: boolean;
}

function renderDiffLine(
  hunkEl: HTMLElement,
  line: DiffLine,
  inlineSegments: readonly InlineDiffSegment[] | null = null,
): HTMLElement {
  const lineEl = hunkEl.createDiv({ cls: `claudian-diff-line claudian-diff-${line.type}` });

  // Line prefix
  const prefix = line.type === 'insert' ? '+' : line.type === 'delete' ? '-' : ' ';
  const prefixEl = lineEl.createSpan({ cls: 'claudian-diff-prefix' });
  prefixEl.setText(prefix);

  // Line content
  const contentEl = lineEl.createSpan({ cls: 'claudian-diff-text' });
  if (!inlineSegments) {
    contentEl.setText(line.text || ' '); // Show space for empty lines
    return lineEl;
  }

  const highlightCls = line.type === 'delete'
    ? 'claudian-diff-inline-delete'
    : 'claudian-diff-inline-insert';
  for (const segment of inlineSegments) {
    if (segment.changed) {
      const highlightEl = contentEl.createSpan({ cls: highlightCls });
      highlightEl.setText(segment.text);
    } else {
      contentEl.appendText(segment.text);
    }
  }
  return lineEl;
}

export function renderDiffContent(
  containerEl: HTMLElement,
  diffLines: DiffLine[],
  contextLines = 3,
  /** Shared across every diff in one tool card; defaults to a fresh budget. */
  inlineDiffBudget: InlineDiffBudget = createInlineDiffBudget(),
  /** Keeps revealed rows across rerenders; omitted, a reveal lasts for this render. */
  revealPlace?: DiffRevealPlace,
  /** Shared by every diff in one multi-diff card to cap its first-page rows; omitted, only the per-diff page applies. */
  rowAllowance?: DiffRowAllowance,
): void {
  containerEl.empty();

  // New file creation: all lines are inserts. Only a preview is rendered, which pages like any other rows.
  const allInserts = diffLines.length > 0 && diffLines.every(l => l.type === 'insert');
  const previewed = allInserts && diffLines.length > NEW_FILE_DISPLAY_CAP;
  const hunks = previewed
    ? [{ lines: diffLines.slice(0, NEW_FILE_DISPLAY_CAP), oldStart: 1, newStart: 1 }]
    : splitIntoHunks(diffLines, contextLines);

  if (hunks.length === 0) {
    // No changes
    const noChanges = containerEl.createDiv({ cls: 'claudian-diff-no-changes' });
    noChanges.setText(t('chat.tools.noChanges'));
    return;
  }

  const rows = buildDiffRows(hunks, inlineDiffBudget);
  // The card's allowance sizes only the first page, so revealing one file never shrinks another.
  const firstPageRows = Math.min(rows.length, EDIT_DIFF_PAGE_ROWS, rowAllowance?.remainingRows ?? Infinity);
  if (rowAllowance) rowAllowance.remainingRows -= firstPageRows;
  const revealedRows = revealPlace ? revealedRowsByScope.get(revealPlace.scope)?.get(revealPlace.key) ?? 0 : 0;
  let shownRows = Math.min(rows.length, Math.max(firstPageRows, revealedRows));

  let hunkEl = containerEl;
  /** Set once rows remain hidden; later pages render above it so it never moves while focused. */
  let moreEl: HTMLElement | null = null;
  const addBlock = (cls: string): HTMLElement => {
    const blockEl = containerEl.createDiv({ cls });
    if (moreEl) containerEl.insertBefore(blockEl, moreEl);
    return blockEl;
  };
  /** Renders rows `from` to `to` and returns the first row's element. */
  const renderRows = (from: number, to: number): HTMLElement | null => {
    let firstEl: HTMLElement | null = null;
    for (let index = from; index < to; index++) {
      const row = rows[index];
      if (row.startsHunk) {
        if (index > 0) addBlock('claudian-diff-separator').setText('...');
        hunkEl = addBlock('claudian-diff-hunk');
      }
      const lineEl = renderDiffLine(hunkEl, row.line, inlineSegmentsOf(row));
      row.block = null;
      firstEl ??= lineEl;
    }
    return firstEl;
  };

  renderRows(0, shownRows);
  // The count of lines a preview leaves out stays last, below the preview and its control.
  const remainderEl = previewed
    ? containerEl.createDiv({ cls: 'claudian-diff-separator', text: t('chat.tools.moreLines', { count: diffLines.length - NEW_FILE_DISPLAY_CAP }) })
    : null;
  if (shownRows === rows.length) return;

  const moreControlEl = containerEl.createDiv({ cls: 'claudian-diff-more' });
  if (remainderEl) containerEl.insertBefore(moreControlEl, remainderEl);
  moreEl = moreControlEl;
  const moreButton = moreControlEl.createEl('button', { cls: 'claudian-diff-more-btn', attr: { type: 'button' } });
  const labelNextPage = () => {
    const count = Math.min(EDIT_DIFF_PAGE_ROWS, rows.length - shownRows);
    moreButton.setText(t(shownRows === 0 ? 'chat.tools.showLines' : 'chat.tools.showMoreLines', { count }));
  };
  labelNextPage();
  moreButton.addEventListener('click', () => {
    const from = shownRows;
    shownRows = Math.min(rows.length, shownRows + EDIT_DIFF_PAGE_ROWS);
    if (revealPlace) {
      const revealed = revealedRowsByScope.get(revealPlace.scope) ?? new Map<string, number>();
      revealed.set(revealPlace.key, shownRows);
      revealedRowsByScope.set(revealPlace.scope, revealed);
    }
    const firstRevealed = renderRows(from, shownRows);
    if (shownRows < rows.length) {
      // The button stayed in place, so it keeps keyboard focus for the next page.
      labelNextPage();
      return;
    }
    moreControlEl.remove();
    // The button disappears; keyboard focus moves to the first revealed row instead of the document.
    firstRevealed?.setAttribute('tabindex', '-1');
    firstRevealed?.focus();
  });
}

function inlineSegmentsOf(row: DiffRow): InlineDiffSegment[] | null {
  if (!row.block) return null;
  return row.line.type === 'delete'
    ? row.block.deleteSegments(row.indexInBlock)
    : row.block.insertSegments(row.indexInBlock);
}

/**
 * Rows in display order; contiguous same-hunk delete/insert runs are paired for intra-line highlights,
 * which spend the card's budget only once a row is shown.
 */
function buildDiffRows(hunks: readonly DiffHunk[], inlineDiffBudget: InlineDiffBudget): DiffRow[] {
  const rows: DiffRow[] = [];
  for (const hunk of hunks) {
    const firstRow = rows.length;
    let index = 0;
    while (index < hunk.lines.length) {
      if (hunk.lines[index].type !== 'delete') {
        rows.push({ line: hunk.lines[index++], block: null, indexInBlock: 0, startsHunk: false });
        continue;
      }

      const deleteStart = index;
      do {
        index++;
      } while (index < hunk.lines.length && hunk.lines[index].type === 'delete' && !hunk.lines[index].hunkBreak);
      const insertStart = index;
      while (index < hunk.lines.length && hunk.lines[index].type === 'insert' && !hunk.lines[index].hunkBreak) {
        index++;
      }

      const deletedLines = hunk.lines.slice(deleteStart, insertStart);
      const insertedLines = hunk.lines.slice(insertStart, index);
      const block = createLazyBlockInlineDiffs(
        deletedLines.map(entry => entry.text),
        insertedLines.map(entry => entry.text),
        inlineDiffBudget,
      );
      deletedLines.forEach((line, i) => rows.push({ line, block, indexInBlock: i, startsHunk: false }));
      insertedLines.forEach((line, i) => rows.push({ line, block, indexInBlock: i, startsHunk: false }));
    }
    rows[firstRow].startsHunk = true;
  }
  return rows;
}
