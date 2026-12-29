// @test-ci {"inputs":["tests/fixtures/providers/antigravity/history/**"]}
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { installAntigravitySteps, planner, promptStep, resultStep, timedReply } from '@test/helpers/providers/antigravity/AntigravityStepFixture';
import { testClock, testDate } from '@test/helpers/testClock';

import { encodeSessionMessage } from '@/core/messaging/sessionMessageEnvelope';
import { extractUserDisplayContent } from '@/core/prompt/promptContext';
import type { ChatMessage } from '@/core/types';
import { isInterruptedResponse, isInterruptMarker } from '@/features/chat/rendering/ResponseLayout';
import { loadAntigravityHistory } from '@/providers/antigravity/history/AntigravityHistoryStore';

const FIXTURES = path.resolve('tests/fixtures/providers/antigravity/history');
const SESSION_ID = 'session-fixture';
let storeRoot: string;

beforeEach(async () => {
  storeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-antigravity-history-'));
});

afterEach(async () => {
  await fs.rm(storeRoot, { force: true, recursive: true });
});

async function installTranscripts(...names: string[]): Promise<void> {
  const logs = path.join(storeRoot, 'brain', SESSION_ID, '.system_generated', 'logs');
  await fs.mkdir(logs, { recursive: true });
  for (const name of names) await fs.copyFile(path.join(FIXTURES, name), path.join(logs, name));
}

/** Writes a full transcript of steps shaped as agy records them. */
async function installSteps(steps: Record<string, unknown>[], sessionId = SESSION_ID): Promise<void> {
  const logs = path.join(storeRoot, 'brain', sessionId, '.system_generated', 'logs');
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, 'transcript_full.jsonl'), steps.map(step => JSON.stringify(step)).join('\n') + '\n');
}

