import '@/providers';

import type { ProviderId } from '@/core/providers/types';
import type { ChatMessage, SubagentInfo, ToolCallInfo } from '@/core/types';
import { collectTranscriptAgents, refreshTranscriptAgent } from '@/features/chat/rendering/subagents/transcriptAgents';

function record(id: string, fields: Partial<SubagentInfo> = {}): SubagentInfo {
  return { id, description: `Agent ${id}`, status: 'completed', isExpanded: false, toolCalls: [], ...fields };
}

function reply(id: string, toolCalls: ToolCallInfo[]): ChatMessage {
  return { id, role: 'assistant', content: '', timestamp: 0, toolCalls };
}

const shell: ToolCallInfo = { id: 'shell', name: 'Bash', input: { command: 'ls' }, status: 'completed' };

it.each<[ProviderId, ToolCallInfo[], Array<[agentId: string | null, runs: string[]]>]>([
  ['claude', [
    // A stored Agent call without its record still stands for the agent it started.
    { id: 'agent-call', name: 'Agent', input: { description: 'Survey', prompt: 'Survey' }, status: 'completed', result: 'Done' },
    shell,
  ], [[null, ['agent-call']]]],
  ['antigravity', [
    { id: 'plain', name: 'spawn_agent', input: {}, status: 'completed' },
    { id: 'spawn', name: 'spawn_agent', input: {}, status: 'completed', subagent: record('spawn', { agentId: 'child' }) },
  ], [['child', ['spawn']]]],
  ['codex', [
    { id: 'spawn', name: 'spawn_agent', input: { message: 'Explore' }, status: 'completed',
      subagent: record('spawn', { agentId: 'thread-1', lifecycleSource: 'session' }) },
    { id: 'wait', name: 'wait_agent', input: { targets: ['thread-1'] }, status: 'completed' },
    shell,
  ], [['thread-1', ['spawn']]]],
  ['opencode', [
    { id: 'task-call', name: 'Agent', input: { description: 'Review' }, status: 'completed',
      subagent: record('task-call', { agentId: 'ses_child' }) },
  ], [['ses_child', ['task-call']]]],
  ['deepseek', [
    { id: 'spawn', name: 'spawn_agent', input: { description: 'Review' }, status: 'completed', result: 'started subagent child',
      subagent: record('spawn', { agentId: 'child-session', lifecycleSource: 'session' }) },
  ], [['child-session', ['spawn']]]],
  ['grok', [
    // Grok names a background agent in its launch output, which its adapter reads.
    { id: 'spawn', name: 'spawn_subagent', input: { description: 'Probe' }, status: 'completed',
      result: 'Subagent started in background.', providerPayload: { rawOutput: { type: 'Text', text: 'Subagent started in background.\nsubagent_id: sub-1' } } },
  ], [['sub-1', ['spawn']]]],
  ['pi', [
    { id: 'spawn', name: 'peeps_spawn', input: { label: 'probe' }, status: 'completed',
      subagent: record('spawn', { agentId: 'run-1', lifecycleSource: 'session' }) },
    { id: 'send', name: 'peeps_send', input: { id: 'run-1' }, status: 'completed',
      subagent: record('send', { agentId: 'run-1', lifecycleSource: 'session' }) },
  ], [['run-1', ['spawn', 'send']]]],
])('%s: groups the agent calls the main thread made by native agent id', (providerId, toolCalls, expected) => {
  const agents = collectTranscriptAgents(providerId, [reply('a', toolCalls)]);
  expect(agents.map(agent => [agent.agentId ?? null, agent.runs.map(run => run.toolCallId)])).toEqual(expected);
  // An agent keeps its first run's key as its identity, whether or not the provider names it.
  expect(agents.map(agent => agent.identity)).toEqual(expected.map(([, runs]) => `a/${runs[0]}`));
});

it('joins a Codex follow-up to the agent its spawn started, in a later reply', () => {
  const agents = collectTranscriptAgents('codex', [
    reply('a', [{ id: 'spawn', name: 'spawn_agent', input: { message: 'Explore' }, status: 'completed',
      subagent: record('spawn', { agentId: 'thread-1', lifecycleSource: 'session' }) }]),
    reply('b', [{ id: 'send', name: 'send_input', input: { id: 'thread-1' }, status: 'completed',
      subagent: record('send', { agentId: 'thread-1', lifecycleSource: 'session' }) }]),
  ]);
  expect(agents.map(agent => [agent.identity, agent.agentId, agent.runs.map(run => [run.toolCallId, run.position])])).toEqual([
    ['a/spawn', 'thread-1', [['spawn', 0], ['send', 1]]],
  ]);
});

