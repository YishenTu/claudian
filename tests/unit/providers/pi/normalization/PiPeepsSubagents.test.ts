import type { SubagentInfo } from '@/core/types';
import { parsePiPeepsResults, PiPeepsSubagents } from '@/providers/pi/normalization/PiPeepsSubagents';

it('pairs each report of a batch with its own detail item, also for one run\'s consecutive reports', () => {
  // Peeps flushes buffered reports together, listing details in header order.
  const results = parsePiPeepsResults({
    customType: 'peeps-result',
    content: '[Peeps automated result — run-1 — answer]\nFirst\n\n[Peeps automated result — run-1 — answer]\nSecond',
    details: { owner: 'parent', results: [{ runId: 'run-1', seq: 1, status: 'answer' }, { runId: 'run-1', seq: 2, status: 'answer' }] },
  });
  expect(results).toEqual([
    { runId: 'run-1', seq: 1, status: 'answer', text: 'First' },
    { runId: 'run-1', seq: 2, status: 'answer', text: 'Second' },
  ]);
});

describe('an earlier round whose report Peeps buffered', () => {
  // Peeps buffers a report while the parent is busy (delivery.ts offer); the parent can re-task the child first.
  function retasked(): { peeps: PiPeepsSubagents; cards: Map<string, SubagentInfo>; apply(event: Record<string, unknown>): void } {
    const peeps = new PiPeepsSubagents();
    const cards = new Map<string, SubagentInfo>();
    const apply = (event: Record<string, unknown>): void => { for (const card of peeps.rpcEvent(event)) cards.set(card.id, card); };
    const run = (status: string, activity = 'Working') => ({ type: 'entry_appended', entry: { type: 'custom', customType: 'peeps/run',
      data: { version: 1, run: { id: 'run-1', label: 'probe', status, activity } } } });
    apply({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'peeps_spawn', args: { label: 'probe', task: 'A' } });
    apply(run('starting', 'Starting Pi'));
    apply({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'peeps_spawn', isError: false, result: { content: [], details: { id: 'run-1' } } });
    apply(run('working'));
    apply(run('idle', 'Idle'));
    apply({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'peeps_send', args: { id: 'run-1', message: 'B' } });
    apply({ type: 'tool_execution_end', toolCallId: 'b', toolName: 'peeps_send', isError: false, result: { content: [], details: { id: 'run-1', status: 'working' } } });
    apply(run('working'));
    return { peeps, cards, apply };
  }
  const reportA = { type: 'message_end', message: { role: 'custom', customType: 'peeps-result', display: true,
    content: '[Peeps automated result — run-1 — answer]\nA done', details: { runId: 'run-1', seq: 1, status: 'answer' } } };

  // Peeps marks an interrupt in the run's entry alike whether the model called peeps_interrupt or a row Stop sent
  // the command; the tool's receipt does not say which work it ended.
  it.each(['command', 'tool'])('keeps its card out of an interrupt of the newer work by %s', path => {
    const { cards, apply } = retasked();
    if (path === 'tool') apply({ type: 'tool_execution_start', toolCallId: 'stop', toolName: 'peeps_interrupt', args: { id: 'run-1' } });
    apply({ type: 'entry_appended', entry: { type: 'custom', customType: 'peeps/run',
      data: { version: 1, run: { id: 'run-1', label: 'probe', status: 'idle', activity: 'Idle · interrupted' } } } });
    if (path === 'tool') {
      apply({ type: 'tool_execution_end', toolCallId: 'stop', toolName: 'peeps_interrupt', isError: false,
        result: { content: [], details: { id: 'run-1', status: 'idle', interrupted: true, discarded: [] } } });
    }
    expect(cards.get('b')).toMatchObject({ status: 'cancelled', result: 'Interrupted' });
    expect(cards.get('a')?.status).toBe('running');
    apply(reportA);
    expect(cards.get('a')).toMatchObject({ status: 'completed', result: 'A done' });
  });

  it('keeps the working row on the newer work\'s card when the earlier report lands', () => {
    const { peeps, apply } = retasked();
    expect(peeps.backgroundTasks()).toMatchObject([{ id: 'run-1', toolCallId: 'b' }]);
    apply(reportA);
    expect(peeps.backgroundTasks()).toMatchObject([{ id: 'run-1', toolCallId: 'b' }]);
  });
});

