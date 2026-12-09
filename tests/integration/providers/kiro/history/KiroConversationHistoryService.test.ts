import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { testTime } from '@test/helpers/testClock';

import { TOOL_BASH } from '@/core/tools/toolNames';
import { KiroConversationHistoryService } from '@/providers/kiro/history/KiroConversationHistoryService';

const SESSION_ID = 'sess_4b4547cf-419f-418c-bbca-8afff66f6cd7';

/** One `messages.jsonl` line, shaped as kiro-cli 3.9.0 writes it. */
function entry(id: string, seconds: number, payload: Record<string, unknown>): string {
  return JSON.stringify({ id, timestamp: testTime({ seconds }), payload });
}

/** A completed turn as kiro-cli 3.9.0 recorded it: reasoning, a reply, a shell call and its result. */
function completedTurn(): string[] {
  return [
    entry('snapshot-1', 0, { type: 'agent_note', content: '<session_context>hidden</session_context>' }),
    entry('user-1', 0, { type: 'user', content: 'What does "War rig" mean?', documents: [], images: [] }),
    entry('turn-1-turn-start', 1, { type: 'turn_start', turnId: 'turn-1' }),
    entry('reason-1-say', 2, { type: 'assistant', operationType: 'Reasoning', content: 'Searching the notes first.', turnId: 'turn-1' }),
    entry('say-1-say', 3, { type: 'assistant', operationType: 'Say', content: 'I will check your notes.', turnId: 'turn-1' }),
    entry('tool-1-call', 4, {
      type: 'tool_call', toolCallId: 'tool-1', toolName: 'execute_bash', status: 'pending', turnId: 'turn-1',
      args: { command: 'grep -ril "war rig" .', description: 'Search notes' },
    }),
    entry('tool-1-pending', 4, { type: 'pending_interaction', interactionType: 'tool_approval', toolCallId: 'run_command_tool-1' }),
    entry('tool-1-resolved', 4, { type: 'interaction_resolved', toolCallId: 'run_command_tool-1', selectedOption: 'accept' }),
    // kiro-cli keeps encrypted reasoning as a bare ellipsis.
    entry('reason-2-say', 5, { type: 'assistant', operationType: 'Reasoning', content: '...', reasoningSignature: 'sig', turnId: 'turn-1' }),
    entry('tool-1-result', 6, {
      type: 'tool_result', toolCallId: 'tool-1', content: 'Output:\n./Gas Town.md', success: true, status: 'completed', turnId: 'turn-1',
    }),
    entry('say-2-say', 7, { type: 'assistant', operationType: 'Say', content: 'A War rig is a long-running workflow.', turnId: 'turn-1' }),
    entry('turn-1-usage', 8, { type: 'usage_summary', elapsedTime: 8000, status: 'success', turnId: 'turn-1' }),
    entry('turn-1-turn-end', 8, { type: 'turn_end', stopReason: 'end_turn', turnId: 'turn-1' }),
    entry('session-metadata-1', 8, { type: 'session_metadata' }),
  ];
}

