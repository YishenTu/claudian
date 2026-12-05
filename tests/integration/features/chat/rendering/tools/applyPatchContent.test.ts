/** @vitest-environment jsdom */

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

    it('keeps a revealed file diff revealed across its card\'s rerenders and input snapshots', () => {
      const file = (path: string, label: string) => [
        `*** Update File: ${path}`,
        '@@',
        ...Array.from({ length: 300 }, (_, i) => `-${label} line ${i}`),
        ...Array.from({ length: 300 }, (_, i) => `+${label} line ${i} revised`),
      ];
      const patch = (label: string) => ['*** Begin Patch', ...file('notes/long.md', label), ...file('notes/other.md', label), '*** End Patch'].join('\n');
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ name: 'apply_patch', status: 'running', input: { patch: patch('first') } });
      const toolEl = renderToolCall(parentEl, toolCall, { initiallyExpanded: true });
      const rowCounts = (el: HTMLElement = toolEl) => ['notes/long.md', 'notes/other.md']
        .map(path => within(el).getByRole('group', { name: path }).querySelectorAll('.claudian-diff-line').length);
      const showMore = (path: string) => within(within(toolEl).getByRole('group', { name: path })).queryByRole('button', { name: /more lines/ });

      toolCall.result = 'Applying';
      updateToolCallResult(toolEl, toolCall);
      expect(rowCounts()).toEqual([500, 500]);
      fireEvent.click(showMore('notes/long.md')!);
      expect(rowCounts()).toEqual([600, 500]);

      toolCall.result += ' patch';
      updateToolCallResult(toolEl, toolCall);
      // Completion re-sends the same patch as a new input object, as Codex file changes do.
      toolCall.input = { ...toolCall.input };
      toolCall.status = 'completed';
      updateToolCallResult(toolEl, toolCall);

      // Only the revealed file stays revealed.
      expect(rowCounts()).toEqual([600, 500]);
      expect(showMore('notes/long.md')).toBeNull();
      expect(showMore('notes/other.md')).not.toBeNull();

      // The reader revealed this card's file; a refined patch for it stays revealed.
      toolCall.input = { patch: patch('second') };
      updateToolCallResult(toolEl, toolCall);
      expect(rowCounts()).toEqual([600, 500]);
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
  });

});