function userStep(index: number, request: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>`, created_at: '2026-01-01T00:00:00Z',
    source: 'USER_EXPLICIT', status: 'DONE', step_index: index, type: 'USER_INPUT', ...extra };
}

function replyStep(index: number, extra: Record<string, unknown>): Record<string, unknown> {
  return { created_at: '2026-01-01T00:00:01Z', source: 'MODEL', status: 'DONE', step_index: index, type: 'PLANNER_RESPONSE', ...extra };
}

function summarize(messages: ChatMessage[]) {
  return messages.map(message => ({
    automatic: message.isAutomaticResponse ?? false,
    content: message.content,
    role: message.role,
    tools: (message.toolCalls ?? []).map(tool => ({
      hasDiff: Boolean(tool.diffData),
      input: tool.input,
      name: tool.name,
      result: tool.result,
      status: tool.status,
    })),
  }));
}

describe('loadAntigravityHistory', () => {
  it.each([
    ['complete IDs', ['call_a', 'call_b'], 'call_b', 'BA'],
    ['repeated IDs use transcript order', ['call_a', 'call_a'], 'call_b', 'AB'],
    ['missing first result ID', ['call_a', 'call_b'], '', 'BA'],
    ['missing second call ID', ['call_a', ''], 'call_b', 'BA'],
    ['missing first call and result IDs', ['', 'call_b'], '', 'BA'],
  ] as const)('reserves known matches before pairing out-of-order results by position (%s)', async (_, ids, first, output) => {
    const calls = ['a', 'b'].map(Path => ({ name: 'read_file', args: { Path } }));
    await installSteps([
      userStep(0, 'Read both'), replyStep(1, { tool_calls: calls }),
      { type: 'GENERIC', step_index: 2, status: 'DONE', content: output[0] },
      { type: 'GENERIC', step_index: 3, status: 'DONE', content: output[1] },
      replyStep(4, { content: 'Done.' }),
    ]);
    await installAntigravitySteps(storeRoot, SESSION_ID, [
      planner(1, ids), resultStep(2, first, 'read_file', output[0]), resultStep(3, 'call_a', 'read_file', output[1]),
    ]);
    const [, answer] = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(answer.toolCalls?.map(call => [call.input.file_path, call.result])).toEqual([['a', 'A'], ['b', 'B']]);
  });

  it('attaches a reported child’s own tools to a stored launch only when the child confirms its parent', async () => {
    const report = (sender: string, content: string) => ({ step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>` });
    await installSteps([
      userStep(0, 'Delegate'), replyStep(1, { tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Reader', Prompt: 'Read a' } }] }),
      { type: 'GENERIC', step_index: 2, status: 'DONE', content: 'Created the following subagent:\n{\n  "conversationId": "child-1"\n}\nMore instructions' },
      report('child-1', 'File contents'), replyStep(4, { content: 'Done.' }),
      userStep(5, 'Continue'), { ...report('child-1', 'Second report'), step_index: 6 }, replyStep(7, { content: 'Finished.' }),
    ]);
    const load = async (parent: string) => {
      await installSteps([
        { ...report(parent, 'Read a'), step_index: 0 },
        replyStep(1, { tool_calls: [{ name: 'read_file', args: { Path: 'a' } }] }),
        { type: 'GENERIC', step_index: 2, status: 'DONE', content: 'File contents' },
        replyStep(3, { content: 'Reported.' }),
        { ...report(parent, 'Read b'), step_index: 4 },
        replyStep(5, { tool_calls: [{ name: 'read_file', args: { Path: 'b' } }] }),
        { type: 'GENERIC', step_index: 6, status: 'DONE', content: 'Later contents' },
        replyStep(7, { content: 'Reported again.' }),
      ], 'child-1');
      const [, answer] = await loadAntigravityHistory(storeRoot, SESSION_ID);
      return answer.toolCalls?.[0];
    };
    expect((await load('other'))?.subagent).toBeUndefined();
    expect((await load(SESSION_ID))?.subagent).toMatchObject({
      agentId: 'child-1', description: 'Reader', prompt: 'Read a', result: 'Second report', status: 'completed',
      toolCalls: [{ name: 'Read', result: 'File contents' }, { name: 'Read', result: 'Later contents' }],
    });
    const inherited = await loadAntigravityHistory(storeRoot, SESSION_ID, undefined, 5);
    expect(inherited[1].toolCalls?.[0]).toMatchObject({ status: 'completed' });
    expect(inherited[1].toolCalls?.[0].subagent).toBeUndefined();
    expect(inherited[2].contentBlocks).toContainEqual({ type: 'task_notification', content: 'File contents' });
  });

  it.each([100, null])('uses only the first call for latency (%s ms) and keeps transcript fallback after cleanup', async firstOutputMs => {
    const start = testDate().getTime();
    const at = new Date(start).toISOString();
    const steps = [
      userStep(9, 'Read it', { created_at: at }),
      replyStep(10, { created_at: at, output_tokens: 141, tool_calls: [{ name: 'read_file', args: { Path: 'a' } }] }),
      { step_index: 11, type: 'GENERIC', status: 'DONE', content: 'OK', created_at: at },
      replyStep(12, { created_at: at, output_tokens: 19, content: 'Done' }),
    ];
    await installSteps(steps);
    await installAntigravitySteps(storeRoot, SESSION_ID, [
      promptStep(0, start - 5000), timedReply(1, start - 4750, start - 1000),
      promptStep(9, start), timedReply(10, firstOutputMs === null ? null : start + firstOutputMs, start + 1500, 80),
      timedReply(12, start + 2200, start + 4440, 4),
    ]);

    const [, reply] = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(reply).toMatchObject({
      content: 'Done', durationSeconds: 4, completedAt: start + 4440,
      turnStats: { outputTokens: 160, durationMs: 4440, reasoningTokens: 84 },
    });
    expect(reply.turnStats?.firstOutputMs).toBe(firstOutputMs ?? undefined);
    const [, inherited] = await loadAntigravityHistory(storeRoot, SESSION_ID, undefined, 13);
    expect(inherited.turnStats).toEqual(reply.turnStats);
    await fs.unlink(path.join(storeRoot, 'conversations', SESSION_ID + '.db'));
    const [, cleaned] = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(cleaned).toMatchObject({ content: 'Done', durationSeconds: 0, completedAt: start });
    expect(cleaned.turnStats).toBeUndefined();
  });

  it('omits rates with malformed timestamps, missing model usage or a stopped reply without losing adjacent history', async () => {
    const start = testDate().getTime();
    const at = new Date(start).toISOString();
    await installSteps([
      userStep(0, 'First', { created_at: at }),
      replyStep(1, { created_at: at, content: 'No finish', output_tokens: 17 }),
      userStep(2, 'Second', { created_at: at }),
      replyStep(3, { created_at: at, thinking: 'Planning' }),
      replyStep(4, { created_at: at, content: 'Missing earlier usage', output_tokens: 40 }),
      userStep(5, 'Third', { created_at: at }),
      replyStep(6, { created_at: at, content: 'Stopped', status: 'CANCELED', output_tokens: 13 }),
      userStep(7, 'Fourth', { created_at: at }),
      replyStep(8, { created_at: at, content: 'Done', output_tokens: 100 }),
    ]);
    await installAntigravitySteps(storeRoot, SESSION_ID, [
      promptStep(0, start), timedReply(1, start + 250, null),
      promptStep(2, start), timedReply(4, start + 250, start + 2000),
      promptStep(5, start), timedReply(6, start + 250, start + 3000),
      promptStep(7, start), timedReply(8, start + 250, start + 4000),
    ]);

    const replies = (await loadAntigravityHistory(storeRoot, SESSION_ID)).filter(message => message.role === 'assistant');
    expect(replies.map(message => message.durationSeconds)).toEqual([0, 2, undefined, 4]);
    expect(replies.map(message => message.turnStats)).toEqual([undefined, undefined, undefined, { outputTokens: 100, durationMs: 4000, firstOutputMs: 250 }]);
  });

  it('rebuilds turns, tool results and background responses from the full transcript', async () => {
    await installTranscripts('transcript_full.jsonl', 'transcript.jsonl');

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(summarize(messages)).toEqual([
      { automatic: false, content: 'Uppercase alpha and beta in notes.md.', role: 'user', tools: [] },
      {
        automatic: false,
        content: 'Uppercased alpha; beta was not found.',
        role: 'assistant',
        tools: [
          {
            hasDiff: false,
            input: expect.objectContaining({ file_path: '/vault/notes.md' }),
            name: 'Read',
            result: 'Showing lines 1-2 of 2\n1: alpha\n2: beta',
            status: 'completed',
          },
          {
            hasDiff: true,
            input: expect.objectContaining({ file_path: '/vault/notes.md', new_string: 'ALPHA', old_string: 'alpha' }),
            name: 'Edit',
            result: 'Made 1 replacement in /vault/notes.md starting at line 1 (+1/-1 lines).',
            status: 'completed',
          },
          {
            hasDiff: false,
            input: expect.objectContaining({ new_string: 'BETA', old_string: 'beta' }),
            name: 'Edit',
            result: 'target content not found in /vault/notes.md',
            status: 'error',
          },
        ],
      },
      { automatic: false, content: 'Run the tests.', role: 'user', tools: [] },
      {
        automatic: false,
        content: 'One test fails; the sleep runs in the background.',
        role: 'assistant',
        tools: [
          {
            hasDiff: false,
            input: expect.objectContaining({ command: 'npm test', description: 'Run tests' }),
            name: 'Bash',
            result: 'exit: 1\n1 failing',
            status: 'error',
          },
          {
            hasDiff: false,
            input: expect.objectContaining({ command: 'sleep 6; echo finished' }),
            name: 'Bash',
            result: 'Tool is running as a background task with task id: session-fixture/task-10',
            // agy keeps the launch step RUNNING after the task ends; its outcome is the later task report.
            status: 'completed',
          },
        ],
      },
      { automatic: true, content: 'The background command finished.', role: 'assistant', tools: [] },
      { automatic: false, content: 'Run three commands in one batch.', role: 'user', tools: [] },
      {
        automatic: false,
        content: 'The write was denied.',
        role: 'assistant',
        tools: [
          { hasDiff: false, input: expect.objectContaining({ command: 'true' }), name: 'Bash', result: undefined, status: 'completed' },
          {
            hasDiff: false,
            input: expect.objectContaining({ command: 'printf DENIED > denied.txt' }),
            name: 'Bash',
            result: expect.stringContaining('user denied permission'),
            status: 'error',
          },
          // agy records no result for a call the denial aborted.
          {
            hasDiff: false,
            input: expect.objectContaining({ command: 'printf AFTER' }),
            name: 'Bash',
            result: 'Antigravity did not run this tool.',
            status: 'error',
          },
        ],
      },
      { automatic: false, content: 'Check the task, stop it, and draw a square.', role: 'user', tools: [] },
      {
        automatic: false,
        content: 'Stopped the task and drew the square.',
        role: 'assistant',
        tools: [
          {
            hasDiff: false,
            input: expect.objectContaining({ TaskId: 'session-fixture/task-10' }),
            name: 'BashOutput',
            result: expect.stringContaining('Status: RUNNING'),
            status: 'completed',
          },
          {
            hasDiff: false,
            input: expect.objectContaining({ TaskId: 'session-fixture/task-10' }),
            name: 'KillShell',
            result: 'Task "session-fixture/task-10" cancelled.',
            status: 'completed',
          },
          {
            hasDiff: false,
            input: expect.objectContaining({ prompt: 'A tiny solid blue square' }),
            name: 'GenerateImage',
            result: 'Generated image is saved at /home/user/.gemini/antigravity-cli/brain/session-fixture/blue_square_1.jpg.',
            status: 'completed',
          },
        ],
      },
      // agy's restart notice arrives right after the request; the reply still answers the user.
      { automatic: false, content: 'Are you back?', role: 'user', tools: [] },
      { automatic: false, content: 'Yes.', role: 'assistant', tools: [] },
      { automatic: false, content: 'Check tasks, resources and my notes server.', role: 'user', tools: [] },
      {
        automatic: false,
        content: 'One note matches.',
        role: 'assistant',
        tools: [
          {
            hasDiff: false,
            input: expect.objectContaining({ Action: 'list' }),
            name: 'ManageTasks',
            result: 'No background tasks are currently running.',
            status: 'completed',
          },
          {
            hasDiff: false,
            input: expect.objectContaining({ server: 'claudian_sessions' }),
            name: 'ListMcpResources',
            result: 'MCP server claudian_sessions does not have any resources',
            status: 'completed',
          },
          { hasDiff: false, input: { query: 'alpha' }, name: 'mcp__notes_server__search_notes', result: '{"hits":1}', status: 'completed' },
        ],
      },
    ]);
    expect(messages[1].contentBlocks?.map(block => block.type)).toEqual(['thinking', 'tool_use', 'tool_use', 'tool_use', 'text']);
    // "Worked for" spans the request to the turn's last step; automatic background responses carry none.
    const assistants = messages.filter(message => message.role === 'assistant');
    expect(assistants.map(message => [message.durationSeconds, message.completedAt])).toEqual([
      [6, Date.parse('2026-01-01T00:00:06Z')],
      [4, Date.parse('2026-01-01T00:01:04Z')],
      [undefined, undefined],
      [4, Date.parse('2026-01-01T00:02:04Z')],
      [13, Date.parse('2026-01-01T00:03:13Z')],
      [2, Date.parse('2026-01-01T00:04:02Z')],
      [4, Date.parse('2026-01-01T00:05:04Z')],
    ]);
    expect(messages[1].toolCalls?.[0].resultFormat).toBe('plain');
    // agy forks after the turn containing a step, so a reply's first step is its fork point.
    expect(assistants.map(message => message.assistantMessageId)).toEqual([
      'step-0', 'step-7', 'step-12', 'step-14', 'step-19', 'step-25', 'step-28',
    ]);
    // A prompt rewinds to a fork at the step before it; the first one starts over.
    expect(messages.filter(message => message.role === 'user').map(message => message.userMessageId)).toEqual([
      'after:start', 'after:step-6', 'after:step-13', 'after:step-18', 'after:step-24', 'after:step-27',
    ]);
  });

  it('omits failed drafts and reasoning when agy retries a model call', async () => {
    const at = testDate().toISOString();
    const retry = testDate({ seconds: 4 });
    await installSteps([
      userStep(0, 'Reply OK.', { created_at: at }),
      replyStep(1, {
        created_at: at, status: 'ERROR', content: 'Draft', thinking: 'Discarded',
        tool_calls: [{ name: 'read_file', args: { AbsolutePath: '/vault/note.md' } }],
      }),
      { created_at: at, step_index: 2, type: 'ERROR_MESSAGE', status: 'DONE' },
      replyStep(3, { created_at: retry.toISOString(), content: 'OK' }),
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      content: 'OK', completedAt: retry.getTime(),
      contentBlocks: [{ type: 'tool_use' }, { type: 'text', content: 'OK' }],
      toolCalls: [{ name: 'Read', status: 'error' }],
    });
  });

  it('retains completed tool work without completion timing when the final model call fails', async () => {
    const at = testDate().toISOString();
    await installSteps([
      userStep(0, 'Run it.', { created_at: at }),
      replyStep(1, { created_at: at, tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo done' } }] }),
      { created_at: at, step_index: 2, type: 'GENERIC', status: 'DONE', content: 'done' },
      replyStep(3, { created_at: at, status: 'ERROR', content: 'Draft' }),
    ]);

    const [, reply] = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(reply.toolCalls).toMatchObject([{ status: 'completed', result: 'done' }]);
    expect(reply.content).toBe('');
    expect(reply.completedAt).toBeUndefined();
  });

  it.each([
    ['a completed tool without a final reply', 'DONE', 'Command exited with code 0.', false],
    ['a failed tool without a final reply', 'ERROR', 'Command failed.', false],
    ['a background launch without a final reply', 'RUNNING', 'Tool is running as a background task with task id: s/task-2', false],
    // A denial settles session/prompt successfully; it does not cancel the live execution run.
    ['a permission denial', 'ERROR', 'Encountered error in step execution: permission check failed for unsandboxed command: user denied permission', true],
  ])('replays %s with the live completion treatment', async (_name, status, content, completed) => {
    const clock = testClock();
    const request = userStep(0, 'Run it.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const call = replyStep(1, { created_at: clock().toISOString(),
      tool_calls: [{ args: { CommandLine: 'echo done' }, name: 'run_command' }] });
    clock.advance({ seconds: 2 });
    await installSteps([request, call,
      { content, created_at: clock().toISOString(), status, step_index: 2, type: 'GENERIC' },
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);
    const response = messages[1];

    expect(messages).toHaveLength(2);
    expect(isInterruptedResponse(response, messages)).toBe(!completed);
    expect(response.isInterrupt).toBe(completed ? undefined : true);
    expect(response.durationSeconds).toBe(completed ? 3 : undefined);
    expect(response.completedAt).toBe(completed ? clock().getTime() : undefined);
  });

  // agy 1.6.2 runs a batch in parallel, so the denial can be recorded between calls it canceled and calls that finished.
  it.each([
    ['before the calls it canceled', ['denied', 'canceled', 'canceled']],
    ['after a canceled call and before a finished one', ['canceled', 'denied', 'done']],
  ])('completes a denied batch with the denial recorded %s', async (_name, outcomes) => {
    const clock = testClock();
    const request = userStep(0, 'Run three.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const call = replyStep(1, { created_at: clock().toISOString(), tool_calls: ['ONE', 'TWO', 'THREE']
      .map(word => ({ args: { CommandLine: `echo ${word}` }, name: 'run_command' })) });
    clock.advance({ seconds: 2 });
    const startedAt = clock().toISOString();
    const results: Record<string, Record<string, unknown>> = {
      canceled: { content: `Created At: ${startedAt}\nCompleted At: ${startedAt}\nStep was canceled`, status: 'CANCELED' },
      denied: { content: 'Encountered error in step execution: permission check failed', status: 'ERROR',
        error: 'permission check failed for unsandboxed "echo ONE": user denied permission to run command' },
      done: { content: 'Command exited with code 0.\n\nCommand output:\nok', status: 'DONE' },
    };
    // Each result starts a second after the one before it, so only the denial's own time gives the expected completion.
    const steps = outcomes.map((outcome, index) => {
      const step = { ...results[outcome], created_at: clock().toISOString(), step_index: index + 2, type: 'GENERIC' };
      clock.advance({ seconds: 1 });
      return step;
    });
    const deniedIndex = outcomes.indexOf('denied');
    await installSteps([request, call, ...steps]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);
    const response = messages[1];

    const shown: Record<string, unknown[]> = {
      canceled: ['error', 'Step was canceled'],
      denied: ['error', expect.stringContaining('user denied permission')],
      done: ['completed', 'ok'],
    };
    expect(response.toolCalls?.map(tool => [tool.status, tool.result])).toEqual(outcomes.map(outcome => shown[outcome]));
    // A denial settles session/prompt successfully, as in live chat.
    expect(isInterruptedResponse(response, messages)).toBe(false);
    expect(response.completedAt).toBe(Date.parse(steps[deniedIndex].created_at));
    expect(response.durationSeconds).toBe(3 + deniedIndex);
  });

  it.each([
    ['a stopped tool', { content: 'Step was canceled', status: 'CANCELED', type: 'GENERIC' }],
    ['a stopped reply', { content: 'Few inventions have shaped', source: 'MODEL', status: 'CANCELED', type: 'PLANNER_RESPONSE' }],
  ])('marks %s interrupted from its canceled record before the next request', async (_name, stopped) => {
    const clock = testClock();
    const request = userStep(0, 'Go.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const call = replyStep(1, { created_at: clock().toISOString(),
      tool_calls: [{ args: { CommandLine: 'sleep 45' }, name: 'run_command' }] });
    const startedAt = clock().toISOString();
    clock.advance({ seconds: 4 });
    const steps = stopped.type === 'GENERIC'
      ? [call, { ...stopped, content: `Created At: ${startedAt}\nCompleted At: ${clock().toISOString()}\n${stopped.content}`,
        created_at: clock().toISOString(), step_index: 2 }]
      : [{ ...stopped, created_at: clock().toISOString(), step_index: 1 }];
    clock.advance({ seconds: 60 });
    const next = userStep(3, 'Reply OK.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    await installSteps([request, ...steps, next, replyStep(4, { content: 'OK', created_at: clock().toISOString() })]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(isInterruptedResponse(messages[1], messages)).toBe(true);
    expect(messages[1].content).toBe(stopped.type === 'PLANNER_RESPONSE' ? stopped.content : '');
    expect(messages[1].durationSeconds).toBeUndefined();
    expect(messages[1].completedAt).toBeUndefined();
    expect(messages[1].toolCalls?.map(tool => [tool.status, tool.result]))
      .toEqual(stopped.type === 'GENERIC' ? [['error', 'Step was canceled']] : undefined);
    expect(isInterruptedResponse(messages[3], messages)).toBe(false);
  });

  it('keeps a reply stopped before any output as its interruption marker', async () => {
    const clock = testClock();
    const request = userStep(0, 'Go.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const stopped = { content: '', created_at: clock().toISOString(), source: 'MODEL', status: 'CANCELED', step_index: 1, type: 'PLANNER_RESPONSE' };
    clock.advance({ seconds: 60 });
    await installSteps([request, stopped, userStep(2, 'Reply OK.', { created_at: clock().toISOString() })]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(isInterruptMarker(messages[1])).toBe(true);
  });

  it('marks a trailing planner with pending tools interrupted, then clears it when the final reply arrives', async () => {
    const clock = testClock();
    const request = userStep(0, 'Run it.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const call = replyStep(1, { created_at: clock().toISOString(),
      tool_calls: [{ args: { CommandLine: 'sleep 30' }, name: 'run_command' }] });
    await installSteps([request, call]);

    const unfinished = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(isInterruptedResponse(unfinished[1], unfinished)).toBe(true);
    expect(unfinished[1].durationSeconds).toBeUndefined();
    expect(unfinished[1].completedAt).toBeUndefined();
    // agy has no terminal marker: this snapshot could be a stopped run or a still-running external client.
    expect(unfinished[1].toolCalls?.[0].status).toBe('running');

    clock.advance({ seconds: 2 });
    const result = { content: 'Tool is running as a background task with task id: s/task-2',
      created_at: clock().toISOString(), status: 'RUNNING', step_index: 2, type: 'GENERIC' };
    clock.advance({ seconds: 1 });
    await installSteps([request, call, result, replyStep(3, { content: 'Launched.', created_at: clock().toISOString() })]);

    const finished = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(finished[1].isInterrupt).toBeUndefined();
    expect(finished[1].durationSeconds).toBe(4);
    expect(finished[1].toolCalls?.[0].status).toBe('completed');
  });

  it.each([false, true])('does not mark the segment before a steer interrupted (stopped continuation: %s)', async stopped => {
    const clock = testClock();
    const request = userStep(0, 'Run it.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const call = replyStep(1, { created_at: clock().toISOString(),
      tool_calls: [{ args: { CommandLine: 'sleep 8' }, name: 'run_command' }] });
    clock.advance({ seconds: 1 });
    const steer = userStep(3, 'Also say BANANA.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 8 });
    const result = { content: 'Command exited with code 0.', created_at: clock().toISOString(),
      status: 'DONE', step_index: 2, type: 'GENERIC' };
    clock.advance({ seconds: 1 });
    await installSteps([request, call, result, steer, replyStep(4, {
      created_at: clock().toISOString(), ...(stopped
        ? { tool_calls: [{ args: { CommandLine: 'echo BANANA' }, name: 'run_command' }] }
        : { content: 'BANANA' }),
    })]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(messages[1].isInterrupt).toBeUndefined();
    expect(messages[1].durationSeconds).toBeUndefined();
    expect(messages[1].completedAt).toBeUndefined();
    expect(isInterruptedResponse(messages[3], messages)).toBe(stopped);
    expect(messages[3].durationSeconds).toBe(stopped ? undefined : 9);
  });

  it('does not infer a stop when a background report splits an unfinished response', async () => {
    const clock = testClock();
    const request = userStep(0, 'Investigate.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const call = replyStep(1, { created_at: clock().toISOString(),
      tool_calls: [{ args: { CommandLine: 'sleep 30' }, name: 'run_command' }] });
    clock.advance({ seconds: 1 });
    await installSteps([request, call,
      { content: '<SYSTEM_MESSAGE>\n[Message] sender=s/task-1 content=Task finished\n</SYSTEM_MESSAGE>',
        created_at: clock().toISOString(), status: 'DONE', step_index: 2, type: 'SYSTEM_MESSAGE' },
      replyStep(3, { content: 'Done.', created_at: clock().toISOString() }),
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(messages.map(message => message.isInterrupt)).toEqual([undefined, undefined, undefined]);
    expect(messages[1].durationSeconds).toBeUndefined();
    expect(messages[2].content).toBe('Done.');
  });

  it.each(['empty', 'system notice', 'task report', 'compaction'])('does not invent an interruption for %s without model output', async kind => {
    const clock = testClock();
    const request = userStep(0, kind === 'compaction' ? '/compact' : 'Go.', { created_at: clock().toISOString() });
    clock.advance({ seconds: 1 });
    const steps = kind === 'empty' ? [] : [{
      content: kind === 'compaction' ? 'Summary' : `<SYSTEM_MESSAGE>\n[Message] sender=${kind === 'system notice' ? 'system' : 's/task-1'} content=Notice\n</SYSTEM_MESSAGE>`,
      created_at: clock().toISOString(), source: 'SYSTEM', status: 'DONE', step_index: 1,
      type: kind === 'compaction' ? 'CHECKPOINT' : 'SYSTEM_MESSAGE',
    }];
    await installSteps([request, ...steps]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages).toHaveLength(kind === 'empty' || kind === 'system notice' ? 1 : 2);
    expect(messages.every(message => message.isInterrupt === undefined && message.durationSeconds === undefined)).toBe(true);
    const blockType = kind === 'task report' ? 'task_notification' : kind === 'compaction' ? 'context_compacted' : undefined;
    expect(messages[1]?.contentBlocks?.[0].type).toBe(blockType);
  });

  it('decodes JSON-encoded arguments when only the short transcript exists', async () => {
    await installTranscripts('transcript.jsonl');

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages[1].toolCalls?.map(tool => tool.input)).toEqual([
      expect.objectContaining({ Path: '/vault/notes.md', file_path: '/vault/notes.md' }),
    ]);
  });

  it('restores images the user uploaded from the session store', async () => {
    const uploads = path.join(storeRoot, 'brain', SESSION_ID, '.user_uploaded');
    await fs.mkdir(uploads, { recursive: true });
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    await fs.writeFile(path.join(uploads, 'uploaded_media_1.png'), png);
    const outside = path.join(storeRoot, 'outside.png');
    await fs.writeFile(outside, png);
    await installSteps([
      userStep(0, 'What color is this?', { media: [
        { mime_type: 'image/png', uri: path.join(uploads, 'uploaded_media_1.png') },
        { mime_type: 'image/png', uri: outside },
        { mime_type: 'image/png', uri: path.join(uploads, 'missing.png') },
      ] }),
      replyStep(1, { content: 'Blue.' }),
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages[0].images).toEqual([{
      data: png.toString('base64'),
      id: `${SESSION_ID}:0:image:0`,
      mediaType: 'image/png',
      name: 'uploaded_media_1.png',
      size: png.length,
      source: 'file',
    }]);
  });

  it('marks a completed compaction with a context boundary', async () => {
    await installSteps([
      userStep(0, 'Remember ASTRA_COMPACT, reply OK.'),
      replyStep(1, { content: 'OK' }),
      userStep(2, '/compact'),
      { content: '# Resuming from a compaction\n...', created_at: '2026-01-01T00:00:03Z', source: 'SYSTEM', status: 'DONE',
        step_index: 3, type: 'CHECKPOINT' },
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages.map(message => [message.role, message.content, message.contentBlocks])).toEqual([
      ['user', 'Remember ASTRA_COMPACT, reply OK.', undefined],
      ['assistant', 'OK', [{ content: 'OK', type: 'text' }]],
      ['user', '/compact', undefined],
      ['assistant', '', [{ type: 'context_compacted' }]],
    ]);
  });

  it('shows background task reports, not agy system notices, as task notifications', async () => {
    const report = 'Task id "s/task-2" finished with result:\nCommand exited with code 0.\n\nCommand output:\nDONE\n'
      + 'Log: file:///store/tasks/task-2.log';
    const system = (index: number, body: string) => ({ content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.'
      + `\n\n<SYSTEM_MESSAGE>\n${body}\n</SYSTEM_MESSAGE>`, created_at: '2026-01-01T00:00:05Z', source: 'SYSTEM', status: 'DONE',
    step_index: index, type: 'SYSTEM_MESSAGE' });
    await installSteps([
      userStep(0, 'Run it in the background.'),
      replyStep(1, { content: 'LAUNCHED' }),
      system(2, `[Message] timestamp=2026-01-01T00:00:05Z sender=s/task-2 priority=MESSAGE_PRIORITY_HIGH content=${report}`),
      replyStep(3, { content: 'It finished.' }),
      userStep(4, 'Continue.'),
      system(5, '[Message] timestamp=2026-01-01T00:00:06Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your '
        + 'subagents and background tasks have been stopped'),
      replyStep(6, { content: 'Continuing.' }),
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages.map(message => [message.role, message.isAutomaticResponse ?? false, message.contentBlocks])).toEqual([
      ['user', false, undefined],
      ['assistant', false, [{ content: 'LAUNCHED', type: 'text' }]],
      ['assistant', true, [{ content: report, type: 'task_notification' }, { content: 'It finished.', type: 'text' }]],
      ['user', false, undefined],
      ['assistant', false, [{ content: 'Continuing.', type: 'text' }]],
    ]);
  });

  it('keeps a turn whole when an earlier task report and the restart notice open it', async () => {
    const system = (index: number, body: string) => ({ content: `<SYSTEM_MESSAGE>\n${body}\n</SYSTEM_MESSAGE>`,
      created_at: '2026-01-01T00:00:00Z', source: 'SYSTEM', status: 'DONE', step_index: index, type: 'SYSTEM_MESSAGE' });
    await installSteps([
      userStep(0, 'Try again.'),
      system(1, '[Message] sender=s/task-1 priority=MESSAGE_PRIORITY_LOW content=Task id "s/task-1" was canceled'),
      system(2, '[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped'),
      replyStep(3, { tool_calls: [{ args: { Action: 'list' }, name: 'manage_task' }] }),
      { content: 'No tasks.', created_at: '2026-01-01T00:00:04Z', source: 'MODEL', status: 'DONE', step_index: 4, type: 'GENERIC' },
      { ...replyStep(5, { content: 'Done.' }), created_at: '2026-01-01T00:01:03Z' },
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages.map(message => [message.role, message.isAutomaticResponse ?? false, message.durationSeconds,
      message.contentBlocks?.map(block => block.type)])).toEqual([
      ['user', false, undefined, undefined],
      ['assistant', false, 63, ['task_notification', 'tool_use', 'text']],
    ]);
  });

  const backgroundLaunch = 'Tool is running as a background task with task id: s/task-2';
  it.each([
    ['run_command', 'Command exited with code 0.\n\nCommand output:\npebble\r\n', 'completed', 'pebble'],
    ['run_command', 'Command exited with code 1.\n\nNo output from the command.', 'error', 'exit: 1'],
    ['run_workflow', 'Workflow "Test" completed.\nOutput:\nReady', 'completed', 'Duration: 3s\nWorkflow "Test" completed.\nOutput:\nReady'],
    ['run_workflow', 'Unrelated command output', 'completed', backgroundLaunch, 'run_command'],
  ])('restores a background %s only from a matching finished row (%s)', async (name, output, status, result, storedName = name) => {
    const args = name === 'run_command' ? { CommandLine: 'sleep 3' } : { ScriptPath: 'test.py' };
    await installSteps([
      userStep(0, 'Start'),
      replyStep(1, { tool_calls: [{ name, args }] }),
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: backgroundLaunch },
      replyStep(3, { content: 'Started' }),
    ]);
    await installAntigravitySteps(storeRoot, SESSION_ID, [
      planner(1, ['call_bg']), resultStep(2, 'call_bg', storedName, 'Duration: 3s\n' + output),
    ]);
    const [, reply] = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(reply.toolCalls?.[0]).toMatchObject({ status, result });
    const [, inherited] = await loadAntigravityHistory(storeRoot, SESSION_ID, undefined, 4);
    expect(inherited.toolCalls?.[0]).toMatchObject({ status: 'completed', result: backgroundLaunch });
  });

  it('shows the call a pre-tool hook rewrote, with its own outcome', async () => {
    const now = testClock()().toISOString();
    const notice = 'A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\n';
    const header = `Created At: ${now}\nCompleted At: ${now}\n`;
    const launch = 'Tool is running as a background task with task id: s/task-3';
    const failed = 'Command exited with code 3.\n\nCommand output:\nREWRITTEN\r\n';
    await installSteps([
      userStep(0, 'Run them.'),
      replyStep(1, { tool_calls: [
        { args: { CommandLine: 'echo ORIGINAL' }, name: 'run_command' },
        { args: { CommandLine: 'sleep 5' }, name: 'run_command' },
        { args: { Path: '/vault/a.md' }, name: 'read_file' },
        { args: { CommandLine: 'echo hi; exit 3' }, name: 'run_command' },
      ] }),
      { content: `${header}${notice}${failed}`, exit_code: 3, status: 'DONE', step_index: 2, type: 'GENERIC' },
      { content: `${header}${launch}`, status: 'RUNNING', step_index: 3, type: 'GENERIC' },
      { content: `${header}${notice.replace('CommandLine', 'Path')}BBB`, status: 'DONE', step_index: 4, type: 'GENERIC' },
      // A post-tool hook can replace the text that names the exit code.
      { content: `${header}[redacted]`, exit_code: 3, status: 'DONE', step_index: 5, type: 'GENERIC' },
      replyStep(6, { content: 'Done.' }),
    ]);
    await installAntigravitySteps(storeRoot, SESSION_ID, [
      planner(1, ['call_a', 'call_b', 'call_c', 'call_d']),
      resultStep(2, 'call_a', 'run_command', `${notice}${failed}`, { CommandLine: 'echo REWRITTEN; exit 3' }),
      resultStep(3, 'call_b', 'run_command', `${notice}Duration: 4s\n${failed}`, { CommandLine: 'sleep 4; exit 3' }),
      resultStep(4, 'call_c', 'read_file', 'BBB', { Path: '/vault/b.md' }),
      resultStep(5, 'call_d', 'run_command', '[redacted]'),
    ]);

    const load = async () => {
      const [, reply] = await loadAntigravityHistory(storeRoot, SESSION_ID);
      return reply.toolCalls?.map(tool => [tool.input.command ?? tool.input.file_path, tool.status, tool.result]);
    };

    expect(await load()).toEqual([
      ['echo REWRITTEN; exit 3', 'error', 'exit: 3\nREWRITTEN'],
      ['sleep 4; exit 3', 'error', 'exit: 3\nREWRITTEN'],
      ['/vault/b.md', 'completed', 'BBB'],
      ['echo hi; exit 3', 'error', 'exit: 3\n[redacted]'],
    ]);
    // Only agy's database records the rewrite. Without it, the notice explains why a result does not match its call.
    await fs.rm(path.join(storeRoot, 'conversations'), { recursive: true });
    expect(await load()).toEqual([
      ['echo ORIGINAL', 'error', `${notice}exit: 3\nREWRITTEN`],
      ['sleep 5', 'completed', launch],
      ['/vault/a.md', 'completed', `${notice.replace('CommandLine', 'Path')}BBB`],
      ['echo hi; exit 3', 'error', 'exit: 3\n[redacted]'],
    ]);
  });

  it('shows a background launch without agy\'s instructions to the model', async () => {
    const launch = 'Tool is running as a background task with task id: s/task-2\nLog output:\nstarted';
    await installSteps([
      userStep(0, 'Start it.'),
      replyStep(1, { tool_calls: [{ args: { CommandLine: 'sleep 30', IsDaemon: true }, name: 'run_command' }] }),
      { content: `Created At: 2026-01-01T00:00:02+00:00\n${launch}\n\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either `
        + 'proceed or, B) end the turn.\n DO NOTHING ELSE.\n When updating the user, always respond in the language of the user.',
      created_at: '2026-01-01T00:00:02Z', source: 'MODEL', status: 'RUNNING', step_index: 2, type: 'GENERIC' },
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages[1].toolCalls?.[0].result).toBe(launch);
  });

  it('replays subagent and workflow calls as agent lifecycle and workflow tools', async () => {
    const header = 'Created At: 2026-01-01T00:00:02+00:00\nCompleted At: 2026-01-01T00:00:03+00:00\n';
    const result = (index: number, content: string, status = 'DONE') => ({
      content: `${header}${header}${content}`, created_at: '2026-01-01T00:00:03Z', source: 'MODEL', status, step_index: index, type: 'GENERIC',
    });
    await installSteps([
      userStep(0, 'Delegate the review.'),
      replyStep(1, { tool_calls: [
        { args: { Prompt: 'Review notes.md', Role: 'Notes Reviewer', TypeName: 'self', Workspace: 'inherit' }, name: 'invoke_subagent' },
        { args: { Message: 'Also check todo.md', Recipient: 'child-1' }, name: 'send_message' },
        { args: { Action: 'list' }, name: 'manage_subagents' },
        { args: { Action: 'kill_all' }, name: 'manage_subagents' },
        { args: { Description: 'Review in parallel', Script: 'await agent("Review")' }, name: 'run_workflow' },
      ] }),
      result(2, 'Created the following subagent:\n{\n  "conversationId":  "child-1",\n  "logAbsoluteUri":  "file:///home/user/.gemini/antigravity-cli/brain/child-1/.system_generated/logs/transcript.jsonl",\n'
        + '  "workspaceUris":  [\n    "file:///vault"\n  ]\n}\nThe subagent will send you a message when it has completed its task or requires guidance. '
        + 'There is no need to poll for its response.'),
      result(3, 'Message sent to "child-1".'),
      result(4, 'You have 2 active subagent(s):\n[{"role":"Notes Reviewer","type":"self","conversationId":"child-1","state":"idle"},'
        + '{"role":"Test Runner","type":"self","conversationId":"child-2","state":"running"}]'),
      result(5, 'Successfully killed 1 subagent(s) and their descendants.\nKilled roles: Notes Reviewer'),
      result(6, 'Tool is running as a background task with task id: s/task-4\nTask Description: Review in parallel', 'RUNNING'),
      replyStep(7, { content: 'Delegated.' }),
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(summarize(messages)[1].tools).toEqual([
      { hasDiff: false, input: expect.objectContaining({ message: 'Review notes.md', target: 'Notes Reviewer' }), name: 'spawn_agent',
        // agy's launch report carries only ids, local paths and instructions to the model.
        result: undefined, status: 'completed' },
      // The recipient is a conversation id, and the confirmation only repeats it.
      { hasDiff: false, input: { Message: 'Also check todo.md', Recipient: 'child-1', message: 'Also check todo.md' }, name: 'send_message',
        result: undefined, status: 'completed' },
      { hasDiff: false, input: { Action: 'list' }, name: 'list_agents',
        result: 'Notes Reviewer (idle)\nTest Runner (running)', status: 'completed' },
      { hasDiff: false, input: { Action: 'kill_all' }, name: 'close_agent', result: expect.stringContaining('Killed roles'), status: 'completed' },
      // Without a matching database result, JSONL retains only the workflow launch.
      { hasDiff: false, input: expect.objectContaining({ code: 'await agent("Review")', language: 'Python', title: 'Review in parallel' }),
        name: 'Workflow', result: expect.stringContaining('background task'), status: 'completed' },
    ]);
  });

  it('pairs ask_question answers with their questions', async () => {
    const args = { questions: [
      { is_multi_select: false, options: ['Red', 'Green'], question: 'Color?' },
      { is_multi_select: true, options: ['Apple', 'Cherry'], question: 'Fruit?' },
      { is_multi_select: false, options: ['Yes', 'No'], question: 'Skip me?' },
    ] };
    await installSteps([
      userStep(0, 'Ask me.'),
      replyStep(1, { tool_calls: [{ args, name: 'ask_question' }] }),
      { content: 'Created At: 2026-01-01T00:00:02+00:00\nCompleted At: 2026-01-01T00:00:03+00:00\nA1: Green, my own\nsecond line\nA2: Apple, Cherry',
        created_at: '2026-01-01T00:00:03Z', source: 'MODEL', status: 'DONE', step_index: 2, type: 'GENERIC' },
    ]);

    const messages = await loadAntigravityHistory(storeRoot, SESSION_ID);

    expect(messages[1].toolCalls?.[0].resolvedAnswers).toEqual({ 'Color?': 'Green, my own\nsecond line', 'Fruit?': 'Apple, Cherry' });
  });

  it('restores the sender of a message from another session', async () => {
    await installSteps([
      userStep(0, encodeSessionMessage({ from: 'Sender & reviewer', sessionId: 'sender-id', text: 'Please review.' })),
      replyStep(1, { content: 'Reviewed.' }),
    ]);
    const [prompt] = await loadAntigravityHistory(storeRoot, SESSION_ID);
    expect(prompt.sessionMessage).toEqual({ from: 'Sender & reviewer', sessionId: 'sender-id' });
    expect(extractUserDisplayContent(prompt.content)).toBe('Please review.');
  });

  it('returns no messages for a session without a transcript', async () => {
    await expect(loadAntigravityHistory(storeRoot, 'session-unknown')).resolves.toEqual([]);
  });
});
