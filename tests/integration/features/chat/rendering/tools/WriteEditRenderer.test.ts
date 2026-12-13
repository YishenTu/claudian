/** @vitest-environment jsdom */

import { fireEvent, within } from '@testing-library/dom';
import { setIcon } from 'obsidian';

import type { ToolCallInfo, ToolDiffData } from '@/core/types';
import {
  createWriteEditBlock,
  finalizeWriteEditBlock,
  renderStoredWriteEdit,
  updateWriteEditWithDiff,
} from '@/features/chat/rendering/tools/WriteEditRenderer';

// Helper to create a basic tool call
function createToolCall(overrides: Partial<ToolCallInfo> = {}): ToolCallInfo {
  return {
    id: 'tool-123',
    name: 'Write',
    input: { file_path: '/test/vault/notes/test.md', content: 'new content' },
    status: 'running',
    ...overrides,
  };
}

// Helper to create pre-computed diff data
function createDiffData(overrides: Partial<ToolDiffData> = {}): ToolDiffData {
  return {
    filePath: 'test.md',
    diffLines: [
      { type: 'equal', text: 'line1'},
      { type: 'delete', text: 'old'},
      { type: 'insert', text: 'new'},
    ],
    stats: { added: 1, removed: 1 },
    ...overrides,
  };
}