it('joins a send to the child\'s work only once Peeps accepts it', () => {
  const peeps = new PiPeepsSubagents();
  const cards = new Map<string, SubagentInfo>();
  const apply = (event: Record<string, unknown>): void => { for (const card of peeps.rpcEvent(event)) cards.set(card.id, card); };
  const working = { type: 'entry_appended', entry: { type: 'custom', customType: 'peeps/run', data: { version: 1, run: { id: 'run-1', status: 'working' } } } };
  apply({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'peeps_spawn', args: { label: 'probe', task: 'A' } });
  apply({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'peeps_spawn', isError: false, result: { content: [], details: { id: 'run-1' } } });
  apply(working);
  // Pi emits the start before validation and tool hooks (agent-loop); Peeps rejects a blank message.
  apply({ type: 'tool_execution_start', toolCallId: 'blank', toolName: 'peeps_send', args: { id: 'run-1', message: '' } });
  apply({ type: 'tool_execution_end', toolCallId: 'blank', toolName: 'peeps_send', isError: true, result: { content: [{ type: 'text', text: 'Message must not be empty.' }] } });
  expect(peeps.backgroundTasks()).toMatchObject([{ id: 'run-1', toolCallId: 'a' }]);
  // A Stop while the next send awaits admission ends only the work Peeps had.
  apply({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'peeps_send', args: { id: 'run-1', message: 'B' } });
  apply({ type: 'entry_appended', entry: { type: 'custom', customType: 'peeps/run', data: { version: 1, run: { id: 'run-1', status: 'idle', activity: 'Idle · interrupted' } } } });
  apply({ type: 'tool_execution_end', toolCallId: 'b', toolName: 'peeps_send', isError: false, result: { content: [], details: { id: 'run-1', status: 'working' } } });
  apply(working);
  expect(cards.get('a')).toMatchObject({ status: 'cancelled', result: 'Interrupted' });
  expect(cards.get('b')?.status).toBe('running');
  expect(peeps.backgroundTasks()).toMatchObject([{ id: 'run-1', toolCallId: 'b' }]);
});

it('keeps an interrupt of resumed work off earlier work when the resuming receipt is saved after it', () => {
  const peeps = new PiPeepsSubagents();
  const cards = new Map<string, SubagentInfo>();
  const run = (status: string, activity = 'Working') => peeps.runEntry({ version: 1, run: { id: 'run-1', status, activity } });
  const record = (updates: SubagentInfo[]): void => { for (const card of updates) cards.set(card.id, card); };
  record(peeps.toolStarted('a', 'peeps_spawn', { label: 'probe', task: 'A' }));
  record(peeps.toolEnded('a', { text: '{}', details: { id: 'run-1' }, isError: false }));
  record(run('working'));
  record(run('idle', 'Idle'));
  // History order: Pi saves a parallel batch's tool results after the whole batch (agent-loop), so the child's
  // entries for B's work come before B's receipt.
  record(peeps.toolStarted('b', 'peeps_send', { id: 'run-1', message: 'B' }));
  record(run('working'));
  record(run('idle', 'Idle · interrupted'));
  record(peeps.toolEnded('b', { text: '{}', details: { id: 'run-1', status: 'working' }, isError: false }));
  expect(cards.get('a')?.status).toBe('running');
});

it.each<[string, SubagentInfo['status'], string]>([
  ['closed', 'cancelled', 'Closed'],
  ['failed', 'error', 'Failed'],
])('replays a run Peeps saved %s as %s', (status, expected, result) => {
  const peeps = new PiPeepsSubagents();
  peeps.rpcEvent({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'peeps_spawn', args: { label: 'probe', task: 'A' } });
  peeps.rpcEvent({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'peeps_spawn', isError: false, result: { content: [], details: { id: 'run-1' } } });
  expect(peeps.runEntry({ version: 1, run: { id: 'run-1', status } })).toMatchObject([{ id: 'a', status: expected, result }]);
});
