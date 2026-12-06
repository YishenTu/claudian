import { GrokBackgroundWork } from '@/providers/grok/execution/GrokBackgroundWork';

function spawnCall(toolCallId: string, description: string) {
  return { sessionUpdate: 'tool_call', toolCallId, title: 'spawn_subagent', rawInput: { prompt: 'Probe', description } };
}

function spawned(subagentId: string, description: string) {
  return { sessionUpdate: 'subagent_spawned', subagent_id: subagentId, subagent_type: 'general-purpose', description };
}

it('names the card of a foreground subagent, whose launch result never names it, by its one running spawn', () => {
  const onSubagentUpdated = vi.fn();
  const work = new GrokBackgroundWork({ onChange: () => undefined, onSubagentUpdated });
  work.observe(spawnCall('call-1', 'probe sleeper'));
  work.observe(spawned('sub-1', 'probe sleeper'));
  expect(work.tasks).toEqual([expect.objectContaining({ id: 'sub-1', agentId: 'sub-1', toolCallId: 'call-1' })]);

  // A foreground spawn settles through its own result, not through the subagent's finish.
  work.observe({ sessionUpdate: 'subagent_finished', subagent_id: 'sub-1', status: 'completed', output: 'ok' });
  expect(work.tasks).toEqual([]);
  expect(onSubagentUpdated).not.toHaveBeenCalled();
});

it('leaves a subagent without a card while two running spawns share its description', () => {
  const work = new GrokBackgroundWork({ onChange: () => undefined, onSubagentUpdated: () => undefined });
  work.observe(spawnCall('call-1', 'probe'));
  work.observe(spawnCall('call-2', 'probe'));
  work.observe(spawned('sub-1', 'probe'));
  expect(work.tasks).toEqual([expect.not.objectContaining({ toolCallId: expect.anything() })]);
});

it('does not bind a spawn whose call already ended', () => {
  const work = new GrokBackgroundWork({ onChange: () => undefined, onSubagentUpdated: () => undefined });
  work.observe(spawnCall('call-1', 'probe'));
  work.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' });
  work.observe(spawned('sub-1', 'probe'));
  expect(work.tasks).toEqual([expect.not.objectContaining({ toolCallId: expect.anything() })]);
});

it('shows the calls a background subagent runs after its turn, and keeps them in the outcome it settles with', () => {
  const onSubagentUpdated = vi.fn();
  const work = new GrokBackgroundWork({ onChange: () => undefined, onSubagentUpdated });
  work.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed',
    rawOutput: { type: 'Text', text: 'Subagent started in background.\nsubagent_id: sub-1' } });
  work.observe(spawned('sub-1', 'probe'));
  // Another session's update is not the subagent's.
  expect(work.observeSubagentSession('other', { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'read_file', rawInput: {} })).toBe(false);

  expect(work.observeSubagentSession('sub-1', { sessionUpdate: 'tool_call', toolCallId: 'child-1', title: 'run_terminal_command',
    rawInput: { command: 'echo hi' } })).toBe(true);
  expect(onSubagentUpdated).toHaveBeenLastCalledWith(expect.objectContaining({
    id: 'call-1', agentId: 'sub-1', mode: 'async', asyncStatus: 'running', status: 'running',
    toolCalls: [expect.objectContaining({ id: 'child-1', name: 'Bash', status: 'running' })],
  }));
  work.observeSubagentSession('sub-1', { sessionUpdate: 'tool_call_update', toolCallId: 'child-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] });
  work.observe({ sessionUpdate: 'subagent_finished', subagent_id: 'sub-1', status: 'completed', output: 'done' });

  expect(onSubagentUpdated).toHaveBeenLastCalledWith(expect.objectContaining({
    id: 'call-1', mode: 'async', asyncStatus: 'completed', status: 'completed', result: 'done',
    toolCalls: [expect.objectContaining({ id: 'child-1', status: 'completed', result: 'hi' })],
  }));
  // Its session's later updates are no longer the subagent's.
  expect(work.observeSubagentSession('sub-1', { sessionUpdate: 'tool_call', toolCallId: 'late', title: 'read_file', rawInput: {} })).toBe(false);
});
