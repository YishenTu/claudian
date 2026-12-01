// @test-ci {"inputs":["tests/fixtures/providers/grok/history/**"]}
import * as fs from 'node:fs';
import * as path from 'node:path';

import backgroundWork from '@test/fixtures/providers/grok/runtime/background-work.json';
import compactCompleted from '@test/fixtures/providers/grok/runtime/compaction-completed.json';
import stopHookBlocked from '@test/fixtures/providers/grok/runtime/stop-hook-blocked.json';
import {
  parseGrokHistoryContent,
  resolveGrokPromptIndexAfterAssistant,
} from '@test/helpers/providers/grokHistory';
import { testDate } from '@test/helpers/testClock';

import { extractUserDisplayContent } from '@/core/prompt/promptContext';
import { encodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';

describe('GrokHistoryStore', () => {
  it('restores a turn Grok started on its own as its reply alone, as it rendered live', () => {
    // Grok 1.0.92: a background shell's completion woke Grok into a turn of its own between two prompts.
    const content = fs.readFileSync(path.join(
      process.cwd(),
      'tests/fixtures/providers/grok/history/wake-turn-updates.jsonl',
    ), 'utf8');

    expect(parseGrokHistoryContent(content, 'session-fixture').messages.map(message => [message.role, message.content])).toEqual([
      ['user', expect.stringContaining('in the background')], ['assistant', 'started'],
      ['assistant', 'The background command completed successfully.'],
      ['user', 'Reply with only the word beta.'], ['assistant', 'beta'],
    ]);
    // Grok numbers its own turn as a prompt of its own.
    expect(resolveGrokPromptIndexAfterAssistant(content, 'session-fixture', 'task-completed-7f85d58f-d4fc-4a73-a04d-b0698cdd806b')).toBe(2);
  });

  it('restores the outcome Grok reported for a background subagent after its turn', () => {
    // Grok 1.0.92 saves the launching turn's calls, then `subagent_finished` once the turn has ended.
    const finished = backgroundWork.afterTurn.find(frame => frame.params.update.sessionUpdate === 'subagent_finished')!;
    const updates = [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Start the work' } },
      ...backgroundWork.launch.map(frame => frame.params.update as Record<string, unknown>),
      { ...finished.params.update, status: 'cancelled', error: 'Subagent was cancelled', output: undefined, will_wake: false },
    ];
    const content = updates.map(update => JSON.stringify({ timestamp: testDate().getTime(), method: '_x.ai/session/update',
      params: { sessionId: 'session-fixture', update } })).join('\n');

    const spawn = (resumeAt?: string) => parseGrokHistoryContent(content, 'session-fixture', resumeAt).messages
      .flatMap(message => message.toolCalls ?? []).find(tool => tool.id.endsWith('-2'));
    expect(spawn()?.subagent).toMatchObject({ lifecycleSource: 'session', status: 'cancelled', result: 'Subagent was cancelled' });
    // A fork at the launching turn keeps its history to that turn, before the subagent finished.
    const forked = spawn('114a5e86-bd68-42d3-a6f6-a60d059b5143');
    expect(forked).toBeDefined();
    expect(forked?.subagent).toBeUndefined();
  });

  it('keeps a subagent outcome saved before a rewind in a fork of the replacement turn', () => {
    const finished = backgroundWork.afterTurn.find(frame => frame.params.update.sessionUpdate === 'subagent_finished')!;
    const turn = (promptIndex: number, text: string, promptId: string) => [
      { sessionUpdate: 'user_message_chunk', _meta: { promptIndex }, content: { type: 'text', text } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${text} done` } },
      { sessionUpdate: 'turn_completed', prompt_id: promptId },
    ];
    const updates = [
      { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: 0 }, content: { type: 'text', text: 'Start the work' } },
      ...backgroundWork.launch.map(frame => frame.params.update as Record<string, unknown>),
      ...turn(1, 'Abandoned', 'prompt-abandoned'),
      { ...finished.params.update, status: 'cancelled', error: 'Subagent was cancelled', output: undefined, will_wake: false },
      { sessionUpdate: 'rewind_marker', target_prompt_index: 1 },
      ...turn(1, 'Replacement', 'prompt-replacement'),
    ];
    const content = updates.map(update => JSON.stringify({ timestamp: testDate().getTime(), method: '_x.ai/session/update',
      params: { sessionId: 'session-fixture', update } })).join('\n');

    const spawn = parseGrokHistoryContent(content, 'session-fixture', 'prompt-replacement').messages
      .flatMap(message => message.toolCalls ?? []).find(tool => tool.id.endsWith('-2'));
    expect(spawn?.subagent).toMatchObject({ lifecycleSource: 'session', status: 'cancelled' });
  });

  it('hydrates session sender metadata and neutral MCP tool names from replay', () => {
    const envelope = encodeSessionMessage({ from: 'Sender & reviewer', sessionId: 'sender-id', text: 'Please review.' });
    const updates = [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: envelope } },
      { sessionUpdate: 'tool_call', toolCallId: 'send', title: 'claudian_sessions__claudian_send_message', status: 'completed',
        rawInput: { variant: 'UseTool', tool_name: 'claudian_sessions__claudian_send_message', tool_input: { text: 'Reviewed.' } },
        rawOutput: { type: 'MCP', server_name: 'claudian_sessions', tool_name: 'claudian_send_message', output: { OkayOutput: 'queued' } } },
      { sessionUpdate: 'turn_completed' },
    ];
    const content = updates.map(update => JSON.stringify({ timestamp: testDate().getTime(), method: 'session/update', params: { sessionId: 'recipient', update } })).join('\n');
    const { messages } = parseGrokHistoryContent(content, 'recipient');
    expect(messages[0].sessionMessage).toEqual({ from: 'Sender & reviewer', sessionId: 'sender-id' });
    expect(extractUserDisplayContent(messages[0].content)).toBe('Please review.');
    expect(messages[1].toolCalls?.[0]).toMatchObject({ name: 'claudian_send_message', input: { text: 'Reviewed.' } });
  });

  // Grok 1.0.77's `updates.jsonl` keeps the live `hook_execution` record of a blocking Stop hook.
  it('keeps a blocking Stop hook boundary inside the turn it continued', () => {
    const blocked = stopHookBlocked.params.update;
    const updates: Array<[number, Record<string, unknown>]> = [
      [0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Explain X' } }],
      [3, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Long answer.' } }],
      [4, blocked],
      [4, { sessionUpdate: 'hook_annotation', message: '↩ Stop blocked by project/stop, continuing: Now run: echo checked' }],
      [9, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Follow-up.' } }],
      [9, { ...blocked, runs: [{ name: blocked.runs[0].name, status: { status: 'success', elapsed_ms: 31 } }] }],
      [10, { sessionUpdate: 'turn_completed', prompt_id: blocked.prompt_id, stop_reason: 'end_turn' }],
    ];
    const content = updates.map(([seconds, update]) => JSON.stringify({ timestamp: testDate({ seconds }).getTime(),
      method: '_x.ai/session/update', params: { sessionId: 'session-fixture', update } })).join('\n');
    const { messages } = parseGrokHistoryContent(content, 'session-fixture');
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
    expect(messages[1].contentBlocks).toEqual([
      { type: 'text', content: 'Long answer.' },
      { type: 'stop_hook', content: 'Now run: echo checked', elapsedSeconds: 4 },
      { type: 'text', content: 'Follow-up.' },
    ]);
  });

  it('hydrates complete turns while tolerating malformed, unknown, and incomplete tails', () => {
    const content = fs.readFileSync(path.join(
      process.cwd(),
      'tests/fixtures/providers/grok/history/multi-turn-updates.jsonl',
    ), 'utf8');

    const parsed = parseGrokHistoryContent(content, 'session-fixture');

    expect(parsed.messages).toHaveLength(4);
    expect(parsed.messages[0]).toMatchObject({
      content: 'Inspect the sample file.',
      id: 'user-1',
      role: 'user',
      timestamp: 1_700_000_000_000,
    });
    expect(parsed.messages[1]).toMatchObject({
      content: 'Done.',
      role: 'assistant',
      durationSeconds: 5,
      completedAt: 1_700_000_005_000,
      toolCalls: [{
        id: 'tool-1',
        input: { path: 'notes/sample.md' },
        name: 'Read',
        result: 'sample text',
        status: 'completed',
      }],
    });
    expect(parsed.messages[1].toolCalls?.[0].result).not.toContain('output_bytes');
    expect(parsed.messages[1].toolCalls?.[0].result).not.toContain('output_file');
    expect(parsed.messages[1].contentBlocks).toEqual([
      { content: 'I will read it.', type: 'thinking' },
      { toolId: 'tool-1', type: 'tool_use' },
      { content: 'Done.', type: 'text' },
    ]);
    expect(parsed.messages[2]).toMatchObject({ content: 'Stop now.', role: 'user' });
    expect(parsed.messages[3]).toMatchObject({ content: 'Stopping.', role: 'assistant', isInterrupt: true });
    expect(parsed.messages[3].durationSeconds).toBeUndefined();
    expect(parsed.messages[3].completedAt).toBeUndefined();
    expect(parsed.messages[1].isInterrupt).toBeUndefined();
    expect(parsed.messages.some(message => message.content.includes('Incomplete'))).toBe(false);
    expect(parsed.lastUsage).toEqual(expect.objectContaining({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 16,
    }));
  });

  it.each([
    [1_700_000_000, 1_700_000_065.9, 65],
    [1_700_000_000_000, 1_700_000_065_900, 65],
    [1_700_000_000_000, 1_700_000_000_900, 0],
    [undefined, 1_700_000_065_000, undefined],
    [1_700_000_000_000, undefined, undefined],
    ['invalid', 1_700_000_065_000, undefined],
    [1_700_000_000_000, 1_699_999_999_000, undefined],
  ])('restores duration only from valid start and completion times (%s, %s)', (start, end, expected) => {
    const content = [
      { timestamp: start, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Inspect' } } },
      { timestamp: start, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } },
      { timestamp: end, update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' } },
    ].map(({ timestamp, update }) => JSON.stringify({
      timestamp, method: 'session/update', params: { sessionId: 'timing', update },
    })).join('\n');

    expect(parseGrokHistoryContent(content, 'timing').messages[1].durationSeconds).toBe(expected);
  });

  it('marks a turn cancelled mid-tool interrupted, and keeps a bare marker when it produced no output', () => {
    const lines = [
      [0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Run the build' } }],
      [1, { sessionUpdate: 'tool_call', toolCallId: 'build', title: 'run_terminal_cmd', kind: 'execute', status: 'in_progress',
        rawInput: { command: 'npm run build' } }],
      [9, { sessionUpdate: 'turn_completed', prompt_id: 'prompt-cancelled', stop_reason: 'cancelled',
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } }],
      [10, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Never mind' } }],
      [11, { sessionUpdate: 'turn_completed', prompt_id: 'prompt-empty', stop_reason: 'cancelled' }],
    ] as const;
    const content = lines.map(([seconds, update]) => JSON.stringify({
      timestamp: testDate().getTime() + seconds * 1_000, method: 'session/update',
      params: { sessionId: 'cancelled', update, _meta: { cancellationCategory: 'MidTurnAbort' } },
    })).join('\n');

    const { messages } = parseGrokHistoryContent(content, 'cancelled');

    expect(messages.map(({ role, content: text, isInterrupt, durationSeconds, completedAt }) => (
      { role, text, isInterrupt, durationSeconds, completedAt }))).toEqual([
      { role: 'user', text: 'Run the build', isInterrupt: undefined, durationSeconds: undefined, completedAt: undefined },
      { role: 'assistant', text: '', isInterrupt: true, durationSeconds: undefined, completedAt: undefined },
      { role: 'user', text: 'Never mind', isInterrupt: undefined, durationSeconds: undefined, completedAt: undefined },
      { role: 'assistant', text: '', isInterrupt: true, durationSeconds: undefined, completedAt: undefined },
    ]);
    expect(messages[1].toolCalls).toEqual([expect.objectContaining({ id: 'build', status: 'error' })]);
    expect(messages[3].toolCalls).toBeUndefined();
  });

  it('settles unfinished tools across steers without changing completed background launches or previous turns', () => {
    const updates = [
      { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: 0 }, content: { type: 'text', text: 'Earlier turn' } },
      { sessionUpdate: 'tool_call', toolCallId: 'earlier', title: 'future_tool', status: 'in_progress' },
      { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' },
      { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: 1 }, content: { type: 'text', text: 'Start work' } },
      { sessionUpdate: 'tool_call', toolCallId: 'background', title: 'run_terminal_command', status: 'completed',
        rawInput: { command: 'watch', block_until_ms: 0 },
        content: [{ type: 'content', content: { type: 'text', text: 'Background task started' } }],
        rawOutput: { type: 'BackgroundTaskStarted', task_id: 'task-1', task_type: 'bash', status: 'running', summary: 'Background task started' } },
      { sessionUpdate: 'tool_call', toolCallId: 'failed', title: 'read_file', status: 'failed', rawOutput: 'File missing' },
      { sessionUpdate: 'tool_call', toolCallId: 'before-steer', title: 'read_file', status: 'in_progress' },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Change direction' } },
      { sessionUpdate: 'tool_call', toolCallId: 'after-steer', title: 'read_file', status: 'in_progress' },
      { sessionUpdate: 'turn_completed', stop_reason: 'cancelled' },
    ];
    const content = updates.map((update, index) => JSON.stringify({
      timestamp: testDate().getTime() + index, method: 'session/update', params: { sessionId: 'steered-stop', update },
    })).join('\n');
    const tools = parseGrokHistoryContent(content, 'steered-stop').messages.flatMap(message => message.toolCalls ?? []);
    expect(tools.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'earlier', status: 'running' },
      { id: 'background', status: 'completed' },
      { id: 'failed', status: 'error' },
      { id: 'before-steer', status: 'error' },
      { id: 'after-steer', status: 'error' },
    ]);
    expect(tools[1].result).toBe('Background task started');
    expect(tools[2].result).toBe('File missing');
  });

  it('rehydrates only the active branch after a native rewind marker', () => {
    const updates = [
      {
        _meta: { promptIndex: 0 },
        content: { text: 'First prompt', type: 'text' },
        messageId: 'user-first',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'First answer', type: 'text' },
        messageId: 'assistant-first',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed', usage: { totalTokens: 10 } },
      {
        _meta: { promptIndex: 1 },
        content: { text: 'Abandoned prompt', type: 'text' },
        messageId: 'user-abandoned',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Abandoned answer', type: 'text' },
        messageId: 'assistant-abandoned',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed', usage: { totalTokens: 20 } },
      { sessionUpdate: 'rewind_marker', target_prompt_index: 1 },
      {
        _meta: { promptIndex: 1 },
        content: { text: 'Replacement prompt', type: 'text' },
        messageId: 'user-replacement',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Replacement answer', type: 'text' },
        messageId: 'assistant-replacement',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed', usage: { totalTokens: 15 } },
    ];
    const content = updates.map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-rewind', update },
      timestamp: 1_000 + index,
    })).join('\n');

    const parsed = parseGrokHistoryContent(content, 'session-rewind');

    expect(parsed.messages.map(message => message.content)).toEqual([
      'First prompt',
      'First answer',
      'Replacement prompt',
      'Replacement answer',
    ]);
    expect(parsed.messages.map(message => message.id)).not.toContain('assistant-abandoned');
    expect(parsed.messages.filter(message => message.role === 'assistant').map(message => message.durationSeconds))
      .toEqual([2, 2]);
    expect(parsed.lastUsage).toEqual({ totalTokens: 15 });
  });

  it('handles repeated rewinds to zero without resurrecting abandoned turns', () => {
    const turn = (
      promptIndex: number,
      suffix: string,
    ): Array<Record<string, unknown>> => [{
      _meta: { promptIndex },
      content: { text: `${suffix} prompt`, type: 'text' },
      messageId: `user-${suffix}`,
      sessionUpdate: 'user_message_chunk',
    }, {
      content: { text: `${suffix} answer`, type: 'text' },
      messageId: `assistant-${suffix}`,
      sessionUpdate: 'agent_message_chunk',
    }, {
      sessionUpdate: 'turn_completed',
    }];
    const updates = [
      ...turn(0, 'original'),
      ...turn(1, 'second'),
      { sessionUpdate: 'rewind_marker', target_prompt_index: 1 },
      ...turn(1, 'first-replacement'),
      { sessionUpdate: 'rewind_marker', target_prompt_index: 0 },
      ...turn(0, 'root-replacement'),
    ];
    const content = updates.map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-repeated-rewind', update },
      timestamp: 2_000 + index,
    })).join('\n');

    expect(parseGrokHistoryContent(content, 'session-repeated-rewind').messages.map(
      message => message.content,
    )).toEqual([
      'root-replacement prompt',
      'root-replacement answer',
    ]);
  });

  it('discards interjections owned by a rewound prompt while preserving earlier ones', () => {
    const updates = [
      {
        _meta: { promptIndex: 0 },
        content: { text: 'Kept prompt', type: 'text' },
        messageId: 'user-kept',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Kept answer', type: 'text' },
        messageId: 'assistant-kept',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
      {
        _meta: { promptIndex: 1 },
        content: { text: 'Discarded prompt', type: 'text' },
        messageId: 'user-discarded',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Partial answer', type: 'text' },
        messageId: 'assistant-partial',
        sessionUpdate: 'agent_message_chunk',
      },
      {
        _meta: { modelId: 'grok-4.5' },
        content: { text: 'Discarded steer', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Discarded steered answer', type: 'text' },
        messageId: 'assistant-steered',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
      { sessionUpdate: 'rewind_marker', target_prompt_index: 1 },
    ];
    const content = updates.map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-rewind-interjection', update },
      timestamp: 3_000 + index,
    })).join('\n');

    expect(parseGrokHistoryContent(content, 'session-rewind-interjection').messages.map(
      message => message.content,
    )).toEqual(['Kept prompt', 'Kept answer']);
  });

  it('uses deterministic ids when native message and prompt ids are absent', () => {
    const content = [
      JSON.stringify({
        method: 'session/update',
        params: {
          sessionId: 'session-no-ids',
          update: {
            content: { text: 'Hello', type: 'text' },
            sessionUpdate: 'user_message_chunk',
          },
        },
        timestamp: 100,
      }),
      JSON.stringify({
        method: 'session/update',
        params: {
          sessionId: 'session-no-ids',
          update: {
            content: { text: 'Hi', type: 'text' },
            sessionUpdate: 'agent_message_chunk',
          },
        },
        timestamp: 101,
      }),
      JSON.stringify({
        method: '_x.ai/session/update',
        params: {
          sessionId: 'session-no-ids',
          update: { sessionUpdate: 'turn_completed' },
        },
        timestamp: 102,
      }),
    ].join('\n');

    expect(parseGrokHistoryContent(content, 'session-no-ids').messages.map(message => message.id))
      .toEqual([
        'grok-session-no-ids-turn-0-user',
        'grok-session-no-ids-turn-0-assistant',
      ]);
  });

  it('rehydrates image attachments, including image-only user turns', () => {
    const records = [
      {
        content: { text: 'Compare these', type: 'text' },
        messageId: 'user-images-1',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { data: 'aGVsbG8=', mimeType: 'image/png', type: 'image' },
        messageId: 'user-images-1',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'First answer', type: 'text' },
        messageId: 'assistant-images-1',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
      {
        content: { data: 'd29ybGQ=', mimeType: 'image/webp', type: 'image' },
        messageId: 'user-images-2',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Second answer', type: 'text' },
        messageId: 'assistant-images-2',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-images', update },
      timestamp: 600 + index,
    })).join('\n');

    const messages = parseGrokHistoryContent(records, 'session-images').messages;

    expect(messages[0]).toMatchObject({
      content: 'Compare these',
      images: [{
        data: 'aGVsbG8=',
        id: 'grok-session-images-turn-0-image-0',
        mediaType: 'image/png',
        name: 'Grok image 1.png',
        size: 5,
        source: 'file',
      }],
      role: 'user',
    });
    expect(messages[2]).toMatchObject({
      content: '',
      images: [{
        data: 'd29ybGQ=',
        id: 'grok-session-images-turn-1-image-0',
        mediaType: 'image/webp',
        name: 'Grok image 1.webp',
        size: 5,
        source: 'file',
      }],
      role: 'user',
    });
    expect(messages[3]).toMatchObject({ content: 'Second answer', role: 'assistant' });
  });

  it('maps an assistant checkpoint to the following zero-based Grok prompt index', () => {
    const content = fs.readFileSync(path.join(
      process.cwd(),
      'tests/fixtures/providers/grok/history/multi-turn-updates.jsonl',
    ), 'utf8');

    expect(resolveGrokPromptIndexAfterAssistant(
      content,
      'session-fixture',
      'assistant-1',
    )).toBe(1);
    expect(resolveGrokPromptIndexAfterAssistant(
      content,
      'session-fixture',
      'assistant-2',
    )).toBe(2);
    expect(resolveGrokPromptIndexAfterAssistant(
      content,
      'session-fixture',
      'missing-assistant',
    )).toBeNull();
  });

  it('maps persisted notification metadata IDs when chunks omit message IDs', () => {
    const records = [{
      _meta: { promptIndex: 0 },
      content: { text: 'Prompt', type: 'text' },
      sessionUpdate: 'user_message_chunk',
    }, {
      content: { text: 'Answer', type: 'text' },
      sessionUpdate: 'agent_message_chunk',
    }, {
      prompt_id: 'prompt-id',
      sessionUpdate: 'turn_completed',
    }].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: {
        _meta: {
          eventId: index === 0 ? 'user-event-id' : 'assistant-event-id',
          promptId: 'prompt-id',
        },
        sessionId: 'session-outer-meta',
        update,
      },
      timestamp: index,
    })).join('\n');

    const parsed = parseGrokHistoryContent(records, 'session-outer-meta');

    expect(parsed.messages[0]).toMatchObject({
      id: 'user-event-id',
      userMessageId: 'user-event-id',
    });
    expect(parsed.messages[1]).toMatchObject({
      assistantMessageId: 'assistant-event-id',
      id: 'assistant-event-id',
    });
    expect(resolveGrokPromptIndexAfterAssistant(
      records,
      'session-outer-meta',
      'assistant-event-id',
    )).toBe(1);
  });

  it('does not expose a fork action or increment the prompt index for stored interjections', () => {
    const records = [
      {
        _meta: { promptIndex: 0 },
        content: { text: 'Initial prompt', type: 'text' },
        messageId: 'user-initial',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Initial response', type: 'text' },
        messageId: 'assistant-before-steer',
        sessionUpdate: 'agent_message_chunk',
      },
      {
        _meta: { modelId: 'grok-4.5' },
        content: { text: 'Steer now', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Steered response', type: 'text' },
        messageId: 'assistant-after-steer',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
      {
        _meta: { promptIndex: 1 },
        content: { text: 'Next prompt', type: 'text' },
        messageId: 'user-next',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Next response', type: 'text' },
        messageId: 'assistant-next',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-interject', update },
      timestamp: 800 + index,
    })).join('\n');

    const parsed = parseGrokHistoryContent(records, 'session-interject');
    expect(parsed.messages.map(message => message.content)).toEqual([
      'Initial prompt',
      'Initial response',
      'Steer now',
      'Steered response',
      'Next prompt',
      'Next response',
    ]);
    expect(parsed.messages[2]).not.toHaveProperty('userMessageId');
    expect(resolveGrokPromptIndexAfterAssistant(
      records,
      'session-interject',
      'assistant-after-steer',
    )).toBe(1);
    expect(resolveGrokPromptIndexAfterAssistant(
      records,
      'session-interject',
      'assistant-next',
    )).toBe(2);
  });

  it('keeps early and consecutive interjections separate from the original prompt', () => {
    const records = [
      {
        _meta: { promptIndex: 0 },
        content: { text: 'Initial prompt', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        _meta: { promptIndex: 0 },
        content: { data: 'aW5pdGlhbA==', mimeType: 'image/png', type: 'image' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        _meta: { modelId: 'grok-4.5' },
        content: { text: 'First steer', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        _meta: { modelId: 'grok-4.5' },
        content: { data: 'c3RlZXI=', mimeType: 'image/webp', type: 'image' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        _meta: { modelId: 'grok-4.5' },
        content: { text: 'Second steer', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Final response', type: 'text' },
        messageId: 'assistant-final',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-early-interject', update },
      timestamp: 900 + index,
    })).join('\n');

    const parsed = parseGrokHistoryContent(records, 'session-early-interject');

    expect(parsed.messages.map(message => message.content)).toEqual([
      'Initial prompt',
      'First steer',
      'Second steer',
      'Final response',
    ]);
    expect(parsed.messages[0]).toMatchObject({
      images: [{ mediaType: 'image/png' }],
      role: 'user',
      userMessageId: expect.any(String),
    });
    expect(parsed.messages[1]).toMatchObject({
      images: [{ mediaType: 'image/webp' }],
      role: 'user',
    });
    expect(parsed.messages[1]).not.toHaveProperty('userMessageId');
    expect(parsed.messages[2]).not.toHaveProperty('userMessageId');
    expect(resolveGrokPromptIndexAfterAssistant(
      records,
      'session-early-interject',
      'assistant-final',
    )).toBe(1);
  });

  it('preserves absolute Grok prompt indexes after compacted history prefixes', () => {
    const records = [
      {
        _meta: { promptIndex: 12 },
        content: { text: 'Post-compaction prompt', type: 'text' },
        messageId: 'user-compacted',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Post-compaction response', type: 'text' },
        messageId: 'assistant-compacted',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-compacted', update },
      timestamp: 900 + index,
    })).join('\n');

    expect(resolveGrokPromptIndexAfterAssistant(
      records,
      'session-compacted',
      'assistant-compacted',
    )).toBe(13);
  });

  it('uses a new user message as a fallback turn boundary and renders tool content', () => {
    const records = [
      ['session/update', {
        content: { text: 'Incomplete first', type: 'text' },
        messageId: 'user-old',
        sessionUpdate: 'user_message_chunk',
      }],
      ['session/update', {
        content: { text: 'Replacement', type: 'text' },
        messageId: 'user-new',
        sessionUpdate: 'user_message_chunk',
      }],
      ['session/update', {
        content: [{ content: { text: 'tool text', type: 'text' }, type: 'content' }],
        rawOutput: { output_bytes: [116, 111, 111, 108, 32, 116, 101, 120, 116] },
        status: 'completed',
        title: 'future_tool',
        toolCallId: 'tool-content',
        sessionUpdate: 'tool_call',
      }],
      ['session/update', {
        status: 'completed',
        toolCallId: 'tool-content',
        sessionUpdate: 'tool_call_update',
      }],
      ['_x.ai/session/update', { sessionUpdate: 'turn_completed' }],
    ].map(([method, update], index) => JSON.stringify({
      method,
      params: { sessionId: 'session-boundary', update },
      timestamp: 200 + index,
    })).join('\n');

    const messages = parseGrokHistoryContent(records, 'session-boundary').messages;
    expect(messages[0]).toMatchObject({ content: 'Replacement', id: 'user-new' });
    expect(messages[1].toolCalls?.[0]).toMatchObject({
      name: 'future_tool',
      result: 'tool text',
      status: 'completed',
    });
  });

  it('round-trips unknown raw tool payloads while persisting concise presentation', () => {
    const rawInput = ['opaque', { nested: true }];
    const rawOutput = { future: { bytes: [1, 2, 3] } };
    const records = [
      {
        content: { text: 'Use the future tool', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        rawInput,
        status: 'in_progress',
        title: 'future_tool',
        toolCallId: 'tool-future',
        sessionUpdate: 'tool_call',
      },
      {
        content: [{ content: { text: 'Concise result', type: 'text' }, type: 'content' }],
        rawInput,
        rawOutput,
        status: 'in_progress',
        toolCallId: 'tool-future',
        sessionUpdate: 'tool_call_update',
      },
      {
        status: 'completed',
        toolCallId: 'tool-future',
        sessionUpdate: 'tool_call_update',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-lossless', update },
      timestamp: 400 + index,
    })).join('\n');

    const parsed = parseGrokHistoryContent(records, 'session-lossless');
    const persisted = JSON.parse(JSON.stringify(parsed.messages));
    const toolCall = persisted[1].toolCalls[0];

    expect(toolCall).toMatchObject({
      input: { value: rawInput },
      name: 'future_tool',
      providerPayload: {
        rawInput,
        rawName: 'future_tool',
        rawOutput,
      },
      result: 'Concise result',
      status: 'completed',
    });
    expect(toolCall.result).not.toContain('bytes');
  });

  it('hydrates renderer input aliases without changing persisted Grok payloads', () => {
    const rawInput = { target_directory: 'src/providers' };
    const records = [
      {
        content: { text: 'List providers', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        rawInput,
        status: 'in_progress',
        title: 'list_dir',
        toolCallId: 'tool-list',
        sessionUpdate: 'tool_call',
      },
      {
        content: [{ content: { text: 'provider entries', type: 'text' }, type: 'content' }],
        status: 'completed',
        toolCallId: 'tool-list',
        sessionUpdate: 'tool_call_update',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-list', update },
      timestamp: 450 + index,
    })).join('\n');

    const toolCall = parseGrokHistoryContent(records, 'session-list').messages[1]?.toolCalls?.[0];

    expect(toolCall).toMatchObject({
      input: { path: 'src/providers', target_directory: 'src/providers' },
      name: 'LS',
      providerPayload: { rawInput, rawName: 'list_dir' },
      result: 'provider entries',
      status: 'completed',
    });
  });

  it('replays a late unknown title over a generic kind without losing raw payloads', () => {
    const rawInput = { opaque: ['future'] };
    const rawOutput = { future: { bytes: [1, 2, 3] } };
    const records = [
      {
        content: { text: 'Use the future tool', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        kind: 'execute',
        rawInput,
        status: 'in_progress',
        toolCallId: 'tool-late-title',
        sessionUpdate: 'tool_call',
      },
      {
        rawOutput,
        status: 'in_progress',
        title: 'future_tool',
        toolCallId: 'tool-late-title',
        sessionUpdate: 'tool_call_update',
      },
      {
        content: [{ content: { text: 'Concise result', type: 'text' }, type: 'content' }],
        status: 'completed',
        toolCallId: 'tool-late-title',
        sessionUpdate: 'tool_call_update',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId: 'session-late-title', update },
      timestamp: 500 + index,
    })).join('\n');

    const parsed = parseGrokHistoryContent(records, 'session-late-title');
    expect(JSON.parse(JSON.stringify(parsed.messages))[1].toolCalls[0]).toMatchObject({
      input: rawInput,
      name: 'future_tool',
      providerPayload: {
        rawInput,
        rawName: 'future_tool',
        rawOutput,
      },
      result: 'Concise result',
      status: 'completed',
    });
  });

  it('rehydrates current tool names, answers, and file diffs for shared renderers', () => {
    const sessionId = 'session-current-tools';
    const question = 'How should the audit continue?';
    const answer = 'Fix the provider-owned normalization.';
    const updates = [
      {
        content: { text: 'Fix the audited tool displays.', type: 'text' },
        sessionUpdate: 'user_message_chunk',
      },
      {
        rawInput: { content: 'first line\nsecond line', file_path: 'notes/audit.md' },
        status: 'in_progress',
        title: 'write',
        toolCallId: 'tool-write',
        sessionUpdate: 'tool_call',
      },
      {
        content: [
          {
            newText: 'first line\nsecond line',
            oldText: 'previous first\nprevious second',
            path: 'notes/audit.md',
            type: 'diff',
          },
          { content: { text: 'Wrote notes/audit.md', type: 'text' }, type: 'content' },
        ],
        rawOutput: { type: 'WriteResult' },
        status: 'completed',
        toolCallId: 'tool-write',
        sessionUpdate: 'tool_call_update',
      },
      {
        rawInput: {
          questions: [{
            multiSelect: false,
            options: [{ description: '', label: 'Fix it' }],
            question,
          }],
        },
        status: 'in_progress',
        title: 'ask_user_question',
        toolCallId: 'tool-question',
        sessionUpdate: 'tool_call',
      },
      {
        content: [{ content: { text: answer, type: 'text' }, type: 'content' }],
        rawOutput: { UserAnswered: { message: answer }, type: 'UserAnswered' },
        status: 'completed',
        toolCallId: 'tool-question',
        sessionUpdate: 'tool_call_update',
      },
      {
        rawInput: { plan: 'Apply the audited fixes.' },
        status: 'in_progress',
        title: 'exit_plan_mode',
        toolCallId: 'tool-plan',
        sessionUpdate: 'tool_call',
      },
      {
        status: 'completed',
        title: 'Plan mode exited',
        toolCallId: 'tool-plan',
        sessionUpdate: 'tool_call_update',
      },
      { sessionUpdate: 'turn_completed' },
    ];
    const content = updates.map((update, index) => JSON.stringify({
      method: '_x.ai/session/update',
      params: { sessionId, update },
      timestamp: 1_000 + index,
    })).join('\n');

    const toolCalls = parseGrokHistoryContent(content, sessionId).messages[1].toolCalls ?? [];
    const write = toolCalls.find(toolCall => toolCall.id === 'tool-write');
    const ask = toolCalls.find(toolCall => toolCall.id === 'tool-question');
    const exitPlan = toolCalls.find(toolCall => toolCall.id === 'tool-plan');

    expect(write).toMatchObject({
      diffData: {
        filePath: 'notes/audit.md',
        stats: { added: 2, removed: 2 },
      },
      name: 'Write',
      status: 'completed',
    });
    expect(ask).toMatchObject({
      name: 'AskUserQuestion',
      resolvedAnswers: { [question]: answer },
      status: 'completed',
    });
    expect(exitPlan).toMatchObject({
      name: 'ExitPlanMode',
      providerPayload: { rawName: 'exit_plan_mode' },
      status: 'completed',
    });
  });

  it('finalizes a stable prior turn when the next user message supplies the missing boundary', () => {
    const records = [
      {
        content: { text: 'First question', type: 'text' },
        messageId: 'user-first',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'First answer', type: 'text' },
        messageId: 'assistant-first',
        sessionUpdate: 'agent_message_chunk',
      },
      {
        content: { text: 'Second question', type: 'text' },
        messageId: 'user-second',
        sessionUpdate: 'user_message_chunk',
      },
      {
        content: { text: 'Second answer', type: 'text' },
        messageId: 'assistant-second',
        sessionUpdate: 'agent_message_chunk',
      },
      { sessionUpdate: 'turn_completed' },
    ].map((update, index) => JSON.stringify({
      method: 'session/update',
      params: { sessionId: 'session-fallback', update },
      timestamp: 300 + index,
    })).join('\n');

    expect(parseGrokHistoryContent(records, 'session-fallback').messages).toEqual([
      expect.objectContaining({ content: 'First question', id: 'user-first', role: 'user' }),
      expect.objectContaining({ content: 'First answer', id: 'assistant-first', role: 'assistant' }),
      expect.objectContaining({ content: 'Second question', id: 'user-second', role: 'user' }),
      expect.objectContaining({ content: 'Second answer', id: 'assistant-second', role: 'assistant' }),
    ]);
  });
});

it('does not infer a fork checkpoint from synthetic legacy message ids', () => {
  const content = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Question' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } },
    { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' },
  ].map(update => JSON.stringify({ method: 'session/update', params: { sessionId: 'old', update } })).join('\n');
  const assistant = parseGrokHistoryContent(content, 'old').messages.find(message => message.role === 'assistant');
  expect(assistant?.assistantMessageId).toBeDefined();
  expect(resolveGrokPromptIndexAfterAssistant(content, 'old', assistant!.assistantMessageId!)).toBeNull();
});


describe('Grok compaction boundaries', () => {
  const time = testDate().getTime();
  const complete = compactCompleted.params.update;
  const user = { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'Question' } };
  const answer = { sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'Answer' } };
  const end = { sessionUpdate: 'turn_completed', prompt_id: 'p1', stop_reason: 'end_turn' };
  const history = (updates: Record<string, unknown>[]) => updates.map((update, index) => JSON.stringify({
    method: 'x.ai/session/update', timestamp: time + index, params: { sessionId: 'session-existing', update },
  })).join('\n');

  it('restores a standalone manual compact without inventing a user turn or rewind checkpoint', () => {
    const messages = parseGrokHistoryContent(history([user, answer, end, complete]), 'session-existing').messages;
    expect(messages).toHaveLength(3);
    expect(messages[2]).toMatchObject({ role: 'assistant', content: '', contentBlocks: [{ type: 'context_compacted' }], timestamp: time + 3 });
    expect(messages[2].assistantMessageId).toBeUndefined();
    expect(parseGrokHistoryContent(history([user, answer, end, complete]), 'session-existing', 'p1').messages).toHaveLength(2);
  });

  it('retains an automatic boundary between text blocks inside its turn', () => {
    const messages = parseGrokHistoryContent(history([user, answer, complete, answer, end]), 'session-existing').messages;
    expect(messages[1].contentBlocks).toEqual([
      { type: 'text', content: 'Answer' }, { type: 'context_compacted' }, { type: 'text', content: 'Answer' },
    ]);
  });

  it('drops a standalone boundary when rewinding before it without shifting prompt indexes', () => {
    const content = history([user, answer, end, complete,
      { sessionUpdate: 'rewind_marker', target_prompt_index: 1 },
      { ...user, messageId: 'u2' }, { ...answer, messageId: 'a2' }, { ...end, prompt_id: 'p2' },
    ]);
    expect(parseGrokHistoryContent(content, 'session-existing').messages.map(message => message.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(resolveGrokPromptIndexAfterAssistant(content, 'session-existing', 'a2')).toBe(2);
  });

  it.each(['auto_compact_started', 'auto_compact_failed', 'auto_compact_cancelled'])(
    'does not restore a success divider from %s', sessionUpdate => {
      const messages = parseGrokHistoryContent(history([user, { sessionUpdate }, answer, end]), 'session-existing').messages;
      expect(messages.flatMap(message => message.contentBlocks ?? []).some(block => block.type === 'context_compacted')).toBe(false);
    },
  );
});