it('leaves out agents a subagent spawned', () => {
  const nested: ToolCallInfo = { id: 'nested', name: 'Agent', input: { description: 'Inner' }, status: 'completed' };
  const agents = collectTranscriptAgents('claude', [
    reply('a', [{ id: 'outer', name: 'Agent', input: { description: 'Outer' }, status: 'completed',
      subagent: record('outer', { toolCalls: [nested] }) }]),
  ]);
  expect(agents.map(agent => agent.identity)).toEqual(['a/outer']);
});

it('keeps the outcome Grok reports for a background agent over a later wait, as its card does', () => {
  const spawn: ToolCallInfo = {
    id: 'spawn', name: 'spawn_subagent', input: { description: 'Probe' }, status: 'completed', result: 'Subagent started in background.',
    subagent: record('spawn', { agentId: 'sub-1', lifecycleSource: 'session', mode: 'async', asyncStatus: 'completed', result: 'Probe found it' }),
  };
  const wait: ToolCallInfo = { id: 'wait', name: 'wait_subagent', input: { task_id: 'sub-1' }, status: 'error', result: 'timed out' };
  const [agent] = collectTranscriptAgents('grok', [reply('a', [spawn, wait])]);
  expect(agent.runs.map(run => [run.info.status, run.info.result])).toEqual([['completed', 'Probe found it']]);
});

it('shows a tracked agent\'s live record rather than one rebuilt from its calls', () => {
  const live = record('spawn', { agentId: 'thread-1', status: 'running', result: undefined });
  const spawn: ToolCallInfo = { id: 'spawn', name: 'spawn_agent', input: { message: 'Explore' }, status: 'completed', result: '{"agent_id":"thread-1"}', subagent: live };
  const [tracked] = collectTranscriptAgents('codex', [reply('a', [spawn])], id => id === 'spawn');
  expect(tracked.runs[0].info).toBe(live);
});

it.each<[ProviderId, ToolCallInfo, string[]]>([
  ['claude', { id: 'call', name: 'Agent', input: { description: 'Survey', prompt: 'Survey', subagent_type: 'Explore', model: 'opus' }, status: 'completed' }, ['Explore', 'opus']],
  ['opencode', { id: 'call', name: 'Agent', input: { description: 'Review', subagent_type: 'general' }, status: 'completed' }, ['general']],
  ['grok', { id: 'call', name: 'spawn_subagent', input: { description: 'Probe', subagent_type: 'explore' }, status: 'completed' }, ['explore']],
  ['pi', { id: 'call', name: 'peeps_spawn', input: { label: 'probe', task: 'Look', model: { provider: 'anthropic', id: 'claude-haiku' } }, status: 'completed',
    subagent: record('call', { agentId: 'run-1', lifecycleSource: 'session' }) }, ['claude-haiku']],
  // Codex names the role, model and effort in the description itself.
  ['codex', { id: 'call', name: 'spawn_agent', input: { message: 'Explore', agent_type: 'explorer', model: 'gpt-5' }, status: 'completed' }, []],
])('%s: carries the facts its provider states about the agent a spawn started', (providerId, toolCall, facts) => {
  const [agent] = collectTranscriptAgents(providerId, [reply('a', [toolCall])]);
  expect(agent.facts).toEqual(facts);
});

it('keeps each run of an OpenCode follow-up that reuses the spawn\'s call id, by the message that holds it', () => {
  const run = (result: string): ToolCallInfo => ({ id: 'call', name: 'Agent', input: { description: 'Review' }, status: 'completed',
    subagent: record('call', { agentId: 'ses_child', result }) });
  const messages = [reply('a', [run('Vault surveyed.')]), reply('b', [run('Checked again.')])];
  const [agent] = collectTranscriptAgents('opencode', messages);
  expect(new Set(agent.runs.map(entry => entry.key)).size).toBe(2);
  const refreshed = refreshTranscriptAgent('opencode', messages, agent, () => false);
  expect(refreshed.runs.map(entry => entry.info.result)).toEqual(['Vault surveyed.', 'Checked again.']);
});

it('tells apart agents whose calls reuse one id in different messages, named or not', () => {
  const named = (agentId: string): ToolCallInfo => ({ id: 'call', name: 'Agent', input: { description: agentId }, status: 'completed',
    subagent: record('call', { agentId }) });
  const opencode = collectTranscriptAgents('opencode', [reply('a', [named('ses_a')]), reply('b', [named('ses_b')])]);
  expect(opencode.map(agent => [agent.agentId, agent.identity])).toEqual([['ses_a', 'a/call'], ['ses_b', 'b/call']]);

  const unnamed: ToolCallInfo = { id: 'call', name: 'Agent', input: { description: 'Survey', prompt: 'Survey' }, status: 'completed', result: 'Done' };
  const claude = collectTranscriptAgents('claude', [reply('a', [unnamed]), reply('b', [unnamed])]);
  expect(claude.map(agent => agent.identity)).toEqual(['a/call', 'b/call']);
});
