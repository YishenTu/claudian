import type { ProviderBackgroundTask } from '@/core/execution';
import type { SubagentInfo } from '@/core/types';
import { projectBackgroundTasks } from '@/features/chat/background-tasks/ChatBackgroundTask';
import type { TranscriptAgent } from '@/features/chat/rendering/subagents/transcriptAgents';

let position = 0;
function agent(identity: string, runs: Array<[toolCallId: string, status: SubagentInfo['status']]>, agentId?: string): TranscriptAgent {
  return {
    identity, ...(agentId ? { agentId } : {}), facts: [],
    runs: runs.map(([toolCallId, status]) => ({
      toolCallId, key: `m/${toolCallId}`, position: position++,
      info: { id: toolCallId, description: `Task ${identity}`, status, isExpanded: false, toolCalls: [] },
    })),
  };
}
const untracked = () => false;

it('leaves out work an agent launched, whether or not that agent still runs', () => {
  const { running } = projectBackgroundTasks([
    { id: 'shell', kind: 'shell', description: 'npm test', parentId: 'agent', since: 2 },
    { id: 'agent', kind: 'agent', description: 'Survey', since: 1 },
    { id: 'orphan', kind: 'shell', description: 'npm run watch', parentId: 'ended-agent', since: 3 },
  ], [], untracked);

  expect(running.map(task => task.description)).toEqual(['Survey']);
});

it('keeps an agent on one key from its live task to the finished list, where it lists newest first', () => {
  const survey = agent('native-survey', [['spawn-survey', 'running']], 'native-survey');
  const lint = agent('spawn-lint', [['spawn-lint', 'completed']]);
  const live: ProviderBackgroundTask = {
    id: 'task-1', kind: 'agent', agentId: 'native-survey', description: 'Survey', toolCallId: 'spawn-survey', since: 5,
  };

  const whileLive = projectBackgroundTasks([live], [survey, lint], untracked);
  expect(whileLive.running).toEqual([expect.objectContaining({
    key: 'agent:native-survey', origin: { kind: 'provider', taskId: 'task-1' }, agent: 'native-survey',
    state: { phase: 'running', since: 5 },
  })]);
  expect(whileLive.finished.map(task => task.key)).toEqual(['agent:spawn-lint']);

  // Its saved record still says running, but nothing lists or tracks it any more.
  const ended = projectBackgroundTasks([], [survey, lint], untracked);
  expect(ended.running).toEqual([]);
  expect(ended.finished.map(task => [task.key, task.state, task.origin])).toEqual([
    ['agent:spawn-lint', { phase: 'finished', status: 'completed' }, { kind: 'transcript' }],
    ['agent:native-survey', { phase: 'finished', status: 'orphaned' }, { kind: 'transcript' }],
  ]);
});

it('runs a tracked agent the provider does not list, without a provider origin', () => {
  const foreground = agent('spawn-fg', [['spawn-fg', 'running']]);
  const { running, finished } = projectBackgroundTasks([], [foreground], id => id === 'spawn-fg');
  expect(running).toEqual([expect.objectContaining({
    key: 'agent:spawn-fg', origin: { kind: 'transcript' }, run: 'm/spawn-fg', state: { phase: 'running', since: null },
  })]);
  expect(finished).toEqual([]);
});

it('shows a continued agent once, placed and described by its latest run', () => {
  const first = agent('thread-a', [['spawn-a', 'completed']], 'thread-a');
  const other = agent('spawn-b', [['spawn-b', 'completed']]);
  const continued: TranscriptAgent = { ...first, runs: [...first.runs, {
    toolCallId: 'send-a', key: 'm/send-a', position: position++,
    info: { id: 'send-a', description: 'Follow up', status: 'error', isExpanded: false, toolCalls: [] },
  }] };

  const { finished } = projectBackgroundTasks([], [continued, other], untracked);
  expect(finished.map(task => [task.key, task.description, task.run, task.state])).toEqual([
    ['agent:thread-a', 'Follow up', 'm/send-a', { phase: 'finished', status: 'error' }],
    ['agent:spawn-b', 'Task spawn-b', 'm/spawn-b', { phase: 'finished', status: 'completed' }],
  ]);
});

