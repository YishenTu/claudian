import { testDate } from '@test/helpers/testClock';

import type { SubagentInfo } from '@/core/types';
import { DeepSeekSubagents } from '@/providers/deepseek/normalization/DeepSeekSubagents';

const time = testDate().getTime();

it.each(['direct', 'subagent', 'subagent_fork'])('joins %s child output to its parent call after child events arrive before the launch result', mode => {
  const updates: SubagentInfo[] = [];
  const tracker = new DeepSeekSubagents(info => updates.push(info));
  tracker.parent({ type: mode === 'direct' ? 'tool/call' : 'tool/ptc-dispatch-start', seq: 1, time, data: { callId: 'spawn', subCallId: 'spawn', rootCallId: 'outer', name: mode === 'direct' ? 'subagent' : mode, arguments: { description: 'Review', prompt: 'check changes' } } });
  const snapshot = { type: 'snapshot', cursor: 3, records: [
    { event: { type: 'turn/start', seq: 0, time, data: { turn: 1 } } },
    { event: { type: 'tool/call', seq: 1, time, data: { callId: 'read', name: 'read', arguments: '{"path":"note.md"}' } } },
    { event: { type: 'tool/result', seq: 2, time, data: { message: { toolCallId: 'read', content: [{ type: 'text', text: 'note' }] } } } },
    { event: { type: 'assistant/message', seq: 3, time, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'Found one issue' }] } } } },
  ] };
  tracker.child('child', snapshot);
  const content = [{ type: 'text', text: 'started subagent child' }];
  tracker.parent({ type: mode === 'direct' ? 'tool/result' : 'tool/ptc-dispatch', seq: 2, time, data: mode === 'direct' ? { message: { toolCallId: 'spawn', content } } : { subCallId: 'spawn', rootCallId: 'outer', name: mode, content } });
  tracker.child('child', { type: 'event', event: { type: 'turn/end', seq: 4, time, data: { turn: 1, reason: { kind: 'completed' } } } });
  expect(updates.at(-1)).toMatchObject({ id: 'spawn', agentId: 'child', lifecycleSource: 'session', status: 'completed', result: 'Found one issue', toolCalls: [{ id: 'read', name: 'Read', status: 'completed', result: 'note' }] });
  // A reconnect snapshot redelivers records already applied; it must not reopen the completed child turn.
  tracker.child('child', snapshot);
  expect(updates.at(-1)).toMatchObject({ status: 'completed', result: 'Found one issue' });
});

it.each<[string, Record<string, unknown>, SubagentInfo['status']]>([
  ['a stop', { kind: 'aborted', reason: { kind: 'user' } }, 'cancelled'],
  ['an interrupt', { kind: 'interrupted' }, 'cancelled'],
  ['an error', { kind: 'error', error: { message: 'boom' } }, 'error'],
])('ends a child turn that %s ended as %s', (_name, reason, status) => {
  const updates: SubagentInfo[] = [];
  const tracker = new DeepSeekSubagents(info => updates.push(info));
  tracker.parent({ type: 'tool/call', seq: 1, time, data: { callId: 'spawn', name: 'subagent', arguments: { description: 'Review', prompt: 'check' } } });
  tracker.parent({ type: 'tool/result', seq: 2, time, data: { message: { toolCallId: 'spawn', content: [{ type: 'text', text: 'started subagent child' }] } } });
  tracker.child('child', { type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 1 } } });
  tracker.child('child', { type: 'event', event: { type: 'turn/end', seq: 1, time, data: { turn: 1, reason } } });
  expect(updates.at(-1)?.status).toBe(status);
});
