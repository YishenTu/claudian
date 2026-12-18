import * as fsPromises from 'node:fs/promises';

import { testClock, testDate } from '@test/helpers/testClock';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MockInstance } from 'vitest';
import { zstdCompressSync } from 'zlib';

import { getInstallationKey } from '@/core/device/InstallationKey';
import type { ChatMessage, Conversation } from '@/core/types';
import { CodexConversationHistoryService } from '@/providers/codex/history/CodexConversationHistoryService';
import { findCodexSessionFileAsync, parseCodexSessionTurns, readCodexSessionRecords } from '@/providers/codex/history/CodexHistoryStore';
import { type CodexPreviousSegment, getCodexState } from '@/providers/codex/types';


describe('CodexConversationHistoryService', () => {
  let homeDirSpy: MockInstance<(...args: []) => string>;
  let tempHome: string;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claudian-codex-home-'));
    homeDirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tempHome);
  });

  afterEach(() => {
    homeDirSpy.mockRestore();
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it('hydrates a direct session file under the default root and skips only malformed JSONL lines', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'thread.jsonl');
    fs.writeFileSync(file, '');
    expect(await readCodexSessionRecords(file)).toEqual([]);
    const records = [
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Recovered answer' }] } },
    ].map((record, seconds) => JSON.stringify({ timestamp: testDate({ seconds }).toISOString(), ...record }));
    const content = [records[0], '{"type":"response_item","payload":', records[1]].join('\n');
    fs.writeFileSync(file, content);
    const fromString = parseCodexSessionTurns(content).flatMap(turn => turn.messages);
    const result = await new CodexConversationHistoryService().hydrateConversationHistory({
      sessionId: 'thread', providerState: { threadId: 'thread' }, messages: [],
    }, null);
    expect(result.messages).toEqual(fromString);
    expect(result.messages?.map(message => [message.role, message.content])).toEqual([
      ['user', 'Continue'], ['assistant', 'Recovered answer'],
    ]);
    expect(result.providerState).toMatchObject({ sessionFilePath: file });
    expect(await findCodexSessionFileAsync('thread')).toBe(file);
  });

  it('reads only the retained prefix of a reverted rollout after reload and model recovery', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const threadId = '11111111-1111-7111-8111-111111111111';
    const generation = '22222222-2222-7222-8222-222222222222';
    const original = path.join(root, `rollout-old-${threadId}.jsonl`);
    const replaced = path.join(root, `rollout-new-${threadId}_${generation}.jsonl`);
    const records = [
      { type: 'session_meta', payload: { id: threadId } },
      { type: 'turn_context', payload: { turn_id: 'kept-turn', model: 'kept-model' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Keep this' }] } },
      { type: 'turn_context', payload: { turn_id: 'removed-turn', model: 'removed-model' } },
    ].map((record, ordinal) => JSON.stringify({ ordinal, ...record }) + '\n');
    fs.writeFileSync(original, records.join(''));
    fs.writeFileSync(replaced, JSON.stringify({ ordinal: 3, type: 'session_meta', payload: {
      id: threadId, history_base: { thread_id: threadId, end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(records.slice(0, 3).join('')) },
    } }));
    const service = new CodexConversationHistoryService();
    const conversation = { sessionId: threadId, providerState: { threadId, sessionFilePath: replaced }, messages: [] };
    expect((await service.hydrateConversationHistory(conversation, null)).messages?.map(message => message.content)).toEqual(['Keep this']);
    expect(await service.recoverConversationModelSelection(conversation, null)).toContain('kept-model');

    // Without the rollout it continues, the rewound thread's history is unknown, and so is its model.
    const moved = path.join(tempHome, 'moved.jsonl');
    const header = fs.readFileSync(replaced, 'utf8');
    fs.renameSync(original, moved);
    fs.writeFileSync(replaced, `${header}\n${JSON.stringify({ type: 'turn_context', payload: { turn_id: 'later-turn', model: 'later-model' } })}`);
    await expect(service.hydrateConversationHistory(conversation, null)).rejects.toThrow('Cannot resolve Codex rollout ancestry');
    expect(await service.recoverConversationModelSelection(conversation, null)).toBeNull();
    fs.renameSync(moved, original);

    // A first-turn rewind has no base. The old rollout can survive in the archive.
    const archive = path.join(tempHome, '.codex', 'archived_sessions');
    fs.mkdirSync(archive);
    fs.renameSync(original, path.join(archive, path.basename(original)));
    fs.writeFileSync(replaced, JSON.stringify({ ordinal: 0, type: 'session_meta', payload: { id: threadId } }));
    expect(await service.recoverConversationModelSelection(conversation, null)).toBeNull();
    const retired = await service.hydrateConversationHistory({
      sessionId: null, messages: [], providerState: { previousSegments: [{ threadId, sessionFilePath: replaced }] },
    }, null);
    expect(retired.messages).toEqual([]);
  });

  describe('a fork whose rollout references its inherited prefix', () => {
    const parentId = '11111111-1111-7111-8111-111111111111';
    const childId = '22222222-2222-7222-8222-222222222222';
    const grandchildId = '33333333-3333-7333-8333-333333333333';
    const parentFile = `rollout-parent-${parentId}.jsonl`;
    let root: string;

    const serialize = (records: object[]) => records.map(record => JSON.stringify({ timestamp: testDate().toISOString(), ...record }) + '\n').join('');
    const turn = (id: string, threadId: string, outputTokens: number) => serialize([
      { type: 'event_msg', payload: { type: 'task_started', turn_id: `turn-${id}` } },
      { type: 'turn_context', payload: { turn_id: `turn-${id}`, model: `model-${id}` } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Ask ${id}` }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Reply ${id}` }] } },
      { type: 'token_usage_record', payload: { thread_id: threadId, turn_id: `turn-${id}`, turn_token_usage: { output_tokens: outputTokens } } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: `turn-${id}`, duration_ms: 1000 } },
    ]);
    // Codex 0.179 names the thread it forked and, separately, the rollout and byte offset that end the prefix.
    const forkHeader = (id: string, sourceId: string, prefix: string) => serialize([{ type: 'session_meta', payload: {
      id, forked_from_id: sourceId, history_mode: 'paginated', history_base: { thread_id: sourceId, end_byte_offset: Buffer.byteLength(prefix) },
    } }]);
    const bound = (threadId: string, name: string) => ({
      sessionId: threadId,
      providerState: { threadId, sessionFilePath: path.join(root, name), transcriptRootPath: root },
      messages: [],
    });
    const contents = async (input: Parameters<CodexConversationHistoryService['hydrateConversationHistory']>[0]) => (
      (await new CodexConversationHistoryService().hydrateConversationHistory(input, null)).messages?.map(message => message.content)
    );
    const child = () => bound(childId, `rollout-child-${childId}.jsonl`);
    const grandchild = () => bound(grandchildId, `rollout-grandchild-${grandchildId}.jsonl`);

    beforeEach(() => {
      root = path.join(tempHome, '.codex', 'sessions');
      fs.mkdirSync(root, { recursive: true });
      const parentPrefix = serialize([{ type: 'session_meta', payload: { id: parentId } }]) + turn('a', parentId, 10);
      const childRollout = forkHeader(childId, parentId, parentPrefix) + turn('c', childId, 30);
      fs.writeFileSync(path.join(root, parentFile), parentPrefix + turn('b', parentId, 20));
      fs.writeFileSync(child().providerState.sessionFilePath, childRollout + turn('d', childId, 40));
      fs.writeFileSync(grandchild().providerState.sessionFilePath, forkHeader(grandchildId, childId, childRollout));
    });

    it.each(['in place', 'archived'])('reloads the inherited turns but none after the fork point with its source %s', async location => {
      if (location === 'archived') {
        const archive = path.join(tempHome, '.codex', 'archived_sessions');
        fs.mkdirSync(archive);
        fs.renameSync(path.join(root, parentFile), path.join(archive, parentFile));
      }
      expect(await contents(child())).toEqual(['Ask a', 'Reply a', 'Ask c', 'Reply c', 'Ask d', 'Reply d']);
      expect(await contents(grandchild())).toEqual(['Ask a', 'Reply a', 'Ask c', 'Reply c']);
    });

    it('forks again at an inherited turn from the thread that shows it', async () => {
      const service = new CodexConversationHistoryService();
      const state = await service.buildForkProviderState(grandchildId, 'turn-a', grandchild().providerState);
      // The parent may since have been rewound past the turn; the child keeps it.
      expect(state).toMatchObject({ forkSource: { sessionId: grandchildId, resumeAt: 'turn-a' } });
      expect(await contents({ sessionId: null, providerState: state, messages: [] })).toEqual(['Ask a', 'Reply a']);
      await expect(service.buildForkProviderState(childId, 'turn-b', child().providerState))
        .rejects.toThrow('Fork checkpoint not found');
    });

    it('recovers the model from its own turns, then from the inherited ones', async () => {
      const service = new CodexConversationHistoryService();
      expect(await service.recoverConversationModelSelection(child(), null)).toContain('model-d');
      expect(await service.recoverConversationModelSelection({ ...child(), resumeAtMessageId: 'turn-a' }, null)).toContain('model-a');
      expect(await service.recoverConversationModelSelection(grandchild(), null)).toContain('model-c');
    });

    it('keeps the turn statistics of inherited and own replies', async () => {
      const { messages } = await new CodexConversationHistoryService().hydrateConversationHistory(child(), null);
      expect(messages?.filter(message => message.role === 'assistant').map(message => message.turnStats?.outputTokens)).toEqual([10, 30, 40]);
    });

    it('still reads its own turns when the rollout it continues is gone', async () => {
      fs.unlinkSync(path.join(root, parentFile));
      const service = new CodexConversationHistoryService();
      expect(await contents(child())).toEqual(['Ask c', 'Reply c', 'Ask d', 'Reply d']);
      expect(await contents(grandchild())).toEqual(['Ask c', 'Reply c']);
      expect(await service.recoverConversationModelSelection({ ...child(), resumeAtMessageId: 'turn-c' }, null)).toContain('model-c');
      await expect(service.buildForkProviderState(childId, 'turn-a', child().providerState)).rejects.toThrow('Fork checkpoint not found');
    });
  });

  it('preserves visible history around native file-backed image references', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'image-thread.jsonl');
    // Codex 0.166 uploads prepared images and persists file_id instead of image_url.
    const records = [
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'image-turn' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'Describe this image.' }, { type: 'input_image', file_id: 'file-placeholder' },
      ] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Visible answer.' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'file-steering-placeholder' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Continuation.' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'image-turn' } },
    ];
    fs.writeFileSync(file, records.map((record, seconds) => JSON.stringify({ timestamp: testDate({ seconds }).toISOString(), ...record })).join('\n'));
    const result = await new CodexConversationHistoryService().hydrateConversationHistory({
      sessionId: 'image-thread', providerState: { threadId: 'image-thread', sessionFilePath: file }, messages: [],
    }, null);
    expect(result.messages?.map(message => [message.role, message.content])).toEqual([
      ['user', 'Describe this image.'], ['assistant', 'Visible answer.\n\nContinuation.'],
    ]);
    expect(result.messages?.flatMap(message => message.images ?? [])).toEqual([]);
  });

  it('hydrates every attempt of a recovered fork checkpoint and excludes later turns', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'recovered-thread.jsonl');
    // recover_turn_if_idle restarts sampling with the already persisted turn ID.
    const records = [
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'recovered-turn' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Finish this task.' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Before suspension.' }] } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'recovered-turn' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Recovered answer.' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'recovered-turn' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'later-turn' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Later question.' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Later answer.' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'later-turn' } },
    ];
    fs.writeFileSync(file, records.map((record, seconds) => JSON.stringify({ timestamp: testDate({ seconds }).toISOString(), ...record })).join('\n'));
    const result = await new CodexConversationHistoryService().hydrateConversationHistory({
      sessionId: null, messages: [], providerState: {
        forkSource: { sessionId: 'recovered-thread', resumeAt: 'recovered-turn' },
        forkSourceSessionFilePath: file, forkSourceTranscriptRootPath: root,
      },
    }, null);
    expect(result.messages?.map(message => message.content)).toEqual([
      'Finish this task.', 'Before suspension.', 'Recovered answer.',
    ]);
  });

  it('continues transcript discovery in a readable sibling after a directory fails', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    const readable = path.join(root, 'readable');
    const denied = path.join(root, 'denied');
    fs.mkdirSync(readable, { recursive: true });
    fs.mkdirSync(denied);
    const file = path.join(readable, 'rollout-thread.jsonl');
    fs.writeFileSync(file, '');
    const visited: string[] = [];
    const result = await findCodexSessionFileAsync('thread', root, 10_000, {
      readDirectory: async directory => {
        visited.push(directory);
        if (directory === denied) throw Object.assign(new Error('Denied'), { code: 'EACCES' });
        const entries = await fsPromises.readdir(directory, { withFileTypes: true });
        return directory === root ? entries.sort((a, b) => b.name.localeCompare(a.name)) : entries;
      },
    });
    expect(visited).toEqual([root, denied, readable]);
    expect(result).toBe(file);
  });

  it.each(['file://vault/path', 'file:///vault/100%notes'])(
    'preserves replay around a failed command with unsupported directory URL %s', async workdir => {
      const sessions = path.join(tempHome, '.codex', 'sessions');
      fs.mkdirSync(sessions, { recursive: true });
      const sessionFilePath = path.join(sessions, 'rollout-thread.jsonl');
      const records = [
        { type: 'session_meta', payload: { id: 'thread' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect the vault' }] } },
        { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'bad-directory', arguments: JSON.stringify({ cmd: 'pwd', workdir }) } },
        { type: 'response_item', payload: { type: 'function_call_output', call_id: 'bad-directory', output: 'Error: Cannot run command: working directory does not exist' } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The requested directory was unavailable.' }] } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
      ];
      fs.writeFileSync(sessionFilePath, records.map((record, seconds) => JSON.stringify({
        timestamp: testDate({ seconds }).toISOString(), ...record,
      })).join('\n'));

      const conversation: Conversation = {
        id: 'conversation', sessionId: 'thread', messages: [],
        providerId: 'codex', title: 'Imported conversation',
        createdAt: testDate().getTime(), lastActivityAt: testDate({ seconds: 6 }).getTime(),
        providerState: { threadId: 'thread', sessionFilePath, transcriptRootPath: sessions },
      };
      const result = await new CodexConversationHistoryService().hydrateConversationHistory(conversation, null);

      expect(result.messages?.map(message => message.content)).toEqual(expect.arrayContaining([
        'Inspect the vault', 'The requested directory was unavailable.',
      ]));
      expect(result.messages?.flatMap(message => message.toolCalls ?? [])).toContainEqual(expect.objectContaining({
        id: 'bad-directory', name: 'Bash', result: 'Error: Cannot run command: working directory does not exist',
      }));
    },
  );

  it.each(['normal', 'pending fork', 'established fork'].flatMap(mode =>
    ['raw first', 'raw later', 'native only'].map(events => ({ mode, events })),
  ))('hydrates separate child runs from $mode history with $events events', async ({ mode, events }) => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const record = (type: string, payload: Record<string, unknown>, seconds: number) => JSON.stringify({ type, payload, timestamp: testDate({ seconds }).toISOString() });
    const parentPath = path.join(root, 'rollout-parent.jsonl');
    const followup = record('response_item', { type: 'function_call', call_id: 'followup', name: 'followup_task', namespace: 'collaboration', arguments: '{"target":"helper","message":"Run date"}' }, 6);
    fs.writeFileSync(parentPath, [
      record('event_msg', { type: 'task_started', turn_id: 'parent-turn' }, 0),
      record('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'spawn', kind: 'started', agent_thread_id: 'child', agent_path: '/root/helper' } }, 1),
      record('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'running-message', kind: 'interacted', agent_thread_id: 'child', agent_path: '/root/helper' } }, 2),
      record('event_msg', { type: 'task_complete', turn_id: 'parent-turn' }, 2),
      record('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'done', kind: 'completed', agent_thread_id: 'child', agent_path: '/root/helper' } }, 5),
      record('event_msg', { type: 'task_started', turn_id: 'earlier-idle-turn' }, 5.1),
      record('event_msg', { type: 'item_completed', turn_id: 'earlier-idle-turn', item: { type: 'SubAgentActivity', id: 'earlier-idle-message', kind: 'interacted', agent_thread_id: 'child', agent_path: '/root/helper' } }, 5.2),
      record('event_msg', { type: 'task_complete', turn_id: 'earlier-idle-turn' }, 5.3),
      record('event_msg', { type: 'task_started', turn_id: 'later-parent-turn' }, 6),
      ...(events === 'raw first' ? [followup] : []),
      record('event_msg', { type: 'item_completed', turn_id: 'later-parent-turn', item: { type: 'SubAgentActivity', id: 'followup', kind: 'interacted', agent_thread_id: 'child', agent_path: '/root/helper' } }, 6),
      ...(events === 'raw later' ? [followup] : []),
      record('event_msg', { type: 'item_completed', turn_id: 'later-parent-turn', item: { type: 'SubAgentActivity', id: 'same-turn-message', kind: 'interacted', agent_thread_id: 'child', agent_path: '/root/helper' } }, 7),
      record('event_msg', { type: 'task_complete', turn_id: 'later-parent-turn' }, 7),
      record('event_msg', { type: 'task_started', turn_id: 'steering-parent-turn' }, 8),
      record('event_msg', { type: 'item_completed', turn_id: 'steering-parent-turn', item: { type: 'SubAgentActivity', id: 'followup-running-message', kind: 'interacted', agent_thread_id: 'child', agent_path: '/root/helper' } }, 8),
      record('event_msg', { type: 'item_completed', turn_id: 'later-parent-turn', item: { type: 'SubAgentActivity', id: 'done-2', kind: 'completed', agent_thread_id: 'child', agent_path: '/root/helper' } }, 9),
      record('event_msg', { type: 'task_complete', turn_id: 'steering-parent-turn' }, 10),
      record('event_msg', { type: 'task_started', turn_id: 'idle-parent-turn' }, 11),
      ...(events === 'native only' ? [] : [record('response_item', { type: 'function_call', call_id: 'idle-message', name: 'send_message', arguments: '{"target":"helper","message":"Thanks"}' }, 12)]),
      record('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'idle-message', kind: 'interacted', agent_thread_id: 'child', agent_path: '/root/helper' } }, 12),
      record('event_msg', { type: 'task_complete', turn_id: 'idle-parent-turn' }, 13),
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'rollout-child.jsonl'), [
      record('session_meta', { id: 'child', source: { subagent: { thread_spawn: { agent_nickname: 'Bohr', parent_thread_id: 'parent' } } } }, 1),
      record('session_meta', { id: 'parent', source: 'vscode' }, 0),
      record('response_item', { type: 'function_call', call_id: 'inherited-tool', name: 'parent_only', arguments: '{}' }, 0),
      record('turn_context', { model: 'child-model', effort: 'high' }, 2),
      record('event_msg', { type: 'task_started', turn_id: 'child-turn' }, 2),
      record('response_item', { type: 'custom_tool_call', call_id: 'clock-call', name: 'exec', input: 'const t = await tools.clock__curr_time({}); text(t.current_time);' }, 3),
      record('response_item', { type: 'custom_tool_call_output', call_id: 'clock-call', output: [{ type: 'input_text', text: 'Clock result' }] }, 3),
      record('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Ready.' }] }, 3),
      record('event_msg', { type: 'task_complete', turn_id: 'child-turn' }, 4),
      record('event_msg', { type: 'task_started', turn_id: 'later-child-turn' }, 7),
      record('response_item', { type: 'custom_tool_call', call_id: 'date-call', name: 'exec', input: 'text(await tools.exec_command({cmd: "date"}));' }, 7),
      record('response_item', { type: 'custom_tool_call_output', call_id: 'date-call', output: 'Date result' }, 8),
      record('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Future answer.' }] }, 8),
    ].join('\n'));
    const forkPath = path.join(root, 'rollout-fork.jsonl');
    fs.writeFileSync(forkPath, '');
    const source = { forkSource: { sessionId: 'parent', resumeAt: 'parent-turn' }, forkSourceSessionFilePath: parentPath, forkSourceTranscriptRootPath: root };
    const providerState = mode === 'normal' ? { threadId: 'parent', sessionFilePath: parentPath, transcriptRootPath: root }
      : mode === 'pending fork' ? source : { ...source, threadId: 'fork', sessionFilePath: forkPath, transcriptRootPath: root };
    const openStream = vi.spyOn(fs, 'createReadStream');
    try {
      const result = await new CodexConversationHistoryService().hydrateConversationHistory({
        sessionId: mode === 'pending fork' ? null : mode === 'normal' ? 'parent' : 'fork', providerState, messages: [],
      }, null);
      expect(openStream.mock.calls.filter(([file]) => file === parentPath)).toHaveLength(1);
      const cards = result.messages!.flatMap(message => message.toolCalls ?? []).filter(tool => tool.subagent);
      expect(cards).toHaveLength(mode === 'normal' ? 2 : 1);
      const owner = result.messages!.find(message => message.toolCalls?.some(tool => tool.id === 'followup'));
      expect(owner?.timestamp).toBe(mode === 'normal' ? testDate({ seconds: 6 }).getTime() : undefined);
      const tools = result.messages!.flatMap(message => message.toolCalls ?? []);
      expect(tools.filter(tool => tool.id === 'idle-message')).toHaveLength(mode === 'normal' ? 1 : 0);
      expect(tools.find(tool => tool.id === 'idle-message')?.subagent).toBeUndefined();
      expect(tools.find(tool => tool.id === 'earlier-idle-message')?.subagent).toBeUndefined();
      expect(tools.find(tool => tool.id === 'same-turn-message')?.subagent).toBeUndefined();
      expect(tools.find(tool => tool.id === 'running-message')?.subagent).toBeUndefined();
      expect(tools.find(tool => tool.id === 'followup-running-message')?.subagent).toBeUndefined();
      const laterCards = mode === 'normal' ? [{ id: 'followup', status: 'completed', startedAt: testDate({ seconds: 6 }).getTime(), completedAt: testDate({ seconds: 9 }).getTime(), prompt: events === 'native only' ? '' : 'Run date', result: 'Future answer.', toolCalls: [{ id: 'date-call' }] }] : [];
      expect(cards.slice(1).map(tool => tool.subagent)).toMatchObject(laterCards);
      expect(cards[0].subagent).toMatchObject({
        status: 'completed', completedAt: testDate({ seconds: 5 }).getTime(), result: 'Ready.', description: 'Bohr (child-model, high)',
        toolCalls: [expect.objectContaining({ id: 'clock-call', status: 'completed', result: expect.stringContaining('Clock result') })],
      });
    } finally { openStream.mockRestore(); }
  });

  it('hydrates history by resolving the transcript path from thread id', async () => {
    const threadId = 'thread-123';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Summarize this file.' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Here is the summary.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-1',
      providerId: 'codex',
      title: 'Codex Transcript',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: { threadId },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    conversation.messages = [{ id: 'local', role: 'assistant', content: 'Local placeholder', timestamp: testDate().getTime() }];
    const before = structuredClone(conversation);
    const first = await service.hydrateConversationHistory(conversation, null);
    expect(conversation).toEqual(before);
    expect(await service.hydrateConversationHistory(conversation, null)).toEqual(first);
    Object.assign(conversation, first);

    expect(conversation.messages).toHaveLength(2);
    expect(conversation.messages[0]).toMatchObject({
      role: 'user',
      content: 'Summarize this file.',
    });
    expect(conversation.messages[1]).toMatchObject({
      role: 'assistant',
      content: 'Here is the summary.',
    });
    expect((conversation.providerState as Record<string, unknown>).sessionFilePath).toBe(transcriptPath);
  });

  it('recovers the last Codex model from turn context without catalog validation', async () => {
    const transcriptPath = path.join(tempHome, 'historical-model.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      ].join('\n'),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'historical-model',
      providerId: 'codex',
      title: 'Historical model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: 'thread-1',
      providerState: { sessionFilePath: transcriptPath, threadId: 'thread-1' },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBe('openai-codex/gpt-5.5');
  });

  it('stops model recovery at a checkpoint without reading the remaining transcript', async () => {
    const transcriptPath = path.join(tempHome, 'large-model.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5', turn_id: 'checkpoint' } })
      + '\n' + (JSON.stringify({ type: 'irrelevant', payload: 'x'.repeat(1024) }) + '\n').repeat(2048));
    const streams: fs.ReadStream[] = [];
    const create = fs.createReadStream;
    const spy = vi.spyOn(fs, 'createReadStream').mockImplementation((...args) => {
      const stream = create(...args); streams.push(stream); return stream;
    });
    try {
      const result = await new CodexConversationHistoryService().recoverConversationModelSelection({
        sessionId: 'thread', resumeAtMessageId: 'checkpoint', providerState: { sessionFilePath: transcriptPath, threadId: 'thread' }, messages: [],
      }, null);
      expect(result).toBe('openai-codex/gpt-5.5');
      expect(streams).toHaveLength(1);
      expect(streams[0].bytesRead).toBeLessThan(256 * 1024);
      expect(streams[0].destroyed).toBe(true);
    } finally { spy.mockRestore(); }
  });

  describe('model recovery without a checkpoint', () => {
    const context = (payload: Record<string, unknown>) => JSON.stringify({ type: 'turn_context', payload });
    const filler = (kilobytes: number) => Array.from({ length: kilobytes }, (_, index) =>
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: `filler-${index}`, output: 'x'.repeat(1000) } }))
      .join('\n');
    const recover = (sessionFilePath: string) => new CodexConversationHistoryService().recoverConversationModelSelection({
      sessionId: 'thread', providerState: { sessionFilePath, threadId: 'thread' }, messages: [],
    }, null);

    // Uncompressed rollouts are read from their end; compressed ones stream forward. Both must agree.
    it.each([
      ['the newest model', [context({ model: 'older' }), context({ model: 'newer' })].join('\n'), 'newer'],
      ['a model past newer contexts without one', [context({ model: 'older' }), context({ model: '  ' }), context({})].join('\n'), 'older'],
      ['a model before a partially appended record', `${context({ model: 'older' })}\n${context({ model: 'newer' }).slice(0, -4)}`, 'older'],
      ['a model past records that only mention turn contexts', [context({ model: 'older' }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: context({ model: 'quoted' }) }] } }),
      ].join('\n'), 'older'],
      ['a model from records with spacing between keys', '{ "type" : "turn_context" , "payload" : { "model" : "spaced" } }', 'spaced'],
      ['a model far from the end', `${context({ model: 'older' })}\n${filler(300)}`, 'older'],
      ['a model beyond the bounded tail search', `${context({ model: 'older' })}\n${filler(9 * 1024)}`, 'older'],
      ['no model without turn contexts', filler(4), null],
      ['no model from an empty rollout', '', null],
    ])('recovers %s', async (_case, content, model) => {
      const plain = path.join(tempHome, 'rollout-thread.jsonl');
      fs.writeFileSync(plain, content);
      const compressed = path.join(tempHome, 'rollout-thread.jsonl.zst');
      fs.writeFileSync(compressed, zstdCompressSync(Buffer.from(content)));
      const expected = model ? `openai-codex/${model}` : null;

      await expect(recover(plain)).resolves.toBe(expected);
      await expect(recover(compressed)).resolves.toBe(expected);
    });

    it('reads only the end of an uncompressed rollout', async () => {
      const transcriptPath = path.join(tempHome, 'rollout-thread.jsonl');
      fs.writeFileSync(transcriptPath, `${filler(4 * 1024)}\n${context({ model: 'gpt-5.5' })}\n`);
      const streams = vi.spyOn(fs, 'createReadStream');
      let bytesRead = 0;
      const openFile = fsPromises.open;
      const open = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
        const handle = await openFile(...args);
        const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
        (handle as unknown as { read: typeof read }).read = async (...readArgs) => {
          const result = await read(...readArgs);
          bytesRead += result.bytesRead;
          return result;
        };
        return handle;
      });
      try {
        await expect(recover(transcriptPath)).resolves.toBe('openai-codex/gpt-5.5');
        expect(streams).not.toHaveBeenCalled();
        expect(bytesRead).toBeGreaterThan(0);
        expect(bytesRead).toBeLessThan(256 * 1024);
      } finally {
        streams.mockRestore();
        open.mockRestore();
      }
    });
  });

  it('trusts a WSL transcript only when the caller configuration selects a WSL installation', async () => {
    const sessionPath = '\\\\wsl$\\Ubuntu\\home\\user\\.codex\\sessions\\2026\\07\\12\\rollout-thread.jsonl';
    const localPath = path.join(tempHome, 'wsl-transcript.jsonl');
    fs.writeFileSync(localPath, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5', turn_id: 'turn' } }));
    const openStream = fs.createReadStream;
    const readModel = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) =>
      openStream(file === sessionPath ? localPath : file, options));
    // The WSL share is not mounted on the test host; report the trusted saved path as present.
    const checkAccess = fsPromises.access;
    const access = vi.spyOn(fsPromises, 'access').mockImplementation((file, mode) =>
      file === sessionPath ? Promise.resolve() : checkAccess(file, mode));
    const service = new CodexConversationHistoryService();
    const conversation = { sessionId: 'thread', providerState: { sessionFilePath: sessionPath, threadId: 'thread' }, messages: [] };
    const context = (installationMethod: 'wsl' | 'native-windows') => ({
      environment: { HOME: 'C:\\Users\\me' },
      hostPlatform: 'win32' as const,
      config: { installationMethodsByHost: { [getInstallationKey()]: installationMethod } },
      environmentText: '',
      vaultPath: 'C:\\vault',
    });
    try {
      await expect(service.recoverConversationModelSelection(conversation, null, context('wsl')))
        .resolves.toBe('openai-codex/gpt-5.5');
      expect(readModel.mock.calls.map(([file]) => file)).toContain(sessionPath);
      readModel.mockClear();
      await expect(service.recoverConversationModelSelection(conversation, null, context('native-windows')))
        .resolves.toBeNull();
      expect(readModel).not.toHaveBeenCalled();
    } finally {
      readModel.mockRestore();
      access.mockRestore();
    }
  });

  it('does not recover a Codex model past a missing rewind checkpoint', async () => {
    const transcriptPath = path.join(tempHome, 'stale-checkpoint-model.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'turn_context',
          payload: { model: 'gpt-5.4-mini', turn_id: 'turn-1' },
        }),
        JSON.stringify({
          type: 'turn_context',
          payload: { model: 'gpt-5.5', turn_id: 'turn-2' },
        }),
      ].join('\n'),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'stale-checkpoint-model',
      providerId: 'codex',
      title: 'Stale checkpoint model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: 'thread-stale-checkpoint',
      resumeAtMessageId: 'missing-turn',
      providerState: {
        sessionFilePath: transcriptPath,
        threadId: 'thread-stale-checkpoint',
      },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBeNull();
  });

  it('does not recover an established fork model past a missing source checkpoint', async () => {
    const sourcePath = path.join(tempHome, 'fork-source-model.jsonl');
    const forkPath = path.join(tempHome, 'established-fork-model.jsonl');
    fs.writeFileSync(
      sourcePath,
      JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-5.4-mini', turn_id: 'source-turn-1' },
      }),
      'utf8',
    );
    fs.writeFileSync(
      forkPath,
      JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-5.5', turn_id: 'fork-turn-1' },
      }),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'established-fork-stale-source-checkpoint',
      providerId: 'codex',
      title: 'Established fork stale source checkpoint',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: 'fork-thread',
      providerState: {
        threadId: 'fork-thread',
        sessionFilePath: forkPath,
        forkSource: {
          sessionId: 'source-thread',
          resumeAt: 'missing-source-turn',
        },
        forkSourceSessionFilePath: sourcePath,
      },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBeNull();
  });

  it('recovers a model after Codex moves the transcript into archived_sessions', async () => {
    const threadId = 'thread-archived-model';
    const codexDir = path.join(tempHome, '.codex');
    const sessionsDir = path.join(codexDir, 'sessions');
    const archivedDir = path.join(codexDir, 'archived_sessions');
    const stalePath = path.join(sessionsDir, `rollout-stale-${threadId}.jsonl`);
    const archivedPath = path.join(
      archivedDir,
      `rollout-2026-08-05T00-00-00-${threadId}.jsonl`,
    );
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      archivedPath,
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'archived-model',
      providerId: 'codex',
      title: 'Archived model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: threadId,
      providerState: {
        sessionFilePath: stalePath,
        threadId,
        transcriptRootPath: sessionsDir,
      },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBe('openai-codex/gpt-5.5');
  });

  it('recovers an archived model from legacy metadata containing only a thread id', async () => {
    const threadId = 'thread-archived-legacy-model';
    const archivedDir = path.join(tempHome, '.codex', 'archived_sessions');
    const archivedPath = path.join(
      archivedDir,
      `rollout-2026-08-05T00-00-00-${threadId}.jsonl`,
    );
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      archivedPath,
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'archived-legacy-model',
      providerId: 'codex',
      title: 'Archived legacy model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: threadId,
      providerState: { threadId },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBe('openai-codex/gpt-5.5');
  });

  it('drops the retired native-context marker when persisting a hydrated binding', async () => {
    const threadId = 'thread-crash-recovery';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Committed before crash.' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Native response.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );
    const conversation: Conversation = {
      id: 'conv-crash-recovery',
      providerId: 'codex',
      title: 'Crash recovery',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: {
        threadId,
        sessionFilePath: transcriptPath,
        // Written by earlier versions.
        nativeConversationContextEstablished: false,
        futureProviderState: { token: 'preserve' },
      },
      messages: [],
    };
    const service = new CodexConversationHistoryService();

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages).toHaveLength(2);
    expect(service.buildPersistedProviderState(conversation)).toEqual({
      threadId,
      sessionFilePath: transcriptPath,
      transcriptRootPath: path.join(tempHome, '.codex', 'sessions'),
      futureProviderState: { token: 'preserve' },
    });
  });

  it('rehydrates the same conversation object after its messages are cleared', async () => {
    const threadId = 'thread-456';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'First prompt' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'First answer' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-2',
      providerId: 'codex',
      title: 'Reloaded Codex Transcript',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: { threadId, sessionFilePath: transcriptPath },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));
    expect(conversation.messages).toHaveLength(2);

    conversation.messages = [];
    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages).toHaveLength(2);
    expect(conversation.messages[1]).toMatchObject({
      role: 'assistant',
      content: 'First answer',
    });
  });

  it('hydrates by searching transcriptRootPath when sessionFilePath is missing', async () => {
    const threadId = 'thread-rooted';
    const sessionsDir = path.join(tempHome, 'custom-codex-root', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Recovered from transcript root.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-rooted',
      providerId: 'codex',
      title: 'Transcript Root',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: {
        threadId,
        transcriptRootPath: path.join(tempHome, 'custom-codex-root', 'sessions'),
      },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages).toHaveLength(1);
    expect(conversation.messages[0]).toMatchObject({
      role: 'assistant',
      content: 'Recovered from transcript root.',
    });
    expect((conversation.providerState as Record<string, unknown>).sessionFilePath).toBe(transcriptPath);
  });

  it.each([
    { location: 'compressed in place', archived: false, compressed: true },
    { location: 'archived', archived: true, compressed: false },
    { location: 'archived and compressed', archived: true, compressed: true },
  ])('hydrates the live thread and its model after Codex moves its saved rollout: $location', async ({ archived, compressed }) => {
    const threadId = 'thread-moved-live';
    const sessionsRoot = path.join(tempHome, '.codex', 'sessions');
    const fileName = `rollout-2026-03-27T00-00-00-${threadId}.jsonl`;
    const savedPath = path.join(sessionsRoot, '2026', '03', '27', fileName);
    const movedDir = archived ? path.join(tempHome, '.codex', 'archived_sessions') : path.dirname(savedPath);
    fs.mkdirSync(path.dirname(savedPath), { recursive: true });
    fs.mkdirSync(movedDir, { recursive: true });
    const content = [
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
      { type: 'turn_context', payload: { model: 'gpt-5.5', turn_id: 'turn' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'MovedQ' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'MovedA' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
    ].map((record, seconds) => JSON.stringify({ timestamp: testDate({ seconds }).toISOString(), ...record })).join('\n');
    const movedPath = path.join(movedDir, compressed ? `${fileName}.zst` : fileName);
    fs.writeFileSync(movedPath, compressed ? zstdCompressSync(content) : content);

    const conversation: Conversation = {
      id: 'conv-moved-live', providerId: 'codex', title: 'Moved', sessionId: threadId, messages: [],
      createdAt: testDate().getTime(), lastActivityAt: testDate({ seconds: 4 }).getTime(),
      providerState: { threadId, sessionFilePath: savedPath, transcriptRootPath: sessionsRoot },
    };
    const service = new CodexConversationHistoryService();
    // Model recovery can run before hydration has corrected the saved path.
    await expect(service.recoverConversationModelSelection(conversation, null)).resolves.toBe('openai-codex/gpt-5.5');
    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages.map(message => [message.role, message.content])).toEqual([
      ['user', 'MovedQ'], ['assistant', 'MovedA'],
    ]);
    expect(getCodexState(conversation.providerState).sessionFilePath).toBe(movedPath);
  });

  it('backfills transcriptRootPath from sessionFilePath when only the session path is known', async () => {
    const threadId = 'thread-backfill-root';
    const sessionsDir = path.join(tempHome, 'custom-codex-root', 'sessions', '2026', '03', '28');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-28T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-28T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Recovered from session path.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-backfill-root',
      providerId: 'codex',
      title: 'Backfill Transcript Root',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: {
        threadId,
        sessionFilePath: transcriptPath,
      },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages).toHaveLength(1);
    expect((conversation.providerState as Record<string, unknown>).transcriptRootPath).toBe(
      path.join(tempHome, 'custom-codex-root', 'sessions'),
    );
  });

  it('does not open an out-of-root metadata path and re-resolves by thread id', async () => {
    const threadId = 'thread-untrusted-path';
    const trustedDir = path.join(tempHome, '.codex', 'sessions', '2026', '07', '11');
    const outsideDir = path.join(tempHome, 'synced-other-device');
    fs.mkdirSync(trustedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const trustedPath = path.join(trustedDir, `rollout-${threadId}.jsonl`);
    const outsidePath = path.join(outsideDir, `rollout-${threadId}.jsonl`);
    fs.writeFileSync(trustedPath, JSON.stringify({
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Trusted transcript.' }],
      },
    }));
    fs.writeFileSync(outsidePath, JSON.stringify({
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Untrusted transcript.' }],
      },
    }));
    const conversation: Conversation = {
      id: 'conv-untrusted-path',
      providerId: 'codex',
      title: 'Synced metadata path',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: threadId,
      providerState: { threadId, sessionFilePath: outsidePath },
      messages: [],
    };

    Object.assign(conversation, await new CodexConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { config: {}, environment: { HOME: tempHome }, environmentText: '' },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Trusted transcript.']);
    expect((conversation.providerState as Record<string, unknown>).sessionFilePath).toBe(trustedPath);
  });

  it('accepts a metadata path under the explicitly configured Codex home', async () => {
    const configuredHome = path.join(tempHome, 'configured-codex-home');
    const transcriptPath = path.join(configuredHome, 'sessions', 'session.jsonl');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, JSON.stringify({
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Configured transcript.' }],
      },
    }));
    const conversation: Conversation = {
      id: 'conv-configured-path',
      providerId: 'codex',
      title: 'Configured path',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: 'configured-thread',
      providerState: { threadId: 'configured-thread', sessionFilePath: transcriptPath },
      messages: [],
    };

    Object.assign(conversation, await new CodexConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { config: {}, environment: { CODEX_HOME: configuredHome, HOME: tempHome }, environmentText: '' },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Configured transcript.']);
  });

  describe('buildForkProviderState', () => {
    let transcriptPath: string;
    let transcript: string;

    beforeEach(() => {
      const sessionsDir = path.join(tempHome, '.codex', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      transcriptPath = path.join(sessionsDir, 'rollout-source-thread-id.jsonl');
      transcript = [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-2' } },
        { type: 'response_item', payload: {
          type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }],
        } },
        { type: 'response_item', payload: {
          type: 'message', role: 'assistant', id: 'msg_item',
          content: [{ type: 'output_text', text: 'Hi' }],
        } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-2' } },
      ].map(record => JSON.stringify(record)).join('\n');
      fs.writeFileSync(transcriptPath, transcript);
    });

    it('validates the native checkpoint and preserves source context for hydration', async () => {
      const service = new CodexConversationHistoryService();
      const state = await service.buildForkProviderState('source-thread-id', 'turn-uuid-2', {
        sessionFilePath: transcriptPath, workspaceDependencyToolVersion: 1,
      });
      expect(state).toMatchObject({ workspaceDependencyToolVersion: 1 });
      const fork: Conversation = {
        id: 'fork', providerId: 'codex', title: 'Fork', createdAt: 1, lastActivityAt: 1,
        sessionId: null, messages: [], providerState: state,
      };
      Object.assign(fork, await service.hydrateConversationHistory(fork, null));
      expect(fork.messages.map(message => message.content)).toEqual(['Hello', 'Hi']);
      expect(fs.readFileSync(transcriptPath, 'utf8')).toBe(transcript);
    });

    it.each(['msg_item', 'missing-turn'])('rejects unavailable checkpoint %s during fork creation', async checkpoint => {
      const service = new CodexConversationHistoryService();
      await expect(service.buildForkProviderState(
        'source-thread-id', checkpoint, { sessionFilePath: transcriptPath },
      )).rejects.toThrow('Fork checkpoint not found');
    });

    it('rejects an unavailable source during fork creation', async () => {
      fs.unlinkSync(transcriptPath);
      const service = new CodexConversationHistoryService();
      await expect(service.buildForkProviderState(
        'source-thread-id', 'turn-uuid-2', { sessionFilePath: transcriptPath },
      )).rejects.toThrow('Fork checkpoint not found');
    });

    it('surfaces a source read failure instead of a missing checkpoint', async () => {
      // A directory opens like a file but fails to read, standing in for oversized or unreadable transcripts.
      fs.unlinkSync(transcriptPath);
      fs.mkdirSync(transcriptPath);
      const service = new CodexConversationHistoryService();
      await expect(service.buildForkProviderState(
        'source-thread-id', 'turn-uuid-2', { sessionFilePath: transcriptPath },
      )).rejects.toMatchObject({ code: 'EISDIR' });
    });

    it('finds an archived source when its saved path has moved', async () => {
      const archive = path.join(tempHome, '.codex', 'archived_sessions');
      fs.mkdirSync(archive, { recursive: true });
      fs.renameSync(transcriptPath, path.join(archive, path.basename(transcriptPath)));
      const service = new CodexConversationHistoryService();
      const state = await service.buildForkProviderState(
        'source-thread-id', 'turn-uuid-2', { sessionFilePath: transcriptPath },
      );
      const fork: Conversation = {
        id: 'fork', providerId: 'codex', title: 'Fork', createdAt: 1, lastActivityAt: 1,
        sessionId: null, messages: [], providerState: state,
      };
      Object.assign(fork, await service.hydrateConversationHistory(fork, null));
      expect(fork.messages.map(message => message.content)).toEqual(['Hello', 'Hi']);
    });
  });

  it.each(['pending', 'established'])(
    'preserves %s fork history and model recovery after its source is archived', async mode => {
      const sessions = path.join(tempHome, '.codex', 'sessions');
      const archive = path.join(tempHome, '.codex', 'archived_sessions');
      fs.mkdirSync(sessions, { recursive: true });
      fs.mkdirSync(archive, { recursive: true });
      const sourcePath = path.join(sessions, 'rollout-source.jsonl');
      const forkPath = path.join(sessions, 'rollout-child.jsonl');
      const turn = (id: string, question: string, answer: string, model: string) => [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: id } },
        { type: 'turn_context', payload: { model, turn_id: id } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: question }] } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: id } },
      ];
      const serialize = (records: ReturnType<typeof turn>) => records.map((record, seconds) => JSON.stringify({
        timestamp: testDate({ seconds }).toISOString(), ...record,
      })).join('\n');
      const prefix = turn('checkpoint', 'Source question', 'Source answer', 'gpt-5.4');
      const source = serialize([...prefix, ...turn('later', 'Later question', 'Later answer', 'gpt-5.5')]);
      fs.writeFileSync(sourcePath, source);
      fs.writeFileSync(forkPath, serialize([...prefix, ...turn('child-turn', 'Child question', 'Child answer', 'gpt-5.4-mini')]));
      const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
      const service = new CodexConversationHistoryService();
      const forkState = await service.buildForkProviderState('source', 'checkpoint', {
        threadId: 'source', sessionFilePath: sourcePath, transcriptRootPath: sessions,
      }, null, context);
      const conversation: Conversation = {
        id: 'fork', providerId: 'codex', title: 'Fork',
        createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
        sessionId: mode === 'pending' ? null : 'child', messages: [],
        providerState: {
          ...forkState,
          ...(mode === 'established' ? { threadId: 'child', sessionFilePath: forkPath, transcriptRootPath: sessions } : {}),
        },
      };
      const snapshot = async (pathContext = context) => ({
        messages: (await service.hydrateConversationHistory(conversation, null, pathContext)).messages?.map(message => message.content),
        model: await service.recoverConversationModelSelection(conversation, null, pathContext),
      });
      const expected = {
        messages: ['Source question', 'Source answer', ...(mode === 'established' ? ['Child question', 'Child answer'] : [])],
        model: mode === 'pending' ? 'openai-codex/gpt-5.4' : 'openai-codex/gpt-5.4-mini',
      };
      expect(await snapshot()).toEqual(expected);

      const archivedPath = path.join(archive, path.basename(sourcePath));
      fs.renameSync(sourcePath, archivedPath);
      expect(await snapshot()).toEqual(expected);
      expect(fs.readFileSync(archivedPath, 'utf8')).toBe(source);
      expect(await snapshot({ ...context, environment: { HOME: path.join(tempHome, 'other-home') } }))
        .toEqual({ messages: [], model: null });

      fs.renameSync(archivedPath, sourcePath);
      expect(await snapshot()).toEqual(expected);
      fs.renameSync(sourcePath, archivedPath);

      // Finding the moved file must still validate the captured checkpoint.
      fs.writeFileSync(archivedPath, serialize(turn('replacement', 'Replacement question', 'Replacement answer', 'gpt-5.5')));
      expect(await snapshot()).toEqual({ messages: [], model: null });
    },
  );

  describe('history-only previous segments', () => {
    type Turn = [turnId: string, question: string, answer: string];
    let sessionsDir: string;

    function writeRollout(threadId: string, turns: Turn[]): string {
      const filePath = path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${threadId}.jsonl`);
      let seconds = 0;
      const record = (type: string, payload: Record<string, unknown>) => JSON.stringify({
        timestamp: testDate({ seconds: seconds++ }).toISOString(), type, payload,
      });
      fs.writeFileSync(filePath, [
        record('session_meta', { id: threadId }),
        ...turns.flatMap(([turnId, question, answer]) => [
          record('event_msg', { type: 'task_started', turn_id: turnId }),
          record('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: question }] }),
          record('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }),
          record('event_msg', { type: 'task_complete', turn_id: turnId }),
        ]),
      ].join('\n'));
      return filePath;
    }

    function codexConversation(sessionId: string | null, providerState: Record<string, unknown>): Conversation {
      return {
        id: 'conv-previous-segments', providerId: 'codex', title: 'Previous segments',
        createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
        sessionId, providerState, messages: [],
      };
    }

    /** Earlier versions moved retired bindings into history-only `previousSegments`. */
    function withPreviousSegments(
      segments: CodexPreviousSegment[],
      live: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return { ...live, previousSegments: segments };
    }

    async function hydrate(conversation: Conversation): Promise<ChatMessage[]> {
      const update = await new CodexConversationHistoryService()
        .hydrateConversationHistory({ ...conversation, messages: [] }, null);
      return update.messages ?? [];
    }

    const visible = (messages: ChatMessage[]) => messages.map(message => [message.role, message.content]);

    beforeEach(() => {
      sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });
    });

    it.each(['normal', 'pending fork', 'established fork'])(
      'keeps a previous %s segment readable but not resumable', async mode => {
        const sourcePath = writeRollout('source', [['s1', 'SrcQ1', 'SrcA1'], ['s2', 'SrcQ2', 'SrcA2'], ['s3', 'SrcQ3', 'SrcA3']]);
        const forkPath = writeRollout('fork', [['s1', 'SrcQ1', 'SrcA1'], ['s2', 'SrcQ2', 'SrcA2'], ['f1', 'ForkQ1', 'ForkA1']]);
        const forkState = { forkSource: { sessionId: 'source', resumeAt: 's2' }, forkSourceSessionFilePath: sourcePath };
        const [live, segment] = mode === 'normal'
          ? [codexConversation('source', { threadId: 'source', sessionFilePath: sourcePath }), { threadId: 'source', sessionFilePath: sourcePath }]
          : mode === 'pending fork'
            ? [codexConversation(null, forkState), forkState]
            : [codexConversation('fork', { ...forkState, threadId: 'fork', sessionFilePath: forkPath }), { ...forkState, threadId: 'fork', sessionFilePath: forkPath }];
        const expected = visible(await hydrate(live));
        expect(expected.length).toBeGreaterThan(0);
        const conversation = codexConversation(null, withPreviousSegments([segment]));
        const service = new CodexConversationHistoryService();

        expect(visible(await hydrate(conversation))).toEqual(expected);
        expect(service.resolveSessionIdForConversation(conversation)).toBeNull();
        expect(service.isPendingForkConversation(conversation)).toBe(false);
        expect(service.hasConversationModelRecoverySource(conversation)).toBe(false);
        expect(await service.recoverConversationModelSelection(conversation, null)).toBeNull();

        const persisted = codexConversation(null, service.buildPersistedProviderState(conversation)!);
        expect(visible(await hydrate(persisted))).toEqual(expected);
      },
    );

    it('keeps a fork source prefix readable from a previous segment whose fork child is missing', async () => {
      const sourcePath = writeRollout('source', [['s1', 'SrcQ1', 'SrcA1'], ['s2', 'SrcQ2', 'SrcA2'], ['s3', 'SrcQ3', 'SrcA3']]);
      const conversation = codexConversation(null, withPreviousSegments([{
        forkSource: { sessionId: 'source', resumeAt: 's2' },
        forkSourceSessionFilePath: sourcePath,
        threadId: 'fork',
        sessionFilePath: path.join(sessionsDir, 'rollout-2026-03-27T00-00-00-fork.jsonl'),
      }]));

      expect(visible(await hydrate(conversation))).toEqual([['user', 'SrcQ1'], ['assistant', 'SrcA1'], ['user', 'SrcQ2'], ['assistant', 'SrcA2']]);
    });

    it.each(['live', 'previous'])('never shows a %s fork child whole when its source rollout is gone', async mode => {
      const sourcePath = writeRollout('source', [['s1', 'SrcQ1', 'SrcA1'], ['s2', 'SrcQ2', 'SrcA2']]);
      // The child rollout repeats the source turns, including the one after the checkpoint.
      const childPath = writeRollout('fork', [['s1', 'SrcQ1', 'SrcA1'], ['s2', 'SrcQ2', 'SrcA2'], ['f1', 'ForkQ', 'ForkA']]);
      const binding = {
        forkSource: { sessionId: 'source', resumeAt: 's1' },
        forkSourceSessionFilePath: sourcePath,
        threadId: 'fork',
        sessionFilePath: childPath,
      };
      const conversation = mode === 'live'
        ? codexConversation('fork', binding)
        : codexConversation(null, withPreviousSegments([binding]));
      expect(visible(await hydrate(conversation))).toEqual([
        ['user', 'SrcQ1'], ['assistant', 'SrcA1'], ['user', 'ForkQ'], ['assistant', 'ForkA'],
      ]);

      fs.unlinkSync(sourcePath);

      expect(visible(await hydrate(conversation))).toEqual([]);
    });

    it('hydrates earlier segments before their replacement thread', async () => {
      const firstPath = writeRollout('thread-first', [['t1', 'FirstQ', 'FirstA']]);
      const secondPath = writeRollout('thread-second', [['t2', 'SecondQ', 'SecondA']]);
      const first = { threadId: 'thread-first', sessionFilePath: firstPath };
      const second = { threadId: 'thread-second', sessionFilePath: secondPath };
      const expected = [['user', 'FirstQ'], ['assistant', 'FirstA'], ['user', 'SecondQ'], ['assistant', 'SecondA']];

      // The replacement thread is live.
      const live = codexConversation('thread-second', withPreviousSegments([first], second));
      const messages = await hydrate(live);
      expect(visible(messages)).toEqual(expected);
      expect(new Set(messages.map(message => message.id)).size).toBe(messages.length);

      // Both threads are history-only, oldest first.
      expect(visible(await hydrate(codexConversation(null, withPreviousSegments([first, second]))))).toEqual(expected);
    });

    it('reads a previous segment whose rollout was archived after its path was saved', async () => {
      const activePath = writeRollout('thread-archived', [['a1', 'ArchivedQ', 'ArchivedA']]);
      const archivedDir = path.join(tempHome, '.codex', 'archived_sessions');
      fs.mkdirSync(archivedDir, { recursive: true });
      fs.renameSync(activePath, path.join(archivedDir, path.basename(activePath)));
      const conversation = codexConversation(null, withPreviousSegments([{
        threadId: 'thread-archived', sessionFilePath: activePath,
        transcriptRootPath: path.join(tempHome, '.codex', 'sessions'),
      }]));

      expect(visible(await hydrate(conversation))).toEqual([['user', 'ArchivedQ'], ['assistant', 'ArchivedA']]);
    });

    it('offers fork and rewind checkpoints only on the live thread', async () => {
      const oldPath = writeRollout('thread-earlier', [['old-turn', 'OldQ', 'OldA']]);
      const livePath = writeRollout('thread-live', [['live-turn', 'LiveQ', 'LiveA']]);
      const conversation = codexConversation(null, withPreviousSegments(
        [{ threadId: 'thread-earlier', sessionFilePath: oldPath }],
        { threadId: 'thread-live', sessionFilePath: livePath },
      ));

      const messages = await hydrate(conversation);

      expect(messages.map(message => [message.content, message.userMessageId, message.assistantMessageId])).toEqual([
        ['OldQ', undefined, undefined],
        ['OldA', undefined, undefined],
        ['LiveQ', 'live-turn', undefined],
        ['LiveA', undefined, 'live-turn'],
      ]);
    });

    it('resolves the live thread before spending lookup time on earlier segments', async () => {
      writeRollout('thread-found', [['found-turn', 'FoundQ', 'FoundA']]);
      // Located by thread id alone, so the live thread needs lookup time too.
      const conversation = codexConversation(null, withPreviousSegments(
        [{ threadId: 'thread-lost' }],
        { threadId: 'thread-found' },
      ));
      const clock = testClock();
      const now = vi.spyOn(Date, 'now').mockImplementation(() => clock().getTime());
      const readDirectory = fsPromises.readdir;
      let scans = 0;
      const lookup = vi.spyOn(fsPromises, 'readdir').mockImplementation(async (...args) => {
        if (String(args[0]) === path.join(tempHome, '.codex', 'sessions') && ++scans === 2) {
          // The second search exhausts its filesystem budget. The live file must
          // already be resolved before scanning the unavailable older segment.
          clock.advance({ seconds: 11 });
          return [];
        }
        return readDirectory(...args);
      });
      try {
        expect(visible(await hydrate(conversation))).toEqual([['user', 'FoundQ'], ['assistant', 'FoundA']]);
      } finally {
        lookup.mockRestore();
        now.mockRestore();
      }
    });

    it('does not render an earlier segment that is still the live thread', async () => {
      const threadPath = writeRollout('thread-restored', [['r1', 'RestoredQ', 'RestoredA']]);
      const binding = { threadId: 'thread-restored', sessionFilePath: threadPath };
      // Any path that rebinds a history-only thread must not show its turns twice.
      const conversation = codexConversation('thread-restored', withPreviousSegments([binding], binding));

      expect(visible(await hydrate(conversation))).toEqual([['user', 'RestoredQ'], ['assistant', 'RestoredA']]);
    });

    it('forks the live thread without dropping or reviving earlier segments', async () => {
      const firstPath = writeRollout('thread-old', [['old-1', 'OldQ', 'OldA']]);
      const currentPath = writeRollout('thread-new', [['new-1', 'NewQ1', 'NewA1'], ['new-2', 'NewQ2', 'NewA2']]);
      const previousSegments = [{ threadId: 'thread-old', sessionFilePath: firstPath }];
      const sourceState = withPreviousSegments(previousSegments, { threadId: 'thread-new', sessionFilePath: currentPath });
      const service = new CodexConversationHistoryService();

      await expect(service.buildForkProviderState('thread-new', 'old-1', sourceState))
        .rejects.toThrow('Fork checkpoint not found');
      const forkState = await service.buildForkProviderState('thread-new', 'new-1', sourceState);
      expect(forkState).toMatchObject({
        forkSource: { sessionId: 'thread-new', resumeAt: 'new-1' },
        previousSegments,
      });
      const fork = codexConversation(null, forkState);
      expect(service.resolveSessionIdForConversation(fork)).toBe('thread-new');
      expect(visible(await hydrate(fork))).toEqual([
        ['user', 'OldQ'], ['assistant', 'OldA'], ['user', 'NewQ1'], ['assistant', 'NewA1'],
      ]);
    });
  });

  describe('pending-fork hydration', () => {
    it('hydrates from source transcript truncated at resumeAt', async () => {
      const sourceThreadId = 'source-thread-pf';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      const transcriptPath = path.join(
        sessionsDir,
        `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`,
      );

      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-3' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:07.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:08.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-3' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-pf',
        providerId: 'codex',
        title: 'Pending Fork',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: sourceThreadId, resumeAt: 'turn-uuid-2' } },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

      // Should only have messages from turn 1 and turn 2 (truncated at resumeAt)
      expect(conversation.messages).toHaveLength(4);
      expect(conversation.messages[0].content).toBe('Turn 1');
      expect(conversation.messages[1].content).toBe('Reply 1');
      expect(conversation.messages[2].content).toBe('Turn 2');
      expect(conversation.messages[3].content).toBe('Reply 2');
    });

    it('does not widen pending-fork history when resumeAt is missing', async () => {
      const sourceThreadId = 'source-thread-pf-missing';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-2' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-pf-missing',
        providerId: 'codex',
        title: 'Pending Fork Missing Checkpoint',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: sourceThreadId, resumeAt: 'turn-uuid-missing' } },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

      expect(conversation.messages).toEqual([]);
    });

    it('keeps in-memory messages on pending fork', async () => {
      const conversation: Conversation = {
        id: 'conv-pf-mem',
        providerId: 'codex',
        title: 'Pending Fork In Memory',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: 'nonexistent', resumeAt: 'turn-1' } },
        messages: [
          { id: 'msg-1', role: 'user', content: 'Cloned message', timestamp: Date.now() },
        ],
      };

      const service = new CodexConversationHistoryService();
      Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

      expect(conversation.messages).toHaveLength(1);
      expect(conversation.messages[0].content).toBe('Cloned message');
    });
  });

  describe('established-fork hydration', () => {
    it('hydrates as source prefix through resumeAt plus fork-only turns', async () => {
      const sourceThreadId = 'source-thread-ef';
      const forkThreadId = 'fork-thread-ef';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      // Source transcript: 3 turns
      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-3' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:07.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:08.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-3' } }),
        ].join('\n'),
        'utf-8',
      );

      // Fork transcript: copied turns 1-3 + new fork turn
      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
        [
          // Copied source turns (have same turn IDs)
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-2' } }),
          // New fork-only turn
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'fork-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ForkQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ForkA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'fork-turn-1' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-ef',
        providerId: 'codex',
        title: 'Established Fork',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: {
          threadId: forkThreadId,
          sessionFilePath: path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
          forkSource: { sessionId: sourceThreadId, resumeAt: 'src-turn-2' },
        },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      const parse = vi.spyOn(JSON, 'parse');
      let sourceRecordReads: number;
      try {
        Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));
        sourceRecordReads = parse.mock.calls.filter(([line]) => typeof line === 'string' && line.includes('SrcQ3')).length;
      } finally { parse.mockRestore(); }
      expect(sourceRecordReads).toBe(1);

      // Expected: source prefix (turns 1+2) + fork-only turn
      // = SrcQ1, SrcA1, SrcQ2, SrcA2, ForkQ1, ForkA1
      expect(conversation.messages).toHaveLength(6);
      expect(conversation.messages[0].content).toBe('SrcQ1');
      expect(conversation.messages[1].content).toBe('SrcA1');
      expect(conversation.messages[2].content).toBe('SrcQ2');
      expect(conversation.messages[3].content).toBe('SrcA2');
      expect(conversation.messages[4].content).toBe('ForkQ1');
      expect(conversation.messages[5].content).toBe('ForkA1');
    });

    it.each([
      // A later source turn records the earlier turn's command output; the fork never saw it.
      ['an earlier', 'src-turn-1', { 'src-call-1': undefined }],
      ['the latest', 'src-turn-2', { 'src-call-1': 'first listing', 'src-call-2': 'second listing' }],
    ])('shows the source prefix as of %s checkpoint', async (_case, resumeAt, results: Record<string, string | undefined>) => {
      const sessionsDir = path.join(tempHome, '.codex', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const write = (name: string, records: object[]) => {
        const file = path.join(sessionsDir, name);
        fs.writeFileSync(file, records.map((record, seconds) => JSON.stringify({ timestamp: testDate({ seconds }).toISOString(), ...record })).join('\n'));
        return file;
      };
      const call = (callId: string) => ({ type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: callId, arguments: JSON.stringify({ command: ['ls'] }) } });
      const output = (callId: string, text: string) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: text } });
      const message = (role: string, text: string) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
      const sourceFile = write('rollout-source-prefix.jsonl', [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } },
        message('user', 'SrcQ1'), call('src-call-1'), message('assistant', 'SrcA1'),
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-2' } },
        message('user', 'SrcQ2'), output('src-call-1', 'first listing'), call('src-call-2'),
        output('src-call-2', 'second listing'),
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-2' } },
      ]);
      const forkFile = write('rollout-fork-prefix.jsonl', [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'fork-turn-1' } },
        message('user', 'ForkQ1'), message('assistant', 'ForkA1'),
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'fork-turn-1' } },
      ]);

      const result = await new CodexConversationHistoryService().hydrateConversationHistory({
        sessionId: null, messages: [], providerState: {
          threadId: 'fork-prefix', sessionFilePath: forkFile,
          forkSource: { sessionId: 'source-prefix', resumeAt }, forkSourceSessionFilePath: sourceFile,
        },
      }, null);

      const tools = result.messages!.flatMap(entry => entry.toolCalls ?? []);
      expect(Object.fromEntries(tools.map(tool => [tool.id, tool.result]))).toEqual(results);
      expect(result.messages!.at(-1)?.content).toBe('ForkA1');
    });

    it('does not widen established-fork history when resumeAt is missing', async () => {
      const sourceThreadId = 'source-thread-ef-missing';
      const forkThreadId = 'fork-thread-ef-missing';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-2' } }),
        ].join('\n'),
        'utf-8',
      );

      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'fork-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ForkQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ForkA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'fork-turn-1' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-ef-missing',
        providerId: 'codex',
        title: 'Established Fork Missing Checkpoint',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: {
          threadId: forkThreadId,
          sessionFilePath: path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
          forkSource: { sessionId: sourceThreadId, resumeAt: 'src-turn-missing' },
        },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

      expect(conversation.messages).toEqual([]);
    });
  });

  it.each(['normal', 'pending fork', 'established fork'])(
    'rejects %s hydration when a transcript exists but cannot be read', async mode => {
      const sessions = path.join(tempHome, '.codex', 'sessions');
      // A directory opens like a file but fails to read, standing in for oversized or unreadable transcripts.
      const unreadable = path.join(sessions, 'rollout-unreadable.jsonl');
      fs.mkdirSync(unreadable, { recursive: true });
      const readable = path.join(sessions, 'rollout-fork.jsonl');
      fs.writeFileSync(readable, [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] } },
      ].map((record, seconds) => JSON.stringify({ timestamp: testDate({ seconds }).toISOString(), ...record })).join('\n'));
      const forkSource = { sessionId: 'source', resumeAt: 'turn' };
      const providerState = mode === 'normal'
        ? { threadId: 'thread', sessionFilePath: unreadable }
        : mode === 'pending fork'
          ? { forkSource, forkSourceSessionFilePath: unreadable }
          : { threadId: 'fork', sessionFilePath: readable, forkSource, forkSourceSessionFilePath: unreadable };
      const conversation: Conversation = {
        id: 'unreadable', providerId: 'codex', title: 'Unreadable',
        createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
        sessionId: mode === 'pending fork' ? null : providerState.threadId ?? null,
        providerState, messages: [],
      };

      await expect(new CodexConversationHistoryService().hydrateConversationHistory(conversation, null))
        .rejects.toMatchObject({ code: 'EISDIR' });
    },
  );

  describe('readNativeHistoryRevision', () => {
    const line = (text: string) => `${JSON.stringify({ timestamp: testDate().toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })}\n`;

    it('changes when the live rollout located by thread id is appended or rewritten', async () => {
      // Codex files rollouts under their creation date.
      const [day, time] = testDate().toISOString().slice(0, 19).replace(/:/g, '-').split('T');
      const dir = path.join(tempHome, '.codex', 'sessions', ...day.split('-'));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `rollout-${day}T${time}-live-thread.jsonl`);
      fs.writeFileSync(file, line('First'));
      const service = new CodexConversationHistoryService();
      const conversation = { sessionId: 'live-thread', providerState: { threadId: 'live-thread' }, messages: [] };

      const initial = await service.readNativeHistoryRevision(conversation, null);
      expect(initial).not.toBeNull();
      expect(await service.readNativeHistoryRevision(conversation, null)).toBe(initial);

      fs.appendFileSync(file, line('Continued in the Codex CLI'));
      const appended = await service.readNativeHistoryRevision(conversation, null);
      expect(appended).not.toBeNull();
      expect(appended).not.toBe(initial);

      const { mtime, size } = fs.statSync(file);
      fs.writeFileSync(file, 'x'.repeat(size));
      fs.utimesSync(file, mtime, new Date(mtime.getTime() + 5_000));
      const rewritten = await service.readNativeHistoryRevision(conversation, null);
      expect(rewritten).toEqual(expect.any(String));
      expect(rewritten).not.toBe(appended);
    });

    it('searches for a moved rollout once, and again only after it moves on', async () => {
      const sessionsRoot = path.join(tempHome, '.codex', 'sessions');
      // Codex files rollouts under their creation date.
      const [day, time] = testDate().toISOString().slice(0, 19).replace(/:/g, '-').split('T');
      const dayDir = path.join(sessionsRoot, ...day.split('-'));
      const archivedDir = path.join(tempHome, '.codex', 'archived_sessions');
      fs.mkdirSync(dayDir, { recursive: true });
      fs.mkdirSync(archivedDir, { recursive: true });
      const fileName = `rollout-${day}T${time}-moved-rev.jsonl`;
      // Codex compressed the rollout in place after its path was saved.
      const compressedPath = path.join(dayDir, `${fileName}.zst`);
      fs.writeFileSync(compressedPath, zstdCompressSync(line('Compressed')));
      const conversation = {
        sessionId: 'moved-rev', messages: [],
        providerState: { threadId: 'moved-rev', sessionFilePath: path.join(dayDir, fileName), transcriptRootPath: sessionsRoot },
      };
      const service = new CodexConversationHistoryService();
      const revisionOf = async (file: string) => { const { size, mtimeMs } = await fsPromises.stat(file); return `${size}:${mtimeMs}`; };
      const directoryReads = vi.spyOn(fsPromises, 'readdir');
      try {
        await expect(service.readNativeHistoryRevision(conversation, null)).resolves.toBe(await revisionOf(compressedPath));
        expect(directoryReads).toHaveBeenCalled();
        directoryReads.mockClear();
        await expect(service.readNativeHistoryRevision(conversation, null)).resolves.toBe(await revisionOf(compressedPath));
        expect(directoryReads).not.toHaveBeenCalled();

        // Codex then archives it outside Claudian.
        const archivedPath = path.join(archivedDir, `${fileName}.zst`);
        fs.renameSync(compressedPath, archivedPath);
        await expect(service.readNativeHistoryRevision(conversation, null)).resolves.toBe(await revisionOf(archivedPath));
      } finally {
        directoryReads.mockRestore();
      }
    });

    it('tracks the fork child rollout of an established fork', async () => {
      const dir = path.join(tempHome, '.codex', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      const sourceFile = path.join(dir, 'rollout-source-rev.jsonl');
      const childFile = path.join(dir, 'rollout-child-rev.jsonl');
      fs.writeFileSync(sourceFile, line('Source'));
      fs.writeFileSync(childFile, line('Child'));
      const service = new CodexConversationHistoryService();
      const conversation = {
        sessionId: null, messages: [], providerState: {
          threadId: 'child-rev', sessionFilePath: childFile,
          forkSource: { sessionId: 'source-rev', resumeAt: 'turn-1' }, forkSourceSessionFilePath: sourceFile,
        },
      };

      const initial = await service.readNativeHistoryRevision(conversation, null);
      expect(initial).toEqual(expect.any(String));
      fs.appendFileSync(childFile, line('Continued fork'));
      const appended = await service.readNativeHistoryRevision(conversation, null);
      expect(appended).toEqual(expect.any(String));
      expect(appended).not.toBe(initial);
    });

    it('is null without a live native transcript', async () => {
      const dir = path.join(tempHome, '.codex', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      const sourceFile = path.join(dir, 'rollout-pending-source.jsonl');
      fs.writeFileSync(sourceFile, line('Source'));
      const service = new CodexConversationHistoryService();

      expect(await service.readNativeHistoryRevision({ sessionId: null, messages: [] }, null)).toBeNull();
      expect(await service.readNativeHistoryRevision({
        sessionId: 'missing-thread', providerState: { threadId: 'missing-thread' }, messages: [],
      }, null)).toBeNull();
      expect(await service.readNativeHistoryRevision({
        sessionId: null, messages: [], providerState: {
          forkSource: { sessionId: 'pending-source', resumeAt: 'turn-1' }, forkSourceSessionFilePath: sourceFile,
        },
      }, null)).toBeNull();
    });
  });

  it('retries hydration after an empty transcript parse', async () => {
    const threadId = 'thread-789';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(transcriptPath, '', 'utf-8');

    const conversation: Conversation = {
      id: 'conv-3',
      providerId: 'codex',
      title: 'Eventually Written Transcript',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: { threadId, sessionFilePath: transcriptPath },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));
    expect(conversation.messages).toEqual([]);

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Second prompt' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Second answer' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages).toHaveLength(2);
    expect(conversation.messages[0]).toMatchObject({
      role: 'user',
      content: 'Second prompt',
    });
  });
});


vi.mock('os', async () => ({ ...await vi.importActual('os') }));

vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs') }));
vi.mock('node:fs/promises', async () => ({ ...await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises') }));
