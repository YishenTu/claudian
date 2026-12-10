import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { loadSDKSessionMessages } from '@/providers/claude/history/ClaudeHistoryStore';
import { findClaudePromptParent } from '@/providers/claude/history/ClaudeRewindAnchor';
import type { SDKNativeMessage } from '@/providers/claude/history/sdkHistoryTypes';

const vaultPath = path.resolve('/vault');
let home: string;
let sessionFile: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-rewind-anchor-'));
  const directory = path.join(home, 'projects', vaultPath.replace(/[^a-zA-Z0-9]/g, '-'));
  await fs.mkdir(directory, { recursive: true });
  sessionFile = path.join(directory, 'session.jsonl');
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

async function anchorOf(records: SDKNativeMessage[], promptId: string, tail = ''): Promise<string | null | undefined> {
  await fs.writeFile(sessionFile, records.map(record => JSON.stringify(record)).join('\n') + '\n' + tail);
  return findClaudePromptParent(vaultPath, 'session', promptId, { environment: { CLAUDE_CONFIG_DIR: home } });
}

// Shapes Claude Code writes; uuids are what the SDK reports live.
const completed: SDKNativeMessage[] = [
  { type: 'user', uuid: 'a-prompt', parentUuid: null, message: { content: 'First' } },
  { type: 'assistant', uuid: 'a-reply', parentUuid: 'a-prompt', message: { content: [{ type: 'text', text: 'Answer' }] } },
  // Claude Code 2.1 closes a completed turn with a prompt snapshot the next prompt follows.
  { type: 'attachment', uuid: 'a-snapshot', parentUuid: 'a-reply', attachment: { type: 'prompt_snapshot' } },
];
const stopped: SDKNativeMessage[] = [
  { type: 'user', uuid: 'b-prompt', parentUuid: 'a-snapshot', message: { content: 'Second' } },
  { type: 'assistant', uuid: 'b-partial', parentUuid: 'b-prompt', message: { content: [{ type: 'text', text: 'Half an' }] } },
  { type: 'user', uuid: 'b-marker', parentUuid: 'b-partial', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
];
const compacted: SDKNativeMessage[] = [
  { type: 'system', subtype: 'compact_boundary', uuid: 'compact', parentUuid: null, logicalParentUuid: 'b-marker' },
  { type: 'user', uuid: 'summary', parentUuid: 'compact', isMeta: true, message: { content: 'This session is being continued from a previous conversation.' } },
  { type: 'user', uuid: 'c-prompt', parentUuid: 'summary', message: { content: 'Third' } },
];

it.each<[string, SDKNativeMessage[], string, string | null | undefined]>([
  ['after a completed turn, the snapshot that closes it', [...completed,
    { type: 'user', uuid: 'b-prompt', parentUuid: 'a-snapshot', message: { content: 'Second' } }], 'b-prompt', 'a-snapshot'],
  ['after a stopped turn, its interrupt record', [...completed, ...stopped,
    { type: 'user', uuid: 'c-prompt', parentUuid: 'b-marker', message: { content: 'Third' } }], 'c-prompt', 'b-marker'],
  ['after a turn that left only its prompt and interrupt record', [...completed,
    { type: 'user', uuid: 'b-prompt', parentUuid: 'a-snapshot', message: { content: 'Second' } },
    { type: 'user', uuid: 'b-marker', parentUuid: 'b-prompt', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    { type: 'user', uuid: 'c-prompt', parentUuid: 'b-marker', message: { content: 'Third' } }], 'c-prompt', 'b-marker'],
  // Older Claude Code hung a prompt off a progress chain beside the turn's final records; their order is lost.
  ['after a progress record, none it can resume at', [...completed,
    { type: 'progress', uuid: 'progress', parentUuid: 'a-snapshot' },
    { type: 'user', uuid: 'b-prompt', parentUuid: 'progress', message: { content: 'Second' } }], 'b-prompt', undefined],
  ['for the first prompt, none', completed, 'a-prompt', null],
  // Claude Code rebuilds a session from its latest compaction, so it cannot resume at anything before it.
  ['before a later compaction, none Claude Code can resume at', [...completed, ...stopped, ...compacted], 'b-prompt', undefined],
  ['after a compaction, the summary that starts it', [...completed, ...stopped, ...compacted], 'c-prompt', 'summary'],
  ['for a prompt the session does not hold, undefined', completed, 'gone', undefined],
])('resumes a rewound prompt %s', async (_case, records, promptId, anchor) => {
  await expect(anchorOf(records, promptId)).resolves.toBe(anchor);
});

it('ignores a subagent record and a last line Claude Code is still writing', async () => {
  const records: SDKNativeMessage[] = [
    ...completed,
    { type: 'user', uuid: 'b-prompt', parentUuid: 'a-snapshot', message: { content: 'Second' } },
    { type: 'user', uuid: 'b-prompt', parentUuid: 'child', isSidechain: true, message: { content: 'Second' } },
  ];

  await expect(anchorOf(records, 'b-prompt', '{"type":"assistant","uuid":"b-par')).resolves.toBe('a-snapshot');
});

it('finds no anchor in a session Claude Code never saved', async () => {
  await expect(findClaudePromptParent(vaultPath, 'missing', 'a-prompt', { environment: { CLAUDE_CONFIG_DIR: home } }))
    .resolves.toBeUndefined();
});

it('reloads a transcript resumed after a stopped turn up to that turn, as the rewind left it', async () => {
  const records: SDKNativeMessage[] = [...completed, ...stopped,
    { type: 'user', uuid: 'c-prompt', parentUuid: 'b-marker', message: { content: 'Third' } },
    { type: 'assistant', uuid: 'c-reply', parentUuid: 'c-prompt', message: { content: [{ type: 'text', text: 'Third answer' }] } },
  ];
  const anchor = await anchorOf(records, 'c-prompt');

  const { messages } = await loadSDKSessionMessages(vaultPath, 'session', anchor ?? undefined, sessionFile);

  expect(messages.map(message => [message.role, message.content, message.isInterrupt ?? false])).toEqual([
    ['user', 'First', false], ['assistant', 'Answer', false],
    ['user', 'Second', false], ['assistant', 'Half an', false], ['user', '[Request interrupted by user]', true],
  ]);
});

it('reloads a transcript rewound after a completed turn without the rewound prompt, and then with the prompt sent instead', async () => {
  const records: SDKNativeMessage[] = [...completed,
    { type: 'user', uuid: 'b-prompt', parentUuid: 'a-snapshot', message: { content: 'Second' } },
    { type: 'assistant', uuid: 'b-reply', parentUuid: 'b-prompt', message: { content: [{ type: 'text', text: 'Second answer' }] } },
  ];
  const anchor = await anchorOf(records, 'b-prompt');
  const read = async (resumeAt?: string) => (await loadSDKSessionMessages(vaultPath, 'session', resumeAt, sessionFile))
    .messages.map(message => message.content);

  expect(await read(anchor ?? undefined)).toEqual(['First', 'Answer']);
  // Resumed there, Claude Code branches the next prompt from the same entry.
  await fs.appendFile(sessionFile, [
    { type: 'user', uuid: 'b2-prompt', parentUuid: 'a-snapshot', message: { content: 'Second, again' } },
    { type: 'assistant', uuid: 'b2-reply', parentUuid: 'b2-prompt', message: { content: [{ type: 'text', text: 'Another answer' }] } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  expect(await read()).toEqual(['First', 'Answer', 'Second, again', 'Another answer']);
});

it('finds a prompt Claude Code queued during its own turn by the id it was sent with', async () => {
  // A prompt queued behind a task notification is saved as an attachment carrying the sent id.
  const records: SDKNativeMessage[] = [...completed,
    { type: 'user', uuid: 'notification', parentUuid: 'a-snapshot', message: { content: '<task-notification><status>completed</status></task-notification>' } },
    { type: 'assistant', uuid: 'read', parentUuid: 'notification', message: { content: [{ type: 'tool_use', id: 'read-tool', name: 'Read', input: {} }] } },
    { type: 'user', uuid: 'result', parentUuid: 'read', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 'read-tool', content: 'Done' }] } },
    { type: 'attachment', uuid: 'queued', parentUuid: 'result', attachment: { type: 'queued_command', prompt: 'Follow up', source_uuid: 'follow-up', commandMode: 'prompt' } },
    { type: 'assistant', uuid: 'final', parentUuid: 'queued', message: { content: [{ type: 'text', text: 'Followed up' }] } },
  ];

  await expect(anchorOf(records, 'follow-up')).resolves.toBe('result');
  const { messages } = await loadSDKSessionMessages(vaultPath, 'session', 'result', sessionFile);
  expect(messages.map(message => message.content)).not.toContain('Follow up');
  expect(messages.map(message => message.content)).toContain('Answer');
});

const readOne: SDKNativeMessage = { type: 'user', uuid: 'result-1', parentUuid: 'read-1', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'One' }] } };
const readTwo: SDKNativeMessage = { type: 'user', uuid: 'result-2', parentUuid: 'read-2', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'Two' }] } };
const queuedFollowUp: SDKNativeMessage[] = [
  { type: 'attachment', uuid: 'queued', parentUuid: 'result-2', attachment: { type: 'queued_command', prompt: 'Follow up', source_uuid: 'follow-up', commandMode: 'prompt' } },
  { type: 'assistant', uuid: 'final', parentUuid: 'queued', message: { content: [{ type: 'text', text: 'Followed up' }] } },
];

