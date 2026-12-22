import type { StreamChunk } from '@/core/types';
import {
  createPiEventNormalizationState,
  getPiTerminalErrorMessage,
  normalizePiRPCEvent,
  type PiEventNormalizationState,
} from '@/providers/pi/normalization/piEventNormalization';
import { normalizePiToolName } from '@/providers/pi/normalization/piToolNormalization';

describe('Pi event normalization', () => {
  it.each(['claudian_list_destinations', 'claudian_send_message', 'claudian_list_profiles', 'claudian_create_session'])('preserves the session tool name and native payload: %s', name => {
    expect(normalizePiRPCEvent({ type: 'tool_execution_start', toolCallId: 'call', toolName: name, args: {} }, createPiEventNormalizationState()))
      .toEqual([{ type: 'tool_use', id: 'call', name, input: {}, providerPayload: { rawName: name } }]);
  });

  it('normalizes text and thinking deltas', () => {
    const state = createPiEventNormalizationState();
    expect(normalizePiRPCEvent({
      assistantMessageEvent: { text_delta: 'hello' },
      type: 'message_update',
    }, state)).toEqual([{ type: 'text', content: 'hello' }]);
    expect(normalizePiRPCEvent({
      assistantMessageEvent: { thinking_delta: 'hmm' },
      type: 'message_update',
    }, state)).toEqual([{ type: 'thinking', content: 'hmm' }]);
  });

  it('dedupes tool use and maps output/result chunks', () => {
    const state = createPiEventNormalizationState();
    expect(normalizePiRPCEvent({
      id: 'tool-1',
      input: { path: 'a.md' },
      name: 'read',
      type: 'toolcall_end',
    }, state)).toEqual([{
      id: 'tool-1',
      input: { file_path: 'a.md', path: 'a.md' },
      name: 'Read',
      type: 'tool_use',
    }]);
    expect(normalizePiRPCEvent({
      id: 'tool-1',
      input: { path: 'a.md' },
      name: 'read',
      type: 'tool_execution_start',
    }, state)).toEqual([]);
    expect(normalizePiRPCEvent({
      id: 'tool-1',
      partialResult: { content: [{ text: 'partial', type: 'text' }] },
      type: 'tool_execution_update',
    }, state)).toEqual([{ id: 'tool-1', content: 'partial', type: 'tool_output' }]);
    expect(normalizePiRPCEvent({
      id: 'tool-1',
      result: { content: [{ text: 'done', type: 'text' }] },
      type: 'tool_execution_end',
    }, state)).toEqual([{
      id: 'tool-1',
      content: 'done',
      isError: false,
      type: 'tool_result',
    }]);
  });

  describe('cumulative partial results', () => {
    // Pi's partialResult is the tool's latest snapshot (native bash emits its
    // rolling output tail), while the neutral tool_output chunk is a delta that
    // consumers append. Fold emitted chunks the way the stream consumer does.
    const update = (state: PiEventNormalizationState, toolCallId: string, text: string) =>
      normalizePiRPCEvent({
        partialResult: { content: [{ text, type: 'text' }] },
        toolCallId,
        toolName: 'bash',
        type: 'tool_execution_update',
      }, state);
    const appended = (chunks: StreamChunk[], id: string) => chunks
      .flatMap(chunk => (chunk.type === 'tool_output' && chunk.id === id ? [chunk.content] : []))
      .join('');

    it('emits only the new suffix of growing snapshots per tool', () => {
      const state = createPiEventNormalizationState();
      const chunks = [
        ...update(state, 'bash-1', 'a'),
        ...update(state, 'bash-2', 'x'),
        ...update(state, 'bash-1', 'ab'),
        ...update(state, 'bash-1', 'ab'),
        ...update(state, 'bash-2', 'xy'),
        ...update(state, 'bash-1', 'abc'),
      ];

      expect(chunks).toEqual([
        { content: 'a', id: 'bash-1', type: 'tool_output' },
        { content: 'x', id: 'bash-2', type: 'tool_output' },
        { content: 'b', id: 'bash-1', type: 'tool_output' },
        { content: 'y', id: 'bash-2', type: 'tool_output' },
        { content: 'c', id: 'bash-1', type: 'tool_output' },
      ]);
      expect(appended(chunks, 'bash-1')).toBe('abc');
    });

    it('stops live output when a snapshot no longer extends the streamed text and lets completion replace it', () => {
      const state = createPiEventNormalizationState();
      const chunks = [
        ...update(state, 'bash-1', 'line1\nline2\n'),
        // Rolling window shifted past line1: not an extension of what was streamed.
        ...update(state, 'bash-1', 'line2\nline3\n'),
        // Extends the latest snapshot, but appending it would skip line3.
        ...update(state, 'bash-1', 'line2\nline3\nline4\n'),
      ];

      expect(appended(chunks, 'bash-1')).toBe('line1\nline2\n');
      expect(normalizePiRPCEvent({
        result: { content: [{ text: 'line3\nline4\nline5\n', type: 'text' }] },
        toolCallId: 'bash-1',
        type: 'tool_execution_end',
      }, state)).toEqual([expect.objectContaining({
        content: 'line3\nline4\nline5\n',
        id: 'bash-1',
        type: 'tool_result',
      })]);
    });

    it('stops live output when a snapshot resets and completes with the latest snapshot when the result has no text', () => {
      const state = createPiEventNormalizationState();
      const chunks = [
        ...update(state, 'bash-1', 'Deploying...'),
        ...update(state, 'bash-1', 'Done'),
      ];

      expect(appended(chunks, 'bash-1')).toBe('Deploying...');
      expect(normalizePiRPCEvent({
        toolCallId: 'bash-1',
        type: 'tool_execution_end',
      }, state)).toEqual([expect.objectContaining({ content: 'Done', id: 'bash-1', type: 'tool_result' })]);
      expect(state.toolOutputs.has('bash-1')).toBe(false);
    });
  });

  // Pi streams a call inside message_update before it executes; large write/edit arguments take a while.
  it('announces a streamed tool call at its start and completes its input when the call ends', () => {
    const state = createPiEventNormalizationState();
    const update = (assistantMessageEvent: Record<string, unknown>) => normalizePiRPCEvent({ type: 'message_update', assistantMessageEvent }, state);

    expect(update({ type: 'toolcall_start', contentIndex: 1, id: 'tool-1', toolName: 'read' }))
      .toEqual([{ id: 'tool-1', input: {}, name: 'Read', type: 'tool_use' }]);
    expect(update({ type: 'toolcall_delta', contentIndex: 1, delta: '{"path":"a' })).toEqual([]);
    expect(update({ type: 'toolcall_end', contentIndex: 1, toolCall: { type: 'toolCall', id: 'tool-1', name: 'read', arguments: { path: 'a.md' } } }))
      .toEqual([{ id: 'tool-1', input: { file_path: 'a.md', path: 'a.md' }, name: 'Read', type: 'tool_use' }]);
    // Execution with the same arguments adds nothing; arguments Pi changed before running replace them.
    expect(normalizePiRPCEvent({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'a.md' } }, state)).toEqual([]);
    expect(normalizePiRPCEvent({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'b.md' } }, state))
      .toEqual([{ id: 'tool-1', input: { file_path: 'b.md', path: 'b.md' }, name: 'Read', type: 'tool_use' }]);
  });

  // OpenAI-compatible streams can name a call only after its id, and a call such as `ls` may take no arguments.
  it('names a streamed call whose name arrives after its start', () => {
    const state = createPiEventNormalizationState();
    const update = (assistantMessageEvent: Record<string, unknown>) => normalizePiRPCEvent({ type: 'message_update', assistantMessageEvent }, state);

    update({ type: 'toolcall_start', contentIndex: 0, id: 'tool-1', toolName: '' });
    expect(update({ type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'tool-1', name: 'ls', arguments: {} } }))
      .toEqual([expect.objectContaining({ id: 'tool-1', name: 'LS', type: 'tool_use' })]);
  });

  it('normalizes Pi RPC toolName and args to shared renderer tool shapes', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRPCEvent({
      args: { command: 'pwd' },
      toolCallId: 'bash-1',
      toolName: 'bash',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'bash-1',
      input: { command: 'pwd' },
      name: 'Bash',
      type: 'tool_use',
    }]);

    expect(normalizePiRPCEvent({
      args: { pattern: 'src/**/*.ts' },
      toolCallId: 'find-1',
      toolName: 'find',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'find-1',
      input: { pattern: 'src/**/*.ts' },
      name: 'Glob',
      type: 'tool_use',
    }]);

    // Unknown names colliding with Object.prototype stay literal; event names arrive trimmed.
    expect(normalizePiRPCEvent({
      args: {},
      toolCallId: 'tool',
      toolName: 'constructor',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'tool',
      input: {},
      name: 'constructor',
      type: 'tool_use',
    }]);

    expect(normalizePiRPCEvent({
      args: {},
      toolCallId: 'spaced-1',
      toolName: ' Constructor ',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'spaced-1',
      input: {},
      name: 'Constructor',
      type: 'tool_use',
    }]);

    expect(normalizePiRPCEvent({
      isError: false,
      result: { content: [{ text: 'prototype tool output', type: 'text' }], details: {} },
      toolCallId: 'tool',
      toolName: 'constructor',
      type: 'tool_execution_end',
    }, state)).toEqual([{
      content: 'prototype tool output',
      id: 'tool',
      isError: false,
      type: 'tool_result',
    }]);
  });

  it.each([
    ['constructor', 'constructor'],
    ['__proto__', '__proto__'],
    ['toString', 'toString'],
    [' Constructor ', ' Constructor '],
  ])('keeps unknown tool name %j as its literal primitive string %j', (rawName, expected) => {
    expect(typeof normalizePiToolName(rawName)).toBe('string');
    expect(normalizePiToolName(rawName)).toBe(expected);
  });

  it.each([
    ['powershell', 'Bash'],
    ['codemode', 'exec'],
  ])('retains registered alias %s mapping to %s', (rawName, expected) => {
    expect(normalizePiToolName(rawName)).toBe(expected);
  });

  it('maps Pi web extension tools to shared renderer names', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRPCEvent({
      args: { count: 5, query: 'provider protocol' },
      toolCallId: 'web-search-1',
      toolName: 'web_search',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'web-search-1',
      input: { count: 5, query: 'provider protocol' },
      name: 'WebSearch',
      type: 'tool_use',
    }]);

    expect(normalizePiRPCEvent({
      args: { url: 'https://example.com/reference' },
      toolCallId: 'web-fetch-1',
      toolName: 'web_fetch',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'web-fetch-1',
      input: { url: 'https://example.com/reference' },
      name: 'WebFetch',
      type: 'tool_use',
    }]);
  });

  it('maps Pi write paths for input-derived diffs without forwarding native details', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRPCEvent({
      args: { content: 'new text', path: 'notes/a.md' },
      toolCallId: 'write-1',
      toolName: 'write',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'write-1',
      input: { content: 'new text', file_path: 'notes/a.md', path: 'notes/a.md' },
      name: 'Write',
      type: 'tool_use',
    }]);

    expect(normalizePiRPCEvent({
      isError: false,
      result: {
        content: [{ text: 'Successfully wrote to notes/a.md', type: 'text' }],
        details: { unrelated: 'native detail' },
      },
      toolCallId: 'write-1',
      toolName: 'write',
      type: 'tool_execution_end',
    }, state)).toEqual([{
      id: 'write-1',
      content: 'Successfully wrote to notes/a.md',
      isError: false,
      type: 'tool_result',
    }]);
  });

  it('maps compaction and extension errors', () => {
    const state = createPiEventNormalizationState();
    expect(normalizePiRPCEvent({ type: 'compaction_end' }, state)).toEqual([{ type: 'context_compacted' }]);
    expect(normalizePiRPCEvent({ error: 'extension failed', type: 'extension_error' }, state)).toEqual([{
      content: 'extension failed',
      level: 'warning',
      type: 'notice',
    }]);
  });

  it('maps displayable extension custom messages to notifications as history does', () => {
    const state = createPiEventNormalizationState();
    const custom = (message: Record<string, unknown>) => normalizePiRPCEvent({
      message: { customType: 'peeps-result', role: 'custom', ...message },
      type: 'message_start',
    }, state);
    expect(custom({ content: 'Child answer', display: true })).toEqual([{ content: 'Child answer', type: 'task_notification' }]);
    expect(custom({
      content: [{ text: 'Part one, ', type: 'text' }, { data: 'x', mimeType: 'image/png', type: 'image' }, { text: 'part two', type: 'text' }],
    })).toEqual([{ content: 'Part one, part two', type: 'task_notification' }]);
    expect(custom({ content: 'Hidden context', display: false })).toEqual([]);
    // Peeps' model-facing header is not part of the result.
    expect(custom({ content: '[Peeps automated result — run-1 — answer]\nLine one\nLine two' }))
      .toEqual([{ content: 'Line one\nLine two', type: 'task_notification' }]);
    // Results that finish together share one notice, each under its own header.
    expect(custom({
      content: '[Peeps automated result — run-1 — answer]\nFirst\n\n[Peeps automated result — run-2 — failed]\nSecond',
      details: { owner: 'parent', results: [{ runId: 'run-1', seq: 1, status: 'answer' }, { runId: 'run-2', seq: 1, status: 'failed' }] },
    })).toEqual([{ content: 'First\n\nSecond', type: 'task_notification' }]);
    expect(custom({ content: '[Peeps automated result — run-1 — no-answer]' }))
      .toEqual([{ content: '[Peeps automated result — run-1 — no-answer]', type: 'task_notification' }]);
    expect(custom({ content: 'Preface\n[Peeps automated result — run-1 — answer]\nBody' }))
      .toEqual([{ content: 'Preface\n[Peeps automated result — run-1 — answer]\nBody', type: 'task_notification' }]);
    expect(custom({ content: '[Peeps automated result — run-1 — answer]\nBody', customType: 'other' }))
      .toEqual([{ content: '[Peeps automated result — run-1 — answer]\nBody', type: 'task_notification' }]);
    expect(custom({ content: '' })).toEqual([]);
    expect(normalizePiRPCEvent({
      message: { content: 'Prompt', role: 'user' },
      type: 'message_start',
    }, state)).toEqual([]);
    // The paired message_end must not render the same message twice.
    expect(normalizePiRPCEvent({
      message: { content: 'Child answer', customType: 'peeps-result', display: true, role: 'custom' },
      type: 'message_end',
    }, state)).toEqual([]);
  });

  it('surfaces terminal Pi stop-reason errors', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRPCEvent({
      errorMessage: 'Invalid image',
      stopReason: 'error',
      type: 'message_end',
    }, state)).toEqual([{ type: 'error', content: 'Invalid image' }]);

    expect(normalizePiRPCEvent({
      assistant_message_event: {
        error_message: 'Authentication failed',
        stop_reason: 'error',
      },
      type: 'turn_end',
    }, state)).toEqual([{ type: 'error', content: 'Authentication failed' }]);
  });

  it('reads terminal errors from the native Pi message payload', () => {
    expect(getPiTerminalErrorMessage({
      message: {
        content: [],
        errorMessage: 'OpenRouter quota exceeded',
        role: 'assistant',
        stopReason: 'error',
      },
      type: 'message_end',
    })).toBe('OpenRouter quota exceeded');
  });
});
