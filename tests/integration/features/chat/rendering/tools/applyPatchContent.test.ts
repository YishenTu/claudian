/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { fireEvent, within } from '@testing-library/dom';
import { setIcon } from 'obsidian';

import type { ToolCallInfo } from '@/core/types';
import { renderApplyPatchExpanded } from '@/features/chat/rendering/tools/applyPatchContent';
import {
  renderStoredToolCall,
  renderToolCall,
  updateToolCallResult,
} from '@/features/chat/rendering/tools/ToolCallRenderer';
import { createInlineDiffBudget } from '@/utils/inlineLineDiff';

// Helper to create a basic tool call
function createToolCall(overrides: Partial<ToolCallInfo> = {}): ToolCallInfo {
  return {
    id: 'tool-123',
    name: 'Read',
    input: { file_path: '/test/file.md' },
    status: 'running',
    ...overrides,
  };
}

describe('applyPatchContent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('apply_patch expanded rendering', () => {
    it('renders parsed patch diffs from tool input', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        name: 'apply_patch',
        status: 'completed',
        input: {
          patch: [
            '*** Begin Patch',
            '*** Update File: src/main.ts',
            '@@',
            "-import { Plugin } from 'obsidian';",
            "+import { Plugin, Notice } from 'obsidian';",
            '*** End Patch',
          ].join('\n'),
        },
        result: 'Applied patch',
      });

      const toolEl = renderStoredToolCall(parentEl, toolCall);
      const header = within(toolEl).getByRole('button', { name: /click to (?:expand|collapse)/ });
      const content = toolEl.querySelector('.claudian-tool-content');
      expect(toolEl.hasClass('expanded')).toBe(false);
      expect(content?.hasClass('claudian-hidden')).toBe(true);
      expect(header?.getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(header);
      const headers = Array.from(toolEl.querySelectorAll('.claudian-tool-patch-header')).map(el => el.textContent);
      const statusEl = toolEl.querySelector('.claudian-tool-status');
      const diffTexts = Array.from(toolEl.querySelectorAll('.claudian-diff-text')).map(el => el.textContent);

      expect(headers).toHaveLength(0);
      expect(statusEl?.hasClass('claudian-write-edit-stats')).toBe(true);
      expect(statusEl?.querySelector('.added')?.textContent).toBe('+1');
      expect(statusEl?.querySelector('.removed')?.textContent).toBe('-1');
      expect(statusEl?.getAttribute('aria-label')).toBe('Changes: +1 -1');
      expect(setIcon).not.toHaveBeenCalledWith(expect.anything(), 'check');
      expect(diffTexts).toContain("import { Plugin } from 'obsidian';");
      expect(diffTexts).toContain("import { Plugin, Notice } from 'obsidian';");
    });

    it('renders stored apply_patch expanded when requested', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        name: 'apply_patch',
        status: 'completed',
        input: {
          patch: [
            '*** Begin Patch',
            '*** Update File: src/main.ts',
            '@@',
            '-old',
            '+new',
            '*** End Patch',
          ].join('\n'),
        },
        result: 'Applied patch',
      });

      const toolEl = renderStoredToolCall(parentEl, toolCall, { initiallyExpanded: true });
      const header = within(toolEl).getByRole('button', { name: /click to (?:expand|collapse)/ });
      const content = toolEl.querySelector('.claudian-tool-content');

      expect(toolEl.hasClass('expanded')).toBe(true);
      expect(content?.hasClass('claudian-hidden')).toBe(false);
      expect(header?.getAttribute('aria-expanded')).toBe('true');
    });

    it('renders fileChange patchUpdated diffs from changes input', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        name: 'apply_patch',
        status: 'completed',
        input: {
          changes: [
            {
              path: 'src/main.ts',
              kind: 'update',
              diff: '@@ -1 +1 @@\n-old value\n+new value',
            },
          ],
        },
        result: 'Applied patch',
      });

      const toolEl = renderStoredToolCall(parentEl, toolCall);
      fireEvent.click(within(toolEl).getByRole('button', { name: /click to expand/ }));
      const headers = Array.from(toolEl.querySelectorAll('.claudian-tool-patch-header')).map(el => el.textContent);
      const statusEl = toolEl.querySelector('.claudian-tool-status');
      const diffTexts = Array.from(toolEl.querySelectorAll('.claudian-diff-text')).map(el => el.textContent);

      expect(headers).toHaveLength(0);
      expect(statusEl?.hasClass('claudian-write-edit-stats')).toBe(true);
      expect(statusEl?.querySelector('.added')?.textContent).toBe('+1');
      expect(statusEl?.querySelector('.removed')?.textContent).toBe('-1');
      expect(setIcon).not.toHaveBeenCalledWith(expect.anything(), 'check');
      expect(diffTexts).toContain('old value');
      expect(diffTexts).toContain('new value');
    });

    it('aggregates apply_patch header stats across changed files', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        name: 'apply_patch',
        status: 'completed',
        input: {
          changes: [
            {
              path: 'src/main.ts',
              kind: 'update',
              diff: '@@ -1 +1 @@\n-old value\n+new value',
            },
            {
              path: 'src/extra.ts',
              kind: 'update',
              diff: '@@ -1 +1,2 @@\n-old extra\n+new extra\n+another extra',
            },
          ],
        },
        result: 'Applied patch',
      });

      const toolEl = renderStoredToolCall(parentEl, toolCall);
      const statusEl = toolEl.querySelector('.claudian-tool-status');

      expect(statusEl?.querySelector('.added')?.textContent).toBe('+3');
      expect(statusEl?.querySelector('.removed')?.textContent).toBe('-2');
      expect(statusEl?.getAttribute('aria-label')).toBe('Changes: +3 -2');
    });

    it('keeps the error status icon for failed apply_patch calls', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        name: 'apply_patch',
        status: 'error',
        input: {
          changes: [
            {
              path: 'src/main.ts',
              kind: 'update',
              diff: '@@ -1 +1 @@\n-old value\n+new value',
            },
          ],
        },
        result: 'Error: patch failed',
      });

      const toolEl = renderStoredToolCall(parentEl, toolCall);
      const statusEl = toolEl.querySelector('.claudian-tool-status');

      expect(statusEl?.hasClass('status-error')).toBe(true);
      expect(statusEl?.hasClass('claudian-write-edit-stats')).toBe(false);
      expect(setIcon).toHaveBeenCalledWith(expect.anything(), 'x');
    });

    it('updates the header stats when apply_patch diffs arrive during streaming', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        id: 'patch-1',
        name: 'apply_patch',
        status: 'running',
        input: {},
      });

      const toolEl = renderToolCall(parentEl, toolCall);
      vi.clearAllMocks();

      toolCall.status = 'completed';
      toolCall.result = 'Applied patch';
      toolCall.input = {
        changes: [
          {
            path: 'src/main.ts',
            kind: 'update',
            diff: '@@ -1 +1 @@\n-old value\n+new value',
          },
        ],
      };

      updateToolCallResult(toolEl, toolCall);
      fireEvent.click(within(toolEl).getByRole('button', { name: /click to expand/ }));

      const statusEl = toolEl.querySelector('.claudian-tool-status');
      const diffTexts = Array.from(toolEl.querySelectorAll('.claudian-diff-text')).map(el => el.textContent);

      expect(statusEl?.hasClass('claudian-write-edit-stats')).toBe(true);
      expect(statusEl?.querySelector('.added')?.textContent).toBe('+1');
      expect(statusEl?.querySelector('.removed')?.textContent).toBe('-1');
      expect(setIcon).not.toHaveBeenCalledWith(expect.anything(), 'check');
      expect(diffTexts).toContain('old value');
      expect(diffTexts).toContain('new value');
    });

    it('keeps a file diff\'s revealed rows across its card\'s rerenders and input snapshots', () => {
      // 603 rows of removals with trailing context, then a separate hunk of 403 rows: 1,006 rows in all.
      const file = (path: string, label: string) => [
        `*** Update File: ${path}`,
        '@@',
        ...Array.from({ length: 600 }, (_, i) => `-${label} line ${i}`),
        ...Array.from({ length: 8 }, (_, i) => ` keep ${i}`),
        ...Array.from({ length: 400 }, (_, i) => `+${label} added ${i}`),
      ];
      const patch = (label: string) => ['*** Begin Patch', ...file('notes/long.md', label), ...file('notes/other.md', label), '*** End Patch'].join('\n');
      const parentEl = document.createElement('div');
      document.body.appendChild(parentEl);
      onTestFinished(() => parentEl.remove());
      const toolCall = createToolCall({ name: 'apply_patch', status: 'running', input: { patch: patch('first') } });
      const toolEl = renderToolCall(parentEl, toolCall, { initiallyExpanded: true });
      const rowCounts = (el: HTMLElement = toolEl) => ['notes/long.md', 'notes/other.md']
        .map(path => within(el).getByRole('group', { name: path }).querySelectorAll('.claudian-diff-line').length);
      const showMore = (path: string) => within(within(toolEl).getByRole('group', { name: path })).queryByRole('button', { name: /more lines/ });

      toolCall.result = 'Applying';
      updateToolCallResult(toolEl, toolCall);
      expect(rowCounts()).toEqual([500, 500]);
      showMore('notes/long.md')!.focus();
      fireEvent.click(showMore('notes/long.md')!);
      expect(rowCounts()).toEqual([1000, 500]);
      // The page that starts the second hunk renders above the control, which stays last and keeps focus.
      const longGroup = within(toolEl).getByRole('group', { name: 'notes/long.md' });
      const lastRow = Array.from(longGroup.querySelectorAll('.claudian-diff-text')).at(-1)!;
      expect(lastRow.textContent).toBe('first added 393');
      expect(lastRow.compareDocumentPosition(showMore('notes/long.md')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(document.activeElement).toBe(showMore('notes/long.md'));

      toolCall.result += ' patch';
      updateToolCallResult(toolEl, toolCall);
      // Completion re-sends the same patch as a new input object, as Codex file changes do.
      toolCall.input = { ...toolCall.input };
      toolCall.status = 'completed';
      updateToolCallResult(toolEl, toolCall);

      // Each file keeps its own revealed rows, and the revealed file does not shrink the next file's first page.
      expect(rowCounts()).toEqual([1000, 500]);
      expect(showMore('notes/long.md')?.textContent).toBe('Show 6 more lines');
      expect(showMore('notes/other.md')?.textContent).toBe('Show 500 more lines');

      // The reader revealed this card's file; a refined patch for it keeps those rows.
      toolCall.input = { patch: patch('second') };
      updateToolCallResult(toolEl, toolCall);
      expect(rowCounts()).toEqual([1000, 500]);
      expect(toolEl.querySelector('.claudian-diff-text')?.textContent).toBe('second line 0');

      // Another card, even one whose provider reused the tool id, starts on its first page.
      const otherCall = createToolCall({ name: 'apply_patch', status: 'completed', input: { patch: patch('second') } });
      const otherEl = renderToolCall(parentEl, otherCall, { initiallyExpanded: true });
      updateToolCallResult(otherEl, otherCall);
      expect(otherCall.id).toBe(toolCall.id);
      expect(rowCounts(otherEl)).toEqual([500, 500]);
    });

    it('falls back to file changes when patch text is unavailable', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        name: 'apply_patch',
        status: 'completed',
        input: {
          changes: [{ path: 'src/main.ts', kind: 'update' }],
        },
        result: 'Applied patch',
      });

      const toolEl = renderStoredToolCall(parentEl, toolCall);
      fireEvent.click(within(toolEl).getByRole('button', { name: /click to expand/ }));
      const lines = Array.from(toolEl.querySelectorAll('.claudian-tool-line')).map(el => el.textContent);

      expect(lines).toContain('src/main.ts');
      expect(lines).not.toContain('update: src/main.ts');
    });

    it('shares one inline-diff work budget across all file sections in an apply_patch card', () => {
      const container = document.createElement('div');
      renderApplyPatchExpanded(
        container,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: notes/first.md',
            '@@',
            '-甲今天天气很好，我们去公园散步乙',
            '+丙今天天气很好，我们去公园散步丁',
            '*** Update File: notes/second.md',
            '@@',
            '-甲今天天气很好，我们去公园散步乙',
            '+丙今天天气很好，我们去公园散步丁',
            '*** End Patch',
          ].join('\n'),
        },
        undefined,
        createInlineDiffBudget(300),
      );

      const first = within(container).getByRole('group', { name: 'notes/first.md' });
      const second = within(container).getByRole('group', { name: 'notes/second.md' });

      expect(Array.from(first.querySelectorAll('.claudian-diff-inline-delete'), el => el.textContent)).toEqual(['甲', '乙']);
      expect(Array.from(first.querySelectorAll('.claudian-diff-inline-insert'), el => el.textContent)).toEqual(['丙', '丁']);

      // Exhausting the shared budget in file 1 leaves file 2's text intact with whole-line rendering
      expect(second.querySelectorAll('.claudian-diff-inline-delete')).toHaveLength(0);
      expect(second.querySelectorAll('.claudian-diff-inline-insert')).toHaveLength(0);
      expect(Array.from(second.querySelectorAll('.claudian-diff-text'), el => el.textContent)).toEqual([
        '甲今天天气很好，我们去公园散步乙',
        '丙今天天气很好，我们去公园散步丁',
      ]);
    });

    // A line changed at both ends: each pair spends about 2,000 units of the card's 2,000,000-unit inline budget.
    const wideLine = (side: string, i: number) => `${side}${i} ${Array.from({ length: 20 }, (_, k) => `word${(i + k) % 50}`).join(' ')} ${side}`;
    it.each([
      ['context-separated edits', Array.from({ length: 3000 }, (_, i) => [` keep ${i}`, `-${wideLine('A', i)}`, `+${wideLine('B', i)}`]).flat(), 166],
      ['one rewritten block', [
        ...Array.from({ length: 1200 }, (_, i) => `-${wideLine('A', i)}`),
        ...Array.from({ length: 1200 }, (_, i) => `+${wideLine('B', i)}`),
      ], 499],
    ])('spends the inline budget only on shown rows, so a later file keeps its highlights after %s', (_, firstFile, lastShownEdit) => {
      const container = document.createElement('div');
      renderApplyPatchExpanded(container, {
        patch: ['*** Begin Patch', '*** Update File: notes/long.md', '@@', ...firstFile, '*** Update File: notes/later.md', '@@', '-tail old value', '+tail new value', '*** End Patch'].join('\n'),
      }, undefined);

      const long = within(container).getByRole('group', { name: 'notes/long.md' });
      const later = within(container).getByRole('group', { name: 'notes/later.md' });
      // The last shown row is a removal whose paired insertion is past the first page; it is still highlighted.
      const lastShown = Array.from(long.querySelectorAll('.claudian-diff-line')).at(-1)!;
      expect(lastShown.querySelector('.claudian-diff-text')?.textContent).toBe(wideLine('A', lastShownEdit));
      expect(Array.from(lastShown.querySelectorAll('.claudian-diff-inline-delete'), el => el.textContent)).toEqual([`A${lastShownEdit}`, 'A']);
      expect(Array.from(later.querySelectorAll('.claudian-diff-inline-delete'), el => el.textContent)).toEqual(['old']);
      expect(Array.from(later.querySelectorAll('.claudian-diff-inline-insert'), el => el.textContent)).toEqual(['new']);
    });

    it('renders at most 1,000 rows across a card\'s files before the reader asks for more', async () => {
      const file = (path: string, rows: number) => [
        `*** Update File: ${path}`,
        '@@',
        ...Array.from({ length: rows / 2 }, (_, i) => `-${path} old ${i}`),
        ...Array.from({ length: rows / 2 }, (_, i) => `+${path} new ${i}`),
      ];
      const paths = ['notes/a.md', 'notes/b.md', 'notes/c.md', 'notes/d.md'];
      const container = document.createElement('div');
      document.body.appendChild(container);
      onTestFinished(() => container.remove());
      renderApplyPatchExpanded(container, {
        patch: ['*** Begin Patch', ...file(paths[0], 600), ...file(paths[1], 400), ...file(paths[2], 300), ...file(paths[3], 10), '*** End Patch'].join('\n'),
      }, undefined);

      const group = (path: string) => within(container).getByRole('group', { name: path });
      expect(paths.map(path => group(path).querySelectorAll('.claudian-diff-line').length)).toEqual([500, 400, 100, 0]);
      expect(paths.map(path => within(group(path)).queryByRole('button')?.textContent ?? null))
        .toEqual(['Show 100 more lines', null, 'Show 200 more lines', 'Show 10 lines']);

      const showLast = within(group(paths[3])).getByRole('button', { name: 'Show 10 lines' });
      expect(await axe(group(paths[3]))).toHaveNoViolations();
      showLast.focus();
      fireEvent.click(showLast);

      expect(Array.from(group(paths[3]).querySelectorAll('.claudian-diff-text'), el => el.textContent))
        .toEqual([...Array.from({ length: 5 }, (_, i) => `notes/d.md old ${i}`), ...Array.from({ length: 5 }, (_, i) => `notes/d.md new ${i}`)]);
      expect(within(group(paths[3])).queryByRole('button')).toBeNull();
      expect(document.activeElement?.querySelector('.claudian-diff-text')?.textContent).toBe('notes/d.md old 0');
    });
  });

});