// Claude Code hangs each parallel call and its result beside the chain a resume point follows, and adds them back by
// response id and tool call id when it resumes there.
it.each<[string, string, SDKNativeMessage[], [string, string | undefined][]]>([
  ['chained tool calls', 'read-1', [readOne, readTwo, ...queuedFollowUp], [['tool-1', 'One'], ['tool-2', 'Two']]],
  // Claude Code places a call beside the chain after the response's last record on it.
  ['tool calls sharing one reply', 'b-prompt', [readOne, readTwo, ...queuedFollowUp], [['tool-2', 'Two'], ['tool-1', 'One']]],
  // Claude Code matches a result to its call wherever it was recorded, so the resumed model sees it too.
  ['a result recorded after the rewound prompt', 'read-1', [readTwo, queuedFollowUp[0], readOne, queuedFollowUp[1]], [['tool-1', 'One'], ['tool-2', 'Two']]],
])('reloads parallel tool calls before a resume point with %s', async (_case, secondParent, tail, results) => {
  const records: SDKNativeMessage[] = [...completed,
    { type: 'user', uuid: 'b-prompt', parentUuid: 'a-snapshot', message: { content: 'Read both' } },
    { type: 'assistant', uuid: 'read-1', parentUuid: 'b-prompt', message: { id: 'response', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'one.md' } }] } },
    { type: 'assistant', uuid: 'read-2', parentUuid: secondParent, message: { id: 'response', content: [{ type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: 'two.md' } }] } },
    ...tail,
  ];
  const anchor = await anchorOf(records, 'follow-up');

  const { messages } = await loadSDKSessionMessages(vaultPath, 'session', anchor ?? undefined, sessionFile);

  expect(anchor).toBe('result-2');
  expect(messages.flatMap(message => message.toolCalls ?? []).map(tool => [tool.id, tool.result])).toEqual(results);
  expect(messages.map(message => message.content)).not.toContain('Follow up');
});

it('finds the anchor in a session Claude Code kept under a previous vault path', async () => {
  const relocated = path.join(home, 'projects', '-previous-vault', 'session.jsonl');
  await fs.mkdir(path.dirname(relocated), { recursive: true });
  await fs.writeFile(relocated, [...completed,
    { type: 'user', uuid: 'b-prompt', parentUuid: 'a-snapshot', message: { content: 'Second' } }]
    .map(record => JSON.stringify(record)).join('\n') + '\n');

  await expect(findClaudePromptParent(vaultPath, 'session', 'b-prompt', { environment: { CLAUDE_CONFIG_DIR: home } }))
    .resolves.toBe('a-snapshot');
});