it('lists a live agent the transcript has no record of under its provider key, and never a shell as finished', () => {
  const { running, finished } = projectBackgroundTasks([
    { id: 'stray', kind: 'agent', agentId: 'unknown', description: 'Stray', since: 1 },
    { id: 'shell', kind: 'shell', description: 'npm run dev', since: 2 },
  ], [], untracked);
  expect(running.map(task => [task.key, task.agent])).toEqual([['provider:stray', null], ['provider:shell', null]]);
  expect(finished).toEqual([]);
});

it('keeps an agent on its first call\'s key when its native id arrives later, and lists it once', () => {
  const run = (agentId?: string): TranscriptAgent => ({
    identity: 'spawn-1', ...(agentId ? { agentId } : {}), facts: [],
    runs: [{ toolCallId: 'spawn-1', key: 'm/spawn-1', position: 0, info: { id: 'spawn-1', description: 'Survey', status: 'running', isExpanded: false, toolCalls: [], ...(agentId ? { agentId } : {}) } }],
  });
  const task: ProviderBackgroundTask = { id: 'task-1', kind: 'agent', agentId: 'native-1', description: 'Survey', toolCallId: 'spawn-1', since: 1 };

  // Before the spawn result names the agent, the live task still joins it by its card.
  const before = projectBackgroundTasks([task], [run()], id => id === 'spawn-1');
  expect(before.running.map(row => [row.key, row.origin.kind])).toEqual([['agent:spawn-1', 'provider']]);
  const after = projectBackgroundTasks([task], [run('native-1')], id => id === 'spawn-1');
  expect(after.running.map(row => [row.key, row.origin.kind])).toEqual([['agent:spawn-1', 'provider']]);
});

it('orders all running work by when it started, whichever source lists it', () => {
  const tracked = agent('spawn-fg', [['spawn-fg', 'running']]);
  const startedAt = { ...tracked, runs: tracked.runs.map(run => ({ ...run, info: { ...run.info, startedAt: 10 } })) };
  const { running } = projectBackgroundTasks([{ id: 'shell', kind: 'shell', description: 'npm run dev', since: 20 }],
    [startedAt], id => id === 'spawn-fg');
  expect(running.map(task => task.key)).toEqual(['agent:spawn-fg', 'provider:shell']);
});

it('lists an agent history restored as orphaned as orphaned, not as an error', () => {
  const restored = agent('spawn-async', [['spawn-async', 'error']]);
  const run = restored.runs[0];
  const orphaned = { ...restored, runs: [{ ...run, info: { ...run.info, asyncStatus: 'orphaned' as const } }] };
  const { finished } = projectBackgroundTasks([], [orphaned], untracked);
  expect(finished.map(task => task.state)).toEqual([{ phase: 'finished', status: 'orphaned' }]);
});

it('describes a live agent by its transcript record, which the provider refines after launch', () => {
  const survey = agent('native-survey', [['spawn-survey', 'running']], 'native-survey');
  const live: ProviderBackgroundTask = {
    id: 'task-1', kind: 'agent', agentId: 'native-survey', description: '/root/explore', toolCallId: 'spawn-survey', since: 5,
  };
  const { running } = projectBackgroundTasks([live], [survey], untracked);
  expect(running.map(task => task.description)).toEqual(['Task native-survey']);
});

it('counts one running agent when a finished agent shares its call id with a live one in another message', () => {
  const done = agent('a/call', [['call', 'completed']]);
  const live = agent('b/call', [['call', 'running']]);
  const { running, finished } = projectBackgroundTasks([], [done, live], id => id === 'call');
  expect(running.map(task => task.key)).toEqual(['agent:b/call']);
  expect(finished.map(task => task.key)).toEqual(['agent:a/call']);
});
