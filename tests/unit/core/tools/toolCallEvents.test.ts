import { applyToolCallEvent } from '@/core/tools/toolCallEvents';
import type { ToolCallInfo } from '@/core/types';

const main = { kind: 'main' } as const;

describe('applyToolCallEvent', () => {
  it('starts a call, appends what it streams, and settles it with its result', () => {
    const calls: ToolCallInfo[] = [];

    expect(applyToolCallEvent(calls, { type: 'tool_started', toolCallId: 'bash', toolScope: main, name: 'Bash', input: { command: 'ls' } })).toBe(true);
    applyToolCallEvent(calls, { type: 'tool_output', toolCallId: 'bash', toolScope: main, content: 'a\n' });
    applyToolCallEvent(calls, { type: 'tool_output', toolCallId: 'bash', toolScope: main, content: 'b\n' });
    expect(calls).toEqual([{ id: 'bash', name: 'Bash', input: { command: 'ls' }, status: 'running', result: 'a\nb\n' }]);

    applyToolCallEvent(calls, { type: 'tool_completed', toolCallId: 'bash', toolScope: main, content: 'a\nb\n', isError: true });
    expect(calls[0]).toMatchObject({ result: 'a\nb\n', status: 'error' });
  });

  it('keeps a running call running when its start is reported again with fuller input', () => {
    const calls: ToolCallInfo[] = [];
    applyToolCallEvent(calls, { type: 'tool_started', toolCallId: 'read', toolScope: main, name: 'Read', input: {} });
    applyToolCallEvent(calls, { type: 'tool_completed', toolCallId: 'read', toolScope: main, content: 'note' });
    applyToolCallEvent(calls, { type: 'tool_started', toolCallId: 'read', toolScope: main, name: 'Read', input: { file_path: 'note.md' } });

    expect(calls).toEqual([expect.objectContaining({ input: { file_path: 'note.md' }, result: 'note', status: 'completed' })]);
  });

  it.each([
    ['a successful edit', false, true],
    ['a failed edit, which changed nothing', true, false],
  ])('shows the diff of %s', (_label, isError, shown) => {
    const calls: ToolCallInfo[] = [];
    applyToolCallEvent(calls, { type: 'tool_started', toolCallId: 'edit', toolScope: main, name: 'Edit',
      input: { file_path: 'note.md', old_string: 'old', new_string: 'new' } });
    applyToolCallEvent(calls, { type: 'tool_completed', toolCallId: 'edit', toolScope: main, content: 'done', isError });

    expect(calls[0].diffData?.filePath).toBe(shown ? 'note.md' : undefined);
  });

  it('presents the structured result a call reports', () => {
    const calls: ToolCallInfo[] = [];
    applyToolCallEvent(calls, { type: 'tool_started', toolCallId: 'search', toolScope: main, name: 'WebSearch', input: {} });
    applyToolCallEvent(calls, { type: 'tool_completed', toolCallId: 'search', toolScope: main, content: '',
      resultDetails: { webSearchSummary: 'Summary' } });

    expect(calls[0].webSearchSummary).toBe('Summary');
  });

  it('ignores output and ends of calls it has not seen start', () => {
    const calls: ToolCallInfo[] = [];

    expect(applyToolCallEvent(calls, { type: 'tool_output', toolCallId: 'x', toolScope: main, content: 'late' })).toBe(false);
    expect(applyToolCallEvent(calls, { type: 'tool_completed', toolCallId: 'x', toolScope: main, content: 'late' })).toBe(false);
    expect(calls).toEqual([]);
  });
});
