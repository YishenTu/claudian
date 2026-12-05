import type { DiffLine, DiffStats } from '@/core/types/diff';
import { t } from '@/i18n/i18n';
import {
  computeBlockInlineDiffs,
  createInlineDiffBudget,
  type InlineDiffBudget,
  type InlineDiffSegment,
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

/** Rows an edit diff renders before "Show more", so a rewritten large file cannot build thousands at once. */
const EDIT_DIFF_DISPLAY_CAP = 500;

/**
 * Where a diff sits, so "Show more" outlives a rerender: `scope` is an element that persists across its
 * card's rerenders (the card body), `key` names the diff within it (its file). Card bodies rebuild on
 * every update and may receive a fresh copy of the same diff, so the choice follows the place.
 */
export interface DiffRevealPlace {
  readonly scope: HTMLElement;
  readonly key: string;
}

/** Revealed diff keys per scope; released with the card. */
const revealedByScope = new WeakMap<HTMLElement, Set<string>>();

interface DiffRow {
  line: DiffLine;
  inlineSegments: InlineDiffSegment[] | null;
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
  /** Keeps "Show more" revealed across rerenders; omitted, a reveal lasts for this render. */
  revealPlace?: DiffRevealPlace,
): void {
  containerEl.empty();

  // New file creation: all lines are inserts — cap display to avoid large DOM
  const allInserts = diffLines.length > 0 && diffLines.every(l => l.type === 'insert');
  if (allInserts && diffLines.length > NEW_FILE_DISPLAY_CAP) {
    const hunkEl = containerEl.createDiv({ cls: 'claudian-diff-hunk' });
    for (const line of diffLines.slice(0, NEW_FILE_DISPLAY_CAP)) {
      renderDiffLine(hunkEl, line);
    }
    const remaining = diffLines.length - NEW_FILE_DISPLAY_CAP;
    const separator = containerEl.createDiv({ cls: 'claudian-diff-separator' });
    separator.setText(t('chat.tools.moreLines', { count: remaining }));
    return;
  }

  const hunks = splitIntoHunks(diffLines, contextLines);

  if (hunks.length === 0) {
    // No changes
    const noChanges = containerEl.createDiv({ cls: 'claudian-diff-no-changes' });
    noChanges.setText(t('chat.tools.noChanges'));
    return;
  }

  const rows = buildDiffRows(hunks, inlineDiffBudget);
  let hunkEl = containerEl;
  /** Renders rows `from` to `to` and returns the first row's element. */
  const renderRows = (from: number, to: number): HTMLElement | null => {
    let firstEl: HTMLElement | null = null;
    for (let index = from; index < to; index++) {
      const row = rows[index];
      if (row.startsHunk) {
        if (index > 0) containerEl.createDiv({ cls: 'claudian-diff-separator', text: '...' });
        hunkEl = containerEl.createDiv({ cls: 'claudian-diff-hunk' });
      }
      const lineEl = renderDiffLine(hunkEl, row.line, row.inlineSegments);
      firstEl ??= lineEl;
    }
    return firstEl;
  };

  if (rows.length <= EDIT_DIFF_DISPLAY_CAP || (revealPlace && revealedByScope.get(revealPlace.scope)?.has(revealPlace.key))) {
    renderRows(0, rows.length);
    return;
  }
  renderRows(0, EDIT_DIFF_DISPLAY_CAP);
  const moreEl = containerEl.createDiv({ cls: 'claudian-diff-more' });
  const moreButton = moreEl.createEl('button', {
    cls: 'claudian-diff-more-btn',
    text: t('chat.tools.showMoreLines', { count: rows.length - EDIT_DIFF_DISPLAY_CAP }),
    attr: { type: 'button' },
  });
  moreButton.addEventListener('click', () => {
    if (revealPlace) {
      const revealed = revealedByScope.get(revealPlace.scope) ?? new Set<string>();
      revealed.add(revealPlace.key);
      revealedByScope.set(revealPlace.scope, revealed);
    }
    moreEl.remove();
    // The button disappears; keyboard focus moves to the first revealed row instead of the document.
    const firstRevealed = renderRows(EDIT_DIFF_DISPLAY_CAP, rows.length);
    firstRevealed?.setAttribute('tabindex', '-1');
    firstRevealed?.focus();
  });
}

/** Rows in display order; contiguous same-hunk delete/insert runs are paired for intra-line highlights. */
function buildDiffRows(hunks: readonly DiffHunk[], inlineDiffBudget: InlineDiffBudget): DiffRow[] {
  const rows: DiffRow[] = [];
  for (const hunk of hunks) {
    const firstRow = rows.length;
    let index = 0;
    while (index < hunk.lines.length) {
      if (hunk.lines[index].type !== 'delete') {
        rows.push({ line: hunk.lines[index++], inlineSegments: null, startsHunk: false });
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
      const { deleteSegments, insertSegments } = computeBlockInlineDiffs(
        deletedLines.map(entry => entry.text),
        insertedLines.map(entry => entry.text),
        inlineDiffBudget,
      );
      deletedLines.forEach((line, i) => rows.push({ line, inlineSegments: deleteSegments[i], startsHunk: false }));
      insertedLines.forEach((line, i) => rows.push({ line, inlineSegments: insertSegments[i], startsHunk: false }));
    }
    rows[firstRow].startsHunk = true;
  }
  return rows;
}
