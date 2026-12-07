/** @vitest-environment jsdom */

import { createToolCall } from '@test/helpers/features/chat/toolCall';
import { fireEvent, within } from '@testing-library/dom';

import { getToolIcon } from '@/core/tools/toolIcons';
import { renderStoredToolCall } from '@/features/chat/rendering/tools/ToolCallRenderer';
import {
  getToolLabel,
} from '@/features/chat/rendering/tools/toolPresentation';

  describe('script tool rendering', () => {
    it.each([
      ['exec', { code: 'return 1;' }, 'Script: return 1;', 'code', 'JavaScript'],
      ['Workflow', { code: 'agent("ping")', language: 'Rhai', title: 'pong' }, 'Workflow: pong', 'workflow', 'Rhai'],
    ])('presents %s with its source language', (name, input, label, icon, language) => {
      expect(getToolLabel(name, input)).toBe(label);
      expect(getToolIcon(name)).toBe(icon);

      const toolEl = renderStoredToolCall(document.createElement('div'), createToolCall({ name, input, status: 'completed', result: 'ok' }));
      fireEvent.click(within(toolEl).getByRole('button', { name: /click to expand/ }));
      expect(Array.from(toolEl.querySelectorAll('.claudian-tool-script-label')).map(el => el.textContent))
        .toEqual([language, 'Output']);
    });
  });