describe('WriteEditRenderer', () => {
  describe('createWriteEditBlock', () => {


    it('should set data-tool-id on wrapper', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ id: 'my-tool-id' });

      const state = createWriteEditBlock(parentEl, toolCall);

      expect(state.wrapperEl.dataset.toolId).toBe('my-tool-id');
    });

    it('should display tool name and filename in two-part header', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        name: 'Edit',
        input: { file_path: 'notes/test.md' },
      });

      const state = createWriteEditBlock(parentEl, toolCall);

      expect(state.wrapperEl.querySelector('.claudian-write-edit-name')?.textContent).toBe('Edit');
      expect(state.wrapperEl.querySelector('.claudian-write-edit-summary')?.textContent).toBe('test.md');
    });

    it('should show spinner status while running', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();

      const state = createWriteEditBlock(parentEl, toolCall);

      expect(state.statusEl.hasClass('status-running')).toBe(true);
    });

    it('should handle missing file_path gracefully', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ input: {} });

      const state = createWriteEditBlock(parentEl, toolCall);

      expect(state.wrapperEl.querySelector('.claudian-write-edit-summary')?.textContent).toBe('file');
    });

    it('should start collapsed by default', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();

      const state = createWriteEditBlock(parentEl, toolCall);

      expect(state.isExpanded).toBe(false);
      expect(state.wrapperEl.hasClass('expanded')).toBe(false);
      expect(state.contentEl.hasClass('claudian-hidden')).toBe(true);
      const headerEl = state.wrapperEl.querySelector<HTMLElement>('.claudian-write-edit-header')!;
      expect(headerEl.getAttribute('aria-expanded')).toBe('false');
      expect(headerEl.getAttribute('aria-label')).toContain('click to expand');
    });

    it('should start expanded when requested', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();

      const state = createWriteEditBlock(parentEl, toolCall, { initiallyExpanded: true });

      expect(state.isExpanded).toBe(true);
      expect(state.wrapperEl.hasClass('expanded')).toBe(true);
      expect(state.contentEl.hasClass('claudian-hidden')).toBe(false);
      const headerEl = state.wrapperEl.querySelector<HTMLElement>('.claudian-write-edit-header')!;
      expect(headerEl.getAttribute('aria-expanded')).toBe('true');
      expect(headerEl.getAttribute('aria-label')).toContain('click to collapse');
    });
  });

  describe('updateWriteEditWithDiff', () => {
    it('should render diff stats when diff data is provided', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall);

      const diffData = createDiffData({
        stats: { added: 1, removed: 0 },
      });

      updateWriteEditWithDiff(state, diffData);

      expect(state.statsEl.querySelector('.added')?.textContent).toBe('+1');
      expect(state.statsEl.querySelector('.removed')).toBeNull();
    });

    it('should show both added and removed counts', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall);

      const diffData = createDiffData({
        stats: { added: 3, removed: 2 },
      });

      updateWriteEditWithDiff(state, diffData);

      expect(state.statsEl.querySelector('.added')?.textContent).toBe('+3');
      expect(state.statsEl.querySelector('.removed')?.textContent).toBe('-2');
      expect(state.diff?.lines).toBeDefined();
      expect(state.diff!.lines.length).toBeGreaterThan(0);
    });

    it('should handle empty diffLines with zero stats', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall);

      const diffData = createDiffData({
        diffLines: [],
        stats: { added: 0, removed: 0 },
      });

      updateWriteEditWithDiff(state, diffData);

      // Should not have stats children when no changes
      expect(state.statsEl.children.length).toBe(0);
    });
  });

  describe('finalizeWriteEditBlock', () => {
    it('should update status to done on success', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall);

      // Add diff data first
      updateWriteEditWithDiff(state, createDiffData());

      finalizeWriteEditBlock(state, false);

      expect(state.wrapperEl.hasClass('done')).toBe(true);
      expect(state.statusEl.hasClass('status-running')).toBe(false);
    });

    it('should update status to error on failure', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ result: 'Error: file not found' });
      const state = createWriteEditBlock(parentEl, toolCall);

      finalizeWriteEditBlock(state, true);

      expect(state.wrapperEl.hasClass('error')).toBe(true);
      expect(state.statusEl.hasClass('status-error')).toBe(true);
    });

    it('should show error message in content when no diff', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ result: 'Permission denied' });
      const state = createWriteEditBlock(parentEl, toolCall);

      finalizeWriteEditBlock(state, true);

      const contentText = state.contentEl.textContent;
      expect(contentText).toContain('Permission denied');
    });

    it('should clear spinner status on finalize', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall);

      finalizeWriteEditBlock(state, false);

      expect(state.statusEl.hasClass('status-running')).toBe(false);
      expect(state.statusEl.children.length).toBe(0);
    });
  });

  describe('renderStoredWriteEdit', () => {
    it('should render diff stats from stored diffData', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        status: 'completed',
        diffData: createDiffData({
          stats: { added: 2, removed: 1 },
        }),
      });

      const block = renderStoredWriteEdit(parentEl, toolCall);

      // Block should be created successfully with stats
      expect(block.dataset.toolId).toBe('tool-123');
      expect(block.querySelector('.added')?.textContent).toBe('+2');
      expect(block.querySelector('.removed')?.textContent).toBe('-1');
    });

    it('should handle stored block with empty diffLines', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        status: 'completed',
        diffData: createDiffData({
          diffLines: [],
          stats: { added: 0, removed: 0 },
        }),
      });

      const block = renderStoredWriteEdit(parentEl, toolCall);

      expect(block.querySelector('.claudian-write-edit-stats')?.children).toHaveLength(0);
      (block.querySelector('.claudian-write-edit-header') as HTMLElement).click();
      expect(block.querySelector('.claudian-write-edit-done-text')?.textContent).toBe('DONE');
      expect(block.querySelectorAll('.claudian-diff-text')).toHaveLength(0);
    });

    it('should use correct icon for Edit tool', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ name: 'Edit' });

      const block = renderStoredWriteEdit(parentEl, toolCall);

      expect(setIcon).toHaveBeenCalledWith(block.querySelector('.claudian-write-edit-icon'), 'file-pen');
    });

    it('should start collapsed by default', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ status: 'completed' });

      const block = renderStoredWriteEdit(parentEl, toolCall);
      const headerEl = block.querySelector('.claudian-write-edit-header');
      const contentEl = block.querySelector('.claudian-write-edit-content');

      expect(block.hasClass('expanded')).toBe(false);
      expect(contentEl?.hasClass('claudian-hidden')).toBe(true);
      expect(headerEl?.getAttribute('aria-expanded')).toBe('false');
      expect(headerEl?.getAttribute('aria-label')).toContain('click to expand');
    });

    it('should start expanded when requested', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({ status: 'completed' });

      const block = renderStoredWriteEdit(parentEl, toolCall, { initiallyExpanded: true });
      const headerEl = block.querySelector('.claudian-write-edit-header');
      const contentEl = block.querySelector('.claudian-write-edit-content');

      expect(block.hasClass('expanded')).toBe(true);
      expect(contentEl?.hasClass('claudian-hidden')).toBe(false);
      expect(headerEl?.getAttribute('aria-expanded')).toBe('true');
      expect(headerEl?.getAttribute('aria-label')).toContain('click to collapse');
    });
  });

  describe('long diff reveal', () => {
    const longDiff = (label: string) => createDiffData({
      diffLines: Array.from({ length: 300 }, (_, i) => [
        { type: 'delete' as const, text: `${label} old ${i}`},
        { type: 'insert' as const, text: `${label} new ${i}`},
      ]).flat(),
      stats: { added: 300, removed: 300 },
    });
    const rows = (el: HTMLElement) => el.querySelectorAll('.claudian-diff-line').length;

    it('keeps a live card revealed when its diff is replaced', () => {
      const parentEl = document.createElement('div');
      const state = createWriteEditBlock(parentEl, createToolCall(), { initiallyExpanded: true });
      updateWriteEditWithDiff(state, longDiff('first'));
      expect(rows(state.wrapperEl)).toBe(500);
      fireEvent.click(within(state.wrapperEl).getByRole('button', { name: /more lines/ }));
      updateWriteEditWithDiff(state, longDiff('second'));
      expect(rows(state.wrapperEl)).toBe(600);
      // The replacement diff rendered, including its tail past the first page.
      expect(state.wrapperEl.querySelectorAll('.claudian-diff-text')[599].textContent).toBe('second new 299');
    });

    it('scopes a reveal to its own card even when providers reuse tool ids', () => {
      const parentEl = document.createElement('div');
      const first = renderStoredWriteEdit(parentEl, createToolCall({ status: 'completed', diffData: longDiff('a') }), { initiallyExpanded: true });
      fireEvent.click(within(first).getByRole('button', { name: /more lines/ }));
      expect(rows(first)).toBe(600);
      const second = renderStoredWriteEdit(parentEl, createToolCall({ status: 'completed', diffData: longDiff('a') }), { initiallyExpanded: true });
      expect(rows(second)).toBe(500);
    });
  });

  describe('filename extraction', () => {
    it('should extract filename from long path', () => {
      const parentEl = document.createElement('div');
      const longPath = 'src/components/features/auth/modals/confirmation/ConfirmationDialog.tsx';
      const toolCall = createToolCall({
        input: { file_path: longPath },
      });

      const state = createWriteEditBlock(parentEl, toolCall);

      expect(state.wrapperEl.querySelector('.claudian-write-edit-summary')?.textContent).toBe('ConfirmationDialog.tsx');
    });

    it('should handle paths with only filename', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall({
        input: { file_path: 'README.md' },
      });

      const state = createWriteEditBlock(parentEl, toolCall);

      expect(state.wrapperEl.querySelector('.claudian-write-edit-summary')?.textContent).toBe('README.md');
    });
  });

  describe('diff rendering', () => {
    it('should render new file correctly (all inserts)', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall, { initiallyExpanded: true });

      const diffData: ToolDiffData = {
        filePath: 'test.md',
        diffLines: [
          { type: 'insert', text: 'new content'},
          { type: 'insert', text: 'line 2'},
        ],
        stats: { added: 2, removed: 0 },
      };

      updateWriteEditWithDiff(state, diffData);

      expect(Array.from(state.contentEl.querySelectorAll('.claudian-diff-text'), el => el.textContent))
        .toEqual(['new content', 'line 2']);

      // Should show +2 for two new lines
      expect(state.diff?.lines).toBeDefined();
      expect(state.diff!.lines.filter(l => l.type === 'insert').length).toBe(2);
    });

    it('should handle file deletion (all deletes)', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall, { initiallyExpanded: true });

      const diffData: ToolDiffData = {
        filePath: 'test.md',
        diffLines: [
          { type: 'delete', text: 'content'},
        ],
        stats: { added: 0, removed: 1 },
      };

      updateWriteEditWithDiff(state, diffData);

      expect(Array.from(state.contentEl.querySelectorAll('.claudian-diff-text'), el => el.textContent))
        .toEqual(['content']);

      expect(state.diff?.lines).toBeDefined();
      expect(state.diff!.lines.filter(l => l.type === 'delete').length).toBe(1);
    });

    it('should handle mixed changes', () => {
      const parentEl = document.createElement('div');
      const toolCall = createToolCall();
      const state = createWriteEditBlock(parentEl, toolCall, { initiallyExpanded: true });

      const diffData: ToolDiffData = {
        filePath: 'test.md',
        diffLines: [
          { type: 'equal', text: 'line1'},
          { type: 'delete', text: 'old'},
          { type: 'insert', text: 'new1'},
          { type: 'insert', text: 'new2'},
          { type: 'equal', text: 'line3'},
        ],
        stats: { added: 2, removed: 1 },
      };

      updateWriteEditWithDiff(state, diffData);

      expect(Array.from(state.contentEl.querySelectorAll('.claudian-diff-text'), el => el.textContent))
        .toEqual(['line1', 'old', 'new1', 'new2', 'line3']);

      expect(state.diff?.lines).toBeDefined();
      const types = state.diff!.lines.reduce(
        (acc, l) => {
          acc[l.type] = (acc[l.type] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>
      );

      expect(types.delete).toBe(1);
      expect(types.insert).toBe(2);
      expect(types.equal).toBe(2);
    });
  });
});
