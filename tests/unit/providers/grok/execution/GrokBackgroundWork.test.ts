import { GrokBackgroundWork } from '@/providers/grok/execution/GrokBackgroundWork';

function spawnCall(toolCallId: string, description: string) {
  return { sessionUpdate: 'tool_call', toolCallId, title: 'spawn_subagent', rawInput: { prompt: 'Probe', description } };
}

function spawned(subagentId: string, description: string) {
  return { sessionUpdate: 'subagent_spawned', subagent_id: subagentId, subagent_type: 'general-purpose', description };
}

it('names the card of a foreground subagent, whose launch result never names it, by its one running spawn', () => {
  const onSubagentSettled = vi.fn();
  const work = new GrokBackgroundWork({ onChange: () => undefined, onSubagentSettled });
  work.observe(spawnCall('call-1', 'probe sleeper'));
  work.observe(spawned('sub-1', 'probe sleeper'));
  expect(work.tasks).toEqual([expect.objectContaining({ id: 'sub-1', agentId: 'sub-1', toolCallId: 'call-1' })]);

  // A foreground spawn settles through its own result, not through the subagent's finish.
  work.observe({ sessionUpdate: 'subagent_finished', subagent_id: 'sub-1', status: 'completed', output: 'ok' });
  expect(work.tasks).toEqual([]);
  expect(onSubagentSettled).not.toHaveBeenCalled();
});

it('leaves a subagent without a card while two running spawns share its description', () => {
  const work = new GrokBackgroundWork({ onChange: () => undefined, onSubagentSettled: () => undefined });
  work.observe(spawnCall('call-1', 'probe'));
  work.observe(spawnCall('call-2', 'probe'));
  work.observe(spawned('sub-1', 'probe'));
  expect(work.tasks).toEqual([expect.not.objectContaining({ toolCallId: expect.anything() })]);
});

it('does not bind a spawn whose call already ended', () => {
  const work = new GrokBackgroundWork({ onChange: () => undefined, onSubagentSettled: () => undefined });
  work.observe(spawnCall('call-1', 'probe'));
  work.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' });
  work.observe(spawned('sub-1', 'probe'));
  expect(work.tasks).toEqual([expect.not.objectContaining({ toolCallId: expect.anything() })]);
});