describe('KiroConversationHistoryService', () => {
  let home: string;
  let transcriptPath: string;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'kiro-history-'));
    // kiro-cli groups sessions under a per-workspace folder; only the session id identifies one.
    const sessionDirectory = path.join(home, '.kiro', 'sessions', '70008105ec157d7f', SESSION_ID);
    await fs.mkdir(sessionDirectory, { recursive: true });
    transcriptPath = path.join(sessionDirectory, 'messages.jsonl');
  });

  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });

  const reopen = (sessionId: string | null = SESSION_ID) => new KiroConversationHistoryService().hydrateConversationHistory(
    { sessionId, messages: [], providerState: { model: 'auto' } },
    null,
    { environment: { HOME: home } },
  );

  it('restores a reopened conversation from the transcript kiro-cli saved', async () => {
    await fs.writeFile(transcriptPath, `${completedTurn().join('\n')}\n`, 'utf8');

    const { messages } = await reopen();

    expect(messages?.map(message => [message.role, message.content])).toEqual([
      ['user', 'What does "War rig" mean?'],
      ['assistant', 'I will check your notes.\n\nA War rig is a long-running workflow.'],
    ]);
    const [user, assistant] = messages!;
    expect(user.timestamp).toBe(Date.parse(testTime()));
    expect(assistant.contentBlocks).toEqual([
      { type: 'thinking', content: 'Searching the notes first.' },
      { type: 'text', content: 'I will check your notes.' },
      { type: 'tool_use', toolId: 'tool-1' },
      { type: 'text', content: 'A War rig is a long-running workflow.' },
    ]);
    expect(assistant.toolCalls).toEqual([{
      id: 'tool-1',
      name: TOOL_BASH,
      input: { command: 'grep -ril "war rig" .', description: 'Search notes' },
      status: 'completed',
      result: 'Output:\n./Gas Town.md',
    }]);
    expect(assistant).toMatchObject({
      turnId: 'turn-1',
      durationSeconds: 8,
      completedAt: Date.parse(testTime({ seconds: 8 })),
    });
    expect(assistant.isInterrupt).toBeUndefined();
  });

  it('marks failed and denied tools, and a cancelled turn, as they ended', async () => {
    await fs.writeFile(transcriptPath, [
      entry('user-1', 0, { type: 'user', content: 'Delete the drafts', documents: [], images: [] }),
      entry('tool-1-call', 1, { type: 'tool_call', toolCallId: 'tool-1', toolName: 'execute_bash', args: { command: 'false' }, turnId: 'turn-1' }),
      entry('tool-1-result', 2, { type: 'tool_result', toolCallId: 'tool-1', content: 'exit 1', success: false, status: 'failed' }),
      entry('tool-2-call', 3, { type: 'tool_call', toolCallId: 'tool-2', toolName: 'execute_bash', args: { command: 'rm x' }, turnId: 'turn-1' }),
      entry('tool-2-result', 4, { type: 'tool_result', toolCallId: 'tool-2', content: 'Denied', success: false, status: 'denied' }),
      entry('tool-3-call', 5, { type: 'tool_call', toolCallId: 'tool-3', toolName: 'execute_bash', args: { command: 'sleep 9' }, turnId: 'turn-1' }),
      entry('turn-1-turn-end', 6, { type: 'turn_end', stopReason: 'cancelled', turnId: 'turn-1' }),
    ].join('\n'), 'utf8');

    const assistant = (await reopen()).messages?.[1];

    expect(assistant?.toolCalls?.map(tool => [tool.id, tool.status])).toEqual([
      ['tool-1', 'error'],
      ['tool-2', 'blocked'],
      // A turn stopped while a tool ran never records its result.
      ['tool-3', 'error'],
    ]);
    expect(assistant?.isInterrupt).toBe(true);
  });

  it('starts a new assistant reply for each user prompt, including a prompt sent mid-turn', async () => {
    await fs.writeFile(transcriptPath, [
      entry('user-1', 0, { type: 'user', content: 'First', documents: [], images: [] }),
      entry('say-1-say', 1, { type: 'assistant', operationType: 'Say', content: 'One', turnId: 'turn-1' }),
      entry('user-2', 2, { type: 'user', content: 'Also this', source: 'steer', documents: [], images: [] }),
      entry('say-2-say', 3, { type: 'assistant', operationType: 'Say', content: 'Two', turnId: 'turn-1' }),
      'not json',
      entry('user-3', 4, { type: 'user', content: 'Second', documents: [], images: [] }),
    ].join('\n'), 'utf8');

    const { messages } = await reopen();

    expect(messages?.map(message => [message.role, message.content])).toEqual([
      ['user', 'First'], ['assistant', 'One'],
      ['user', 'Also this'], ['assistant', 'Two'],
      ['user', 'Second'],
    ]);
  });

  it('keeps stored messages when kiro-cli has no transcript for the session', async () => {
    const stored = { id: 'local', role: 'user' as const, content: 'kept', timestamp: Date.parse(testTime()) };
    const service = new KiroConversationHistoryService();
    const context = { environment: { HOME: home } };

    const missing = await service.hydrateConversationHistory(
      { sessionId: 'sess_missing', messages: [stored], providerState: {} }, null, context,
    );
    // A session id must name a folder inside the store, never a path out of it.
    const escaping = await service.hydrateConversationHistory(
      { sessionId: `../70008105ec157d7f/${SESSION_ID}`, messages: [stored], providerState: {} }, null, context,
    );
    await fs.writeFile(transcriptPath, completedTurn().join('\n'), 'utf8');
    const unbound = await service.hydrateConversationHistory(
      { sessionId: null, messages: [stored], providerState: {} }, null, context,
    );

    expect(missing.messages).toEqual([stored]);
    expect(escaping.messages).toEqual([stored]);
    expect(unbound.messages).toEqual([stored]);
    expect((await reopen()).messages).toHaveLength(2);
  });
});
