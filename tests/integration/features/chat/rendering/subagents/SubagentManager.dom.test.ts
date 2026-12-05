/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { parseCodexSessionContent } from '@test/helpers/providers/codex/parseCodexSessionContent';
import { testDate, testTime } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import fs from 'fs';
import { Component } from 'obsidian';
import { tmpdir } from 'os';
import { join } from 'path';

import { NOOP_TASK_RESULT_INTERPRETER } from '@/core/providers/NoopTaskResultInterpreter';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderSubagentLifecycleAdapter } from '@/core/providers/types';
import { TOOL_SUBAGENT } from '@/core/tools/toolNames';
import type { ChatMessage, SubagentInfo, ToolCallInfo } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';
import { ChatState } from '@/features/chat/state/ChatState';
import { StreamController } from '@/features/chat/turns/StreamController';
import { setLocale, t } from '@/i18n/i18n';
import { ClaudeTaskResultInterpreter } from '@/providers/claude/runtime/ClaudeTaskResultInterpreter';
import { CodexSubagentTracker } from '@/providers/codex/execution/CodexSubagentTracker';
import { codexSubagentLifecycleAdapter } from '@/providers/codex/normalization/codexSubagentNormalization';
import type { Thread } from '@/providers/codex/runtime/codexAppServerTypes';
import { CodexNotificationRouter } from '@/providers/codex/runtime/CodexNotificationRouter';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  setLocale('en');
  document.body.replaceChildren();
});

/** The one transcript card for an agent call. */
function agentCard(root: HTMLElement, toolId: string): HTMLElement {
  const cards = root.querySelectorAll<HTMLElement>(`.claudian-agent-tool-call[data-tool-id="${toolId}"]`);
  expect(cards).toHaveLength(1);
  return cards[0];
}

function cardHeader(card: HTMLElement): HTMLElement {
  return card.querySelector<HTMLElement>(':scope > .claudian-tool-header')!;
}

function cardStatus(card: HTMLElement): string | null {
  return cardHeader(card).querySelector('.claudian-tool-status')!.getAttribute('aria-label');
}

/** Expands the card when needed and returns what its body shows. */
function cardContent(card: HTMLElement): string {
  if (cardHeader(card).getAttribute('aria-expanded') !== 'true') fireEvent.click(cardHeader(card));
  return card.querySelector(':scope > .claudian-tool-content')!.textContent ?? '';
}

async function createCodexLifecycleView() {
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => {}, NOOP_TASK_RESULT_INTERPRETER);
  const tools: ToolCallInfo[] = [];
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), parent,
    undefined, undefined, () => ProviderRegistry.getCapabilities('codex'));
  const state = new ChatState();
  const stream = new StreamController({ plugin, state, renderer, subagentManager: manager,
    getMessagesEl: () => parent, getProviderId: () => 'codex', updateQueueIndicator: () => {} });
  const message: ChatMessage = {
    id: 'response', role: 'assistant', timestamp: testDate().getTime(), content: '', contentBlocks: [], toolCalls: tools,
  };
  state.addMessage(message);
  manager.readToolCallsFrom(id => state.findToolCall(id));
  state.currentContentEl = renderer.addMessage(message).querySelector('.claudian-message-content');
  let pending = Promise.resolve();
  const router = new CodexNotificationRouter(chunk => {
    pending = pending.then(() => stream.handleStreamChunk(chunk, message));
  }, '/workspace');
  cleanups.push(() => { stream.dispose(); manager.clear(); renderer.dispose(); });
  return { parent, manager, tools, router, renderer, message, stream, state, flush: () => pending };
}

it.each(['native', 'raw-first', 'canonical-first'])('keeps %s Codex identity, progress, and the final answer through close and a follow-up', async source => {
  const { parent, manager, tools, router, flush } = await createCodexLifecycleView();
  const notify = (id: string, tool: string, status: string, message: string | null) => {
    router.handleNotification('item/completed', {
      threadId: 'main', turnId: 'turn', item: {
        type: 'collabAgentToolCall', id, tool, status: 'completed', senderThreadId: 'main',
        receiverThreadIds: ['child'], prompt: tool === 'spawnAgent' ? 'Review the storage code.' : null,
        model: tool === 'spawnAgent' ? 'test-model' : null, reasoningEffort: tool === 'spawnAgent' ? 'high' : null,
        agentsStates: { child: { status, message } },
      },
    });
  };

  const rawSpawn = () => {
    router.handleNotification('rawResponseItem/completed', {
      threadId: 'main', turnId: 'turn', item: {
        type: 'function_call', call_id: 'spawn', name: 'spawn_agent',
        arguments: JSON.stringify({ message: 'Review the storage code.', agent_type: 'explorer', task_name: 'reviewer' }),
      },
    });
  };
  if (source === 'raw-first') rawSpawn();
  router.handleNotification('item/started', {
    threadId: 'main', turnId: 'turn', item: {
      type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', status: 'inProgress',
      prompt: 'Review the storage code.', model: 'test-model', reasoningEffort: 'high', receiverThreadIds: [], agentsStates: {},
    },
  });
  if (source === 'canonical-first') rawSpawn();
  notify('spawn', 'spawnAgent', 'running', null);
  await flush();
  expect(tools[0].subagent).toMatchObject({ agentId: 'child', prompt: 'Review the storage code.' });
  expect(tools[0].input.agent_type).toBe(source === 'native' ? undefined : 'explorer');
  expect(tools[0].input.task_name).toBe(source === 'native' ? undefined : 'reviewer');
  const card = agentCard(parent, 'spawn');
  // The card names the agent as its record does, including identity the raw call adds later.
  const identity = source === 'native' ? 'Codex subagent (test-model, high)' : 'reviewer (explorer, test-model, high)';
  expect(tools[0].subagent?.description).toBe(identity);
  expect(within(card).getByRole('button', { name: t('chat.subagentUI.openInPanel', { description: identity }) })).toBeDefined();

  notify('list', 'listAgents', 'running', 'Checking storage invariants.');
  await flush();
  expect(manager.getProgress('spawn')).toMatchObject({ summary: 'Checking storage invariants.' });
  expect(tools[0].subagent?.result).toBeUndefined();
  expect(tools[0].subagent).not.toHaveProperty('progress');
  expect(cardStatus(card)).toBe(t('chat.tools.status.running'));

  notify('wait', 'wait', 'completed', 'Storage invariants hold.');
  await flush();
  expect(cardContent(card)).toContain('Storage invariants hold.');
  const header = cardHeader(card);
  header.focus();
  notify('close', 'closeAgent', 'shutdown', null);
  await flush();
  expect(tools[0].subagent).toMatchObject({ status: 'completed', result: 'Storage invariants hold.' });
  expect(agentCard(parent, 'spawn')).toBe(card);
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Storage invariants hold.');
  expect(document.activeElement).toBe(header);
  notify('followup', 'followupTask', 'running', 'Checking the follow-up.');
  await flush();
  expect(tools[0].subagent).toMatchObject({ status: 'running', result: undefined });
  expect(manager.getProgress('spawn')).toMatchObject({ summary: 'Checking the follow-up.' });
  expect(cardStatus(card)).toBe(t('chat.tools.status.running'));
  expect(cardContent(card)).not.toContain('Storage invariants hold.');
  notify('cancel-followup', 'closeAgent', 'shutdown', null);
  await flush();
  expect(tools[0].subagent).toMatchObject({ status: 'error', result: 'Agent shut down' });
  expect(cardStatus(card)).toBe(t('chat.tools.status.error'));
  expect(cardContent(card)).toContain('Agent shut down');
  expect(await axe(parent)).toHaveNoViolations();
});

it.each(['native', 'raw'])('matches %s lifecycle updates to an agent with a task name and thread ID', async source => {
  const { parent, tools, router, renderer, message, flush } = await createCodexLifecycleView();
  for (const item of [
    { type: 'function_call', call_id: 'spawn', name: 'spawn_agent', arguments: '{"task_name":"reviewer","message":"Review"}' },
    { type: 'function_call_output', call_id: 'spawn', output: '{"task_name":"reviewer"}' },
  ]) router.handleNotification('rawResponseItem/completed', { threadId: 'main', turnId: 'turn', item });
  router.handleNotification('item/completed', {
    threadId: 'main', turnId: 'turn', item: {
      type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', status: 'completed',
      receiverThreadIds: ['child-thread'], agentsStates: { 'child-thread': { status: 'running', message: null } },
    },
  });
  await flush();
  expect(tools[0].subagent).toMatchObject({ agentId: 'child-thread', description: 'reviewer' });
  if (source === 'raw') {
    for (const item of [
      { type: 'function_call', call_id: 'wait', name: 'wait_agent', arguments: '{"targets":["reviewer"]}' },
      { type: 'function_call_output', call_id: 'wait', output: '{"status":{"reviewer":{"completed":"Review complete"}}}' },
    ]) router.handleNotification('rawResponseItem/completed', { threadId: 'main', turnId: 'turn', item });
  }
  router.handleNotification('item/completed', {
    threadId: 'main', turnId: 'turn', item: {
      type: 'collabAgentToolCall', id: 'wait', tool: 'wait', status: 'completed',
      receiverThreadIds: source === 'raw' ? [] : ['child-thread'],
      agentsStates: source === 'raw' ? {} : { 'child-thread': { status: 'completed', message: 'Review complete' } },
    },
  });
  await flush();
  expect(tools[0].subagent).toMatchObject({ status: 'completed', result: 'Review complete' });
  parent.replaceChildren();
  const retained = { ...message, contentBlocks: tools.map(tool => ({ type: 'tool_use' as const, toolId: tool.id })) };
  renderer.renderStoredMessage(retained, [retained], 0);
  const card = agentCard(parent, 'spawn');
  expect(within(card).getByRole('button', { name: t('chat.subagentUI.openInPanel', { description: 'reviewer' }) })).toBeDefined();
  expect(parent.querySelector('[data-tool-id="wait"]')).toBeNull();
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Review complete');
});

it.each(['live', 'history'] as const)('keeps raw Codex identity and completion details in %s cards', async mode => {
  const { parent, manager, tools, router, flush } = await createCodexLifecycleView();
  const calls = [
    { id: 'spawn', name: 'spawn_agent', input: { message: 'Review storage.', model: 'test-model-with-a-long-name', reasoning_effort: 'high', agent_type: 'explorer' },
      output: { agent_id: 'child', nickname: 'Ada' } },
    { id: 'wait', name: 'wait', input: { ids: ['child'] }, output: { status: { child: { completed: 'Storage is correct.' } } } },
    { id: 'close', name: 'close_agent', input: { id: 'child' }, output: { previous_status: { completed: 'Storage is correct.' } } },
  ];
  const payloads = calls.flatMap(call => [
    { type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.input) },
    { type: 'function_call_output', call_id: call.id, output: JSON.stringify(call.output) },
  ]);
  if (mode === 'live') {
    for (const item of payloads) {
      router.handleNotification('rawResponseItem/completed', { threadId: 'main', turnId: 'turn', item });
      if (item.type === 'function_call_output') {
        // Canonical snapshots must not replace richer raw output (including the nickname).
        router.handleNotification('item/completed', {
          threadId: 'main', turnId: 'turn', item: {
            type: 'collabAgentToolCall', id: item.call_id,
            tool: item.call_id === 'spawn' ? 'spawnAgent' : item.call_id === 'close' ? 'closeAgent' : 'wait',
            status: 'completed', receiverThreadIds: ['child'],
            agentsStates: { child: { status: item.call_id === 'spawn' ? 'running' : item.call_id === 'close' ? 'shutdown' : 'completed', message: null } },
          },
        });
      }
    }
    await flush();
  } else {
    const messages = parseCodexSessionContent(payloads.map((payload, index) => JSON.stringify({
      type: 'response_item', timestamp: testTime({ seconds: index }), payload,
    })).join('\n'));
    tools.push(...messages.flatMap(message => message.toolCalls ?? []));
    manager.updateLifecycleSpawn(tools[0], tools, codexSubagentLifecycleAdapter, parent);
  }
  expect(tools[0].subagent).toMatchObject({
    agentId: 'child', description: 'Ada (explorer, test-model-with-a-long-name, high)', prompt: 'Review storage.',
    result: 'Storage is correct.', status: 'completed',
  });
  const card = agentCard(parent, 'spawn');
  expect(within(card).getByRole('button', {
    name: t('chat.subagentUI.openInPanel', { description: 'Ada (explorer, test-model-with-a-long-name, high)' }),
  })).toBeDefined();
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Storage is correct.');
});

it.each((['live', 'history'] as const).flatMap(mode => [
  { mode, label: 'native error', native: { errored: 'Native agent failed.' }, status: 'error', result: 'Native agent failed.' },
  { mode, label: 'empty native error', native: { errored: '' }, status: 'error', result: 'Agent stopped' },
  { mode, label: 'completion without text', native: { completed: null }, status: 'completed', result: 'DONE' },
  { mode, label: 'missing agent', native: 'not_found', status: 'error', result: 'Agent not found' },
]))('settles $label in $mode Codex cards using raw native statuses', async ({ mode, native, status, result }) => {
  const { parent, manager, tools, router, flush } = await createCodexLifecycleView();
  const payloads = [
    { type: 'function_call', call_id: 'spawn-native', name: 'spawn_agent', arguments: '{"message":"Review.","agent_type":"explorer"}' },
    { type: 'function_call_output', call_id: 'spawn-native', output: '{"agent_id":"child"}' },
    { type: 'function_call', call_id: 'wait-native', name: 'wait', arguments: '{"ids":["child"]}' },
    { type: 'function_call_output', call_id: 'wait-native', output: JSON.stringify({ status: { child: native }, timed_out: false }) },
  ];
  if (mode === 'live') {
    for (const item of payloads) {
      router.handleNotification('rawResponseItem/completed', { threadId: 'main', turnId: 'turn', item });
      if (item.type === 'function_call_output') {
        router.handleNotification('item/completed', { threadId: 'main', turnId: 'turn', item: {
          type: 'collabAgentToolCall', id: item.call_id, tool: item.call_id === 'spawn-native' ? 'spawnAgent' : 'wait',
          status: 'completed', receiverThreadIds: ['child'],
          agentsStates: { child: { status: item.call_id === 'spawn-native' ? 'running' : status === 'completed' ? 'completed' : 'errored', message: null } },
        } });
      }
    }
    await flush();
  } else {
    const messages = parseCodexSessionContent(payloads.map((payload, index) => JSON.stringify({
      type: 'response_item', timestamp: testTime({ seconds: index }), payload,
    })).join('\n'));
    tools.push(...messages.flatMap(message => message.toolCalls ?? []));
    manager.updateLifecycleSpawn(tools[0], tools, codexSubagentLifecycleAdapter, parent);
  }
  expect(tools[0].subagent).toMatchObject({ status, result });
  const card = agentCard(parent, 'spawn-native');
  expect(cardStatus(card)).toBe(t(`chat.tools.status.${status as ToolCallInfo['status']}`));
  expect(cardContent(card)).toContain(result);
  expect(parent.querySelector('[data-tool-id="wait-native"]')).toBeNull();
  expect(await axe(parent)).toHaveNoViolations();
});

it.each(['raw-output', 'item-result', 'text-output'])(
  'combines %s acknowledgements with native follow-up state', async source => {
    const { parent, manager, tools, router, flush } = await createCodexLifecycleView();
    const complete = (id: string, tool: string, status: string, message: string | null, result?: unknown) => {
      router.handleNotification('item/completed', {
        threadId: 'main', turnId: 'turn', item: {
          type: 'collabAgentToolCall', id, tool, status: 'completed',
          receiverThreadIds: ['child'], agentsStates: { child: { status, message } }, result,
        },
      });
    };
    complete('spawn', 'spawnAgent', 'running', null);
    complete('wait', 'wait', 'completed', 'First answer');
    await flush();
    expect(tools[0].subagent).toMatchObject({ status: 'completed', result: 'First answer' });

    const acknowledgement = source === 'text-output' ? 'Queued follow-up' : { submission_id: 'submission' };
    if (source !== 'item-result') {
      for (const item of [
        { type: 'function_call', call_id: 'followup', name: 'send_input', arguments: '{"id":"child","message":"Check again"}' },
        { type: 'function_call_output', call_id: 'followup', output: typeof acknowledgement === 'string' ? acknowledgement : JSON.stringify(acknowledgement) },
      ]) router.handleNotification('rawResponseItem/completed', { threadId: 'main', turnId: 'turn', item });
    }
    complete('followup', 'sendInput', 'running', 'Checking the follow-up', source === 'item-result' ? acknowledgement : undefined);
    await flush();
    expect(tools[0].subagent).toMatchObject({ status: 'running', result: undefined });
    const card = agentCard(parent, 'spawn');
    expect(cardStatus(card)).toBe(t('chat.tools.status.running'));
    expect(cardContent(card)).not.toContain('First answer');
    expect(manager.getProgress('spawn')).toMatchObject({ summary: 'Checking the follow-up' });
    expect(tools.find(tool => tool.id === 'followup')?.result).toContain(source === 'text-output' ? 'Queued follow-up' : 'submission');
    complete('wait-again', 'wait', 'completed', 'Second answer');
    await flush();
    expect(tools[0].subagent).toMatchObject({ status: 'completed', result: 'Second answer' });
    expect(agentCard(parent, 'spawn')).toBe(card);
    expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
    expect(cardContent(card)).toContain('Second answer');
  },
);

it('honors provider lifecycle state and ignores late progress after completion', () => {
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => {}, NOOP_TASK_RESULT_INTERPRETER);
  const spawn: ToolCallInfo = { id: 'spawn', name: 'launch', input: {}, status: 'completed' };
  const close: ToolCallInfo = { id: 'close', name: 'close', input: { target: 'alias' }, status: 'running' };
  const tools = [spawn, close];
  const adapter: ProviderSubagentLifecycleAdapter = {
    protocol: 'lifecycle', isHiddenTool: () => true,
    isToolCallFullyOwned: (tool, identities) => identities.has(String(tool.input.target)),
    isSpawnTool: name => name === 'launch', isWaitTool: () => false, isCloseTool: name => name === 'close',
    resolveSpawnToolIds: (tool, identities) => {
      const id = identities.get(String(tool.input.target));
      return id ? [id] : [];
    },
    extractSpawnResult: () => ({ agentId: 'child', aliases: ['alias'] }),
    extractWaitResult: () => ({ statuses: {}, timedOut: false }),
    buildSubagentInfo: () => ({
      id: 'spawn', description: 'Provider task', agentId: 'child', isExpanded: false, toolCalls: [],
      status: close.status === 'completed' ? 'completed' : 'running',
      result: close.status === 'completed' ? 'Provider answer' : undefined,
    }),
    getProgress: () => ({ toolCallId: 'spawn', summary: 'Provider activity' }),
  };
  manager.updateLifecycleSpawn(spawn, tools, adapter, parent);
  expect(manager.getProgress('spawn')).toMatchObject({ summary: 'Provider activity' });
  const card = agentCard(parent, 'spawn');
  expect(cardStatus(card)).toBe(t('chat.tools.status.running'));
  manager.handleLifecycleResult(close, 'Closed', false, tools, adapter);
  manager.applyProgress({ toolCallId: 'spawn', summary: 'Late activity' });
  expect(manager.getProgress('spawn')?.summary).not.toBe('Late activity');
  expect(spawn.subagent).toMatchObject({ status: 'completed', result: 'Provider answer' });
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Provider answer');
});

it('normalizes a completed synchronous answer containing not-ready prose', () => {
  const manager = new SubagentManager(() => {}, new ClaudeTaskResultInterpreter());
  const parent = document.createElement('div');
  document.body.append(parent);
  manager.handleTaskToolUse('sync', { run_in_background: false, description: 'Deployment check' }, parent);
  manager.addSyncToolCall('sync', { id: 'read', name: 'Read', input: { file_path: 'note.md' }, status: 'running' });
  manager.addSyncToolCall('sync', { id: 'read', name: 'Read', input: { limit: 10 }, status: 'running' });
  manager.updateSyncToolResult('sync', 'read', {
    ...manager.getSyncSubagent('sync')!.toolCalls[0], status: 'completed', result: 'The note.',
  });
  expect(manager.getSyncSubagent('sync')?.toolCalls).toEqual([
    expect.objectContaining({ input: { file_path: 'note.md', limit: 10 }, status: 'completed', result: 'The note.' }),
  ]);
  const answer = 'Deployment is not ready.';
  const metadata = 'agentId: agent-sync\n<usage>total_tokens: 500</usage>';

  expect(manager.finalizeSyncSubagent('sync', `${answer}\n${metadata}`, false, { rawOutput: {
    status: 'completed', agentId: 'agent-sync',
    content: [{ type: 'text', text: answer }],
  } })).toMatchObject({ status: 'completed', result: answer });
  const card = agentCard(parent, 'sync');
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain(answer);
  expect(cardContent(card)).not.toContain('total_tokens');
});

it.each(['unrelated', 'running'] as const)('defers output-file recovery for %s results until an owned task completes', (state) => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'claudian-managed-output-'));
  const outputPath = join(directory, 'task.output');
  fs.writeFileSync(outputPath, JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'Recovered task answer' }] } }));
  const read = vi.spyOn(fs, 'readFileSync');
  const manager = new SubagentManager(() => {}, new ClaudeTaskResultInterpreter());
  const parent = document.createElement('div');
  document.body.append(parent);
  const launch = () => {
    manager.handleTaskToolUse('spawn', { run_in_background: true, description: 'Recovery job' }, parent);
    manager.handleTaskToolResult('spawn', 'agent_id: native-job');
    manager.handleAgentOutputToolUse({ id: 'output', name: 'TaskOutput', input: { task_id: 'native-job' }, status: 'running' });
  };
  const output = `<output>[Truncated. Full output: ${outputPath}]</output>`;

  try {
    if (state === 'running') launch();
    const result = manager.handleAgentOutputToolResult('output', `<status>${state}</status>${output}`, false);
    expect(result?.asyncStatus).toBe(state === 'running' ? 'running' : undefined);
    expect(read.mock.calls.some(([path]) => path === outputPath)).toBe(false);

    if (state === 'unrelated') launch();
    manager.handleAgentOutputToolUse({ id: 'completed-output', name: 'TaskOutput', input: { task_id: 'native-job' }, status: 'running' });
    expect(manager.handleAgentOutputToolResult('completed-output', output, false))
      .toMatchObject({ asyncStatus: 'completed', result: 'Recovered task answer' });
    const card = agentCard(parent, 'spawn');
    expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
    expect(cardContent(card)).toContain('Recovered task answer');
  } finally {
    read.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('renders and settles a managed task using provider-normalized mode, identity, and output', async () => {
  const interpreter = {
    ...NOOP_TASK_RESULT_INTERPRETER,
    describeTask: () => ({ mode: 'async' as const, description: 'Provider job', prompt: 'Find details' }),
    interpretLaunch: () => ({ mode: 'async' as const, agentId: 'native-job', result: 'Started' }),
    getOutputTaskId: () => 'native-job',
    interpretResult: () => ({ status: 'completed' as const, result: 'Provider answer' }),
  };
  const updates: SubagentInfo[] = [];
  const manager = new SubagentManager(info => updates.push({ ...info }), interpreter);
  const parent = document.createElement('div');
  document.body.append(parent);

  expect(manager.handleTaskToolUse('spawn', { opaqueLaunch: true }, parent).action).toBe('created_async');
  manager.handleTaskToolResult('spawn', { opaqueResult: true });
  manager.handleAgentOutputToolUse({ id: 'output', name: 'ProviderOutput', input: { opaqueIdentity: true }, status: 'running' });
  manager.handleAgentOutputToolResult('output', { opaqueOutput: true }, false);

  expect(updates.at(-1)).toMatchObject({ id: 'spawn', agentId: 'native-job', description: 'Provider job', result: 'Provider answer', asyncStatus: 'completed' });
  const card = agentCard(parent, 'spawn');
  expect(within(card).getByRole('button', { name: t('chat.subagentUI.openInPanel', { description: 'Provider job' }) })).toBeDefined();
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Provider answer');
  expect(await axe(parent)).toHaveNoViolations();
});


it('mirrors an async agent into the transcript before telling the task list it changed', () => {
  const interpreter = {
    ...NOOP_TASK_RESULT_INTERPRETER,
    describeTask: () => ({ mode: 'async' as const, description: 'Provider job', prompt: 'Find details' }),
    interpretLaunch: () => ({ mode: 'async' as const, agentId: 'native-job', result: 'Started' }),
    getOutputTaskId: () => 'native-job',
    interpretResult: () => ({ status: 'completed' as const, result: 'Provider answer' }),
  };
  // The transcript record the task list reads, as the stream router mirrors it.
  let transcript: SubagentInfo | undefined;
  const manager = new SubagentManager(info => { transcript = { ...info }; }, interpreter);
  const seen: Array<SubagentInfo['asyncStatus']> = [];
  manager.onRecordsChanged(scope => { if (scope === 'list') seen.push(transcript?.asyncStatus); });
  const parent = document.body.createDiv();

  manager.handleTaskToolUse('spawn', { opaqueLaunch: true }, parent);
  manager.handleTaskToolResult('spawn', { opaqueResult: true });
  manager.handleAgentOutputToolUse({ id: 'output', name: 'ProviderOutput', input: { opaqueIdentity: true }, status: 'running' });
  manager.handleAgentOutputToolResult('output', { opaqueOutput: true }, false);

  expect(seen.at(-1)).toBe('completed');
});

it('keeps a background card, its expansion, and focus on repeated tool snapshots', () => {
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => {}, new ClaudeTaskResultInterpreter());
  const input = { run_in_background: true, description: 'Research', prompt: 'Find details' };
  try {
    manager.handleTaskToolUse('async', input, parent);
    const card = agentCard(parent, 'async');
    const header = cardHeader(card);
    fireEvent.click(header);
    header.focus();
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(header);
    manager.handleTaskToolUse('async', input, parent);
    expect(agentCard(parent, 'async')).toBe(card);
    expect(document.activeElement).toBe(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
  } finally { manager.clear(); }
});

it.each(['before spawn', 'after spawn', 'native only'])('keeps native Codex session agent cards and records current with events %s, parent settlement, and follow-ups', async timing => {
  const view = await createCodexLifecycleView();
  let tracker = new CodexSubagentTracker(info => view.stream.subagents.handleSubagentUpdate(info), async () => {
    throw new Error('Child read unavailable');
  });
  const started = { type: 'subAgentActivity' as const, id: 'spawn', kind: 'started' as const,
    agentThreadId: 'child', agentPath: '/root/helper' };
  if (timing === 'before spawn') tracker.activity(started, 'parent-turn');
  view.router.handleNotification('rawResponseItem/completed', { threadId: 'parent', turnId: 'parent-turn', item: {
    type: 'function_call', call_id: 'spawn', name: 'spawn_agent',
    arguments: JSON.stringify({ task_name: 'helper', message: 'gAAAAAEncryptedPrompt==' }),
  } });
  await view.flush();
  if (timing !== 'before spawn') tracker.activity(started, 'parent-turn');
  view.router.handleNotification('item/completed', { threadId: 'parent', turnId: 'parent-turn', item: started });
  await view.flush();
  expect(view.parent.querySelectorAll('.claudian-agent-tool-call')).toHaveLength(1);
  agentCard(view.parent, 'spawn');
  expect(view.parent.textContent).not.toContain('gAAAAA');
  expect(view.tools[0].subagent?.prompt).not.toContain('gAAAAA');
  expect(view.parent.textContent).not.toContain('No prompt provided');
  expect(view.tools).toHaveLength(1);
  view.stream.resetStreamingState();
  view.renderer.renderMessages(view.state.messages, () => 'Hello');
  tracker.turnStarted('child', 'child-turn');
  for (const item of [
    { type: 'custom_tool_call', call_id: 'clock-call', name: 'exec', input: 'const t = await tools.clock__curr_time({}); text(t.current_time);' },
    { type: 'custom_tool_call_output', call_id: 'clock-call', output: [{ type: 'input_text', text: 'Clock result' }] },
  ]) tracker.handleNotification('child', 'child-turn', 'rawResponseItem/completed', { threadId: 'child', turnId: 'child-turn', item });
  tracker.turnCompleted('child', { id: 'child-turn', status: 'completed', error: null, items: [
    { type: 'agentMessage', id: 'answer', text: 'Ready.', phase: 'final_answer', memoryCitation: null },
  ] });
  expect(view.tools[0].subagent).toMatchObject({ status: 'completed', result: 'Ready.' });
  expect(view.tools[0].subagent?.toolCalls).toEqual([expect.objectContaining({ name: 'clock__curr_time', result: 'Clock result' })]);
  expect(cardContent(agentCard(view.parent, 'spawn'))).toContain('Ready.');
  // A reopened conversation already has raw-only child tools from history.
  tracker = new CodexSubagentTracker(info => view.stream.subagents.handleSubagentUpdate(info), async () => ({
    id: 'child', turns: [{ id: 'child-turn', status: 'completed', error: null, items: [
      { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'Ready.', memoryCitation: null },
    ] }],
  } as Thread));
  tracker.seed({ id: 'parent', turns: [{ id: 'parent-turn', status: 'completed', error: null,
    items: [started, { ...started, id: 'completed', kind: 'completed' }],
  }] } as Thread);
  tracker.activity({ ...started, id: 'idle-message', kind: 'interacted' }, 'later-parent-turn');
  await Promise.resolve();
  expect(view.tools[0].subagent?.toolCalls).toEqual([expect.objectContaining({ name: 'clock__curr_time', result: 'Clock result' })]);
  expect(view.tools[0].subagent).toMatchObject({ status: 'completed', result: 'Ready.' });
  expect(cardContent(agentCard(view.parent, 'spawn'))).toContain('Ready.');
  const laterMessage: ChatMessage = { id: 'later', role: 'assistant', content: '', timestamp: testDate().getTime(), toolCalls: [] };
  view.state.addMessage(laterMessage);
  view.state.currentContentEl = view.renderer.addMessage(laterMessage).querySelector('.claudian-message-content');
  const followup = { type: 'tool_use' as const, id: 'followup', name: 'followup_task', input: { target: 'helper', message: 'Run bash date' } };
  let followupWork = Promise.resolve();
  const followupRouter = new CodexNotificationRouter(chunk => {
    followupWork = followupWork.then(() => view.stream.handleStreamChunk(chunk, laterMessage));
  }, '/workspace');
  const emitFollowupRaw = () => {
    followupRouter.handleNotification('rawResponseItem/completed', { threadId: 'parent', turnId: 'later-parent-turn', item: {
      type: 'function_call', call_id: followup.id, name: followup.name, arguments: JSON.stringify(followup.input),
    } });
    return followupWork;
  };
  if (timing === 'after spawn') await emitFollowupRaw();
  const interaction = { ...started, id: 'followup', kind: 'interacted' as const };
  tracker.activity(interaction, 'later-parent-turn');
  followupRouter.handleNotification('item/completed', { threadId: 'parent', turnId: 'later-parent-turn', item: interaction });
  await followupWork;
  tracker.turnStarted('child', 'child-turn-2');
  if (timing === 'before spawn') await emitFollowupRaw();
  expect(view.tools[0].subagent).toMatchObject({ status: 'completed', result: 'Ready.' });
  expect(laterMessage.toolCalls![0].subagent).toMatchObject({ id: 'followup', status: 'running', toolCalls: [] });
  followupRouter.handleNotification('item/started', { threadId: 'parent', turnId: 'later-parent-turn', item: {
    type: 'collabAgentToolCall', id: 'native-wait', tool: 'wait', status: 'inProgress', senderThreadId: 'parent',
    receiverThreadIds: [], agentsStates: {},
  } });
  await followupWork;
  await view.stream.handleStreamChunk({ type: 'done' }, laterMessage);
  expect(view.state.currentContentEl!.querySelector('[data-tool-id="native-wait"]')).toBeNull();
  const followupHeader = cardHeader(agentCard(view.state.currentContentEl!, 'followup'));
  followupHeader.focus();
  const dateItems = timing === 'native only' ? [
    { type: 'commandExecution', id: 'date-call', command: "bash -lc 'date'", cwd: '/workspace',
      commandActions: [{ type: 'unknown', command: "bash -lc 'date'" }], status: 'completed',
      aggregatedOutput: 'Date result', exitCode: 0, durationMs: 1 },
  ] : [
    { type: 'custom_tool_call', call_id: 'date-call', name: 'exec', input: "text(await tools.exec_command({cmd: \"bash -lc 'date'\"}));" },
    { type: 'custom_tool_call_output', call_id: 'date-call', output: [{ type: 'input_text', text: 'Date result' }] },
  ];
  for (const item of dateItems) tracker.handleNotification('child', 'child-turn-2',
    item.type === 'commandExecution' ? 'item/completed' : 'rawResponseItem/completed',
    { threadId: 'child', turnId: 'child-turn-2', item });
  expect(laterMessage.toolCalls![0].subagent?.toolCalls).toEqual([expect.objectContaining({ name: 'Bash', result: 'Date result' })]);
  tracker.turnCompleted('child', { id: 'child-turn-2', status: 'completed', error: null, items: [
    { type: 'agentMessage', id: 'answer-2', text: 'Two.', phase: 'final_answer', memoryCitation: null },
  ] });
  expect(laterMessage.toolCalls![0].subagent).toMatchObject({ status: 'completed', result: 'Two.' });
  expect(document.activeElement).toBe(followupHeader);
  await view.stream.handleStreamChunk({ type: 'tool_result', id: 'followup', content: '' }, laterMessage);
  await view.stream.handleStreamChunk({ type: 'tool_use', id: 'wait', name: 'wait_agent', input: { targets: ['helper'] } }, laterMessage);
  await view.stream.handleStreamChunk({ type: 'tool_result', id: 'wait', content: 'aborted by user', isError: true }, laterMessage);
  const finalMessage: ChatMessage = { id: 'final-run', role: 'assistant', content: '', timestamp: testDate().getTime(), toolCalls: [] };
  view.state.addMessage(finalMessage);
  view.state.currentContentEl = view.renderer.addMessage(finalMessage).querySelector('.claudian-message-content');
  await view.stream.handleStreamChunk({ type: 'tool_use', id: 'followup-2', name: 'followup_task', input: { target: 'helper', message: 'One more run' } }, finalMessage);
  tracker.activity({ ...started, id: 'followup-2', kind: 'interacted' }, 'final-parent-turn');
  tracker.turnStarted('child', 'child-turn-3');
  tracker.turnCompleted('child', { id: 'child-turn-3', status: 'completed', error: null, items: [
    { type: 'agentMessage', id: 'answer-3', text: 'Three.', phase: 'final_answer', memoryCitation: null },
  ] });
  // Each run keeps its own record: the original holds the clock call, the follow-up the date call.
  expect(view.tools[0].subagent?.toolCalls.map(tool => tool.result)).toEqual(['Clock result']);
  expect(laterMessage.toolCalls![0].subagent?.toolCalls.map(tool => tool.result)).toEqual(['Date result']);
  expect(laterMessage.toolCalls![0].subagent?.prompt === 'Run bash date').toBe(timing !== 'native only');
  expect(finalMessage.toolCalls![0].subagent).toMatchObject({ status: 'completed', result: 'Three.' });
  const savedMessages = JSON.stringify(view.state.messages);
  for (const reload of [false, true]) {
    if (reload) view.renderer.renderMessages(view.state.messages, () => 'Hello');
    const original = view.parent.querySelector<HTMLElement>('[data-message-id="response"]')!;
    const later = view.parent.querySelector<HTMLElement>('[data-message-id="later"]')!;
    const final = view.parent.querySelector<HTMLElement>('[data-message-id="final-run"]')!;
    expect(view.parent.querySelectorAll('.claudian-agent-tool-call')).toHaveLength(3);
    for (const [message, id, answer] of [[original, 'spawn', 'Ready.'], [later, 'followup', 'Two.'], [final, 'followup-2', 'Three.']] as const) {
      const card = agentCard(message, id);
      expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
      expect(cardContent(card)).toContain(answer);
    }
    expect(cardContent(agentCard(later, 'followup'))).not.toContain('Ready.');
    expect(cardContent(agentCard(final, 'followup-2'))).not.toContain('Two.');
    expect(view.parent.textContent).not.toContain('aborted by user');
    expect(JSON.stringify(view.state.messages)).toBe(savedMessages);
    expect(await axe(view.parent)).toHaveNoViolations();
  }
});

async function createOpencodeView() {
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => {}, ProviderRegistry.getTaskResultInterpreter('opencode'));
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), parent,
    undefined, undefined, () => ProviderRegistry.getCapabilities('opencode'));
  const state = new ChatState();
  const stream = new StreamController({ plugin, state, renderer, subagentManager: manager,
    getMessagesEl: () => parent, getProviderId: () => 'opencode', updateQueueIndicator: () => {} });
  manager.readToolCallsFrom(id => state.findToolCall(id));
  const addMessage = (id: string): ChatMessage => {
    const message: ChatMessage = { id, role: 'assistant', timestamp: testDate().getTime(), content: '', contentBlocks: [], toolCalls: [] };
    state.addMessage(message);
    state.currentContentEl = renderer.addMessage(message).querySelector('.claudian-message-content');
    return message;
  };
  cleanups.push(() => { stream.dispose(); manager.clear(); renderer.dispose(); });
  return { parent, renderer, state, stream, addMessage };
}

it('runs OpenCode 2.3 spawns as background cards that each settle on their own completion', async () => {
  const view = await createOpencodeView();
  const message = view.addMessage('spawns');
  // OpenCode 2.3 spawn input carries no background flag; only the launch result reveals the mode.
  for (const [id, input] of [
    ['spawn', { description: 'Survey', prompt: 'Survey the vault', subagent_type: 'general' }],
    ['follow-up', { description: 'Follow up', prompt: 'Also check tags', subagent_type: 'general', task_id: 'ses_child' }],
  ] as const) {
    await view.stream.handleStreamChunk({ type: 'tool_use', id, name: TOOL_SUBAGENT, input }, message);
    await view.stream.handleStreamChunk({ type: 'tool_result', id, content: 'The subagent is working in the background (sessionID: ses_child). You will receive a <subagent> message when it goes idle.' }, message);
  }
  await view.stream.handleStreamChunk({ type: 'done' }, message);
  const survey = agentCard(view.parent, 'spawn');
  const followUp = agentCard(view.parent, 'follow-up');
  expect(message.toolCalls!.map(tool => tool.subagent?.mode)).toEqual(['async', 'async']);
  expect(cardStatus(survey)).toBe(t('chat.tools.status.running'));
  expect(cardStatus(followUp)).toBe(t('chat.tools.status.running'));
  await view.stream.subagents.handleAsyncSubagentCompletion({
    type: 'async_subagent_completion', providerSessionId: 'ses_parent', taskId: 'ses_child', toolUseId: 'follow-up', status: 'completed', result: 'Tags checked',
  });
  expect(cardStatus(followUp)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(followUp)).toContain('Tags checked');
  expect(cardStatus(survey)).toBe(t('chat.tools.status.running'));
  await view.stream.subagents.handleAsyncSubagentCompletion({
    type: 'async_subagent_completion', providerSessionId: 'ses_parent', taskId: 'ses_child', toolUseId: 'spawn', status: 'completed', result: 'Vault surveyed',
  });
  expect(cardStatus(survey)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(survey)).toContain('Vault surveyed');
  expect(cardContent(followUp)).not.toContain('Vault surveyed');
});

it('continues a foreground OpenCode spawn that native detaches as a background card', async () => {
  const view = await createOpencodeView();
  const message = view.addMessage('detached');
  // An OpenCode 2.2 foreground call becomes sync from its child's tool, then native detaches it to the background.
  await view.stream.handleStreamChunk({ type: 'tool_use', id: 'spawn', name: TOOL_SUBAGENT, input: { description: 'Survey', prompt: 'Survey the vault' } }, message);
  await view.stream.handleStreamChunk({ type: 'subagent_tool_use', subagentId: 'spawn', id: 'child-read', name: 'Read', input: { file_path: 'notes.md' } }, message);
  await view.stream.handleStreamChunk({ type: 'tool_result', id: 'spawn', content: 'The subagent is working in the background (sessionID: ses_child). You will be notified automatically when it finishes.' }, message);
  await view.stream.handleStreamChunk({ type: 'done' }, message);
  const card = agentCard(view.parent, 'spawn');
  expect(cardStatus(card)).toBe(t('chat.tools.status.running'));
  expect(message.contentBlocks).toContainEqual({ type: 'subagent', subagentId: 'spawn', mode: 'async' });
  await view.stream.subagents.handleAsyncSubagentCompletion({
    type: 'async_subagent_completion', providerSessionId: 'ses_parent', taskId: 'ses_child', toolUseId: 'spawn', status: 'completed', result: 'Vault surveyed',
  });
  expect(agentCard(view.parent, 'spawn')).toBe(card);
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Vault surveyed');
});

it('keeps each run of reused OpenCode subagents on its own card live and after reload', async () => {
  const view = await createOpencodeView();
  const runs = [
    { message: 'first', sync: 'Answer A' },
    { message: 'second', sync: 'Answer B' },
  ];
  for (const [index, run] of runs.entries()) {
    const message = view.addMessage(run.message);
    await view.stream.handleStreamChunk({ type: 'tool_use', id: `sync-${index}`, name: TOOL_SUBAGENT, input: { description: 'Worker', prompt: `Task ${index}` } }, message);
    await view.stream.handleStreamChunk({ type: 'tool_result', id: `sync-${index}`, content: `<subagent sessionID="ses_worker" state="completed">\n${run.sync}\n</subagent>` }, message);
    await view.stream.handleStreamChunk({ type: 'tool_use', id: `bg-${index}`, name: TOOL_SUBAGENT, input: { description: 'Surveyor', prompt: `Survey ${index}`, run_in_background: true } }, message);
    await view.stream.handleStreamChunk({ type: 'tool_result', id: `bg-${index}`, content: 'The subagent is working in the background (sessionID: ses_background)' }, message);
    await view.stream.handleStreamChunk({ type: 'done' }, message);
  }
  const runCalls = view.state.messages.flatMap(message => message.toolCalls ?? []);
  expect(runCalls.map(tool => [tool.id, tool.subagent?.agentId])).toEqual([
    ['sync-0', 'ses_worker'], ['bg-0', 'ses_background'], ['sync-1', 'ses_worker'], ['bg-1', 'ses_background'],
  ]);
  for (const reload of [false, true]) {
    if (reload) view.renderer.renderMessages(view.state.messages, () => 'Hello');
    expect(view.parent.querySelectorAll('.claudian-agent-tool-call')).toHaveLength(4);
    for (const [index, run] of runs.entries()) {
      const messageEl = view.parent.querySelector<HTMLElement>(`[data-message-id="${run.message}"]`)!;
      const sync = agentCard(messageEl, `sync-${index}`);
      expect(cardStatus(sync)).toBe(t('chat.tools.status.completed'));
      expect(cardContent(sync)).toContain(run.sync);
      expect(cardContent(sync)).not.toContain(runs[1 - index].sync);
      expect(cardStatus(agentCard(messageEl, `bg-${index}`))).toBe(t('chat.tools.status.running'));
    }
    expect(await axe(view.parent)).toHaveNoViolations();
  }
});

it.each(['sync', 'async', 'partial-sync'] as const)('records a %s task and its result without transcript elements', async mode => {
  const parent = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const state = new ChatState();
  const manager = new SubagentManager(info => stream.subagents.onAsyncSubagentStateChange(info), new ClaudeTaskResultInterpreter());
  const renderer = new MessageRenderer(plugin, new Component(), parent);
  const stream = new StreamController({ plugin, state, renderer, subagentManager: manager,
    getMessagesEl: () => parent, getProviderId: () => 'claude', updateQueueIndicator: () => {} });
  cleanups.push(() => { stream.dispose(); manager.clear(); renderer.dispose(); });
  const message: ChatMessage = { id: 'headless', role: 'assistant', timestamp: testDate().getTime(), content: '', contentBlocks: [], toolCalls: [] };
  state.addMessage(message);
  await stream.handleStreamChunk({ type: 'tool_use', id: 'task', name: TOOL_SUBAGENT,
    input: mode === 'partial-sync' ? {} : { description: 'Research', prompt: 'Read the note.', run_in_background: mode === 'async' } }, message);
  expect(manager.hasActiveAsyncSubagents()).toBe(mode === 'async');
  let childOutput: string | undefined;
  if (mode === 'async') {
    await stream.handleStreamChunk({ type: 'tool_result', id: 'task', content: 'agentId: child-123' }, message);
    await stream.subagents.handleAsyncSubagentCompletion({ type: 'async_subagent_completion', providerSessionId: 'session',
      taskId: 'child-123', status: 'completed', result: 'Research complete.' });

  } else {
    await stream.handleStreamChunk({ type: 'subagent_tool_use', subagentId: 'task', id: 'read', name: 'Read', input: { file_path: 'note.md' } }, message);
    await stream.handleStreamChunk({ type: 'subagent_tool_output', subagentId: 'task', id: 'read', content: 'The ' }, message);
    await stream.handleStreamChunk({ type: 'subagent_tool_output', subagentId: 'task', id: 'read', content: 'note.' }, message);
    childOutput = message.toolCalls?.[0].subagent?.toolCalls[0]?.result;
    await stream.handleStreamChunk({ type: 'subagent_tool_result', subagentId: 'task', id: 'read', content: 'The note.' }, message);
    await stream.handleStreamChunk({ type: 'tool_result', id: 'task', content: 'Research complete.' }, message);

  }
  expect(childOutput).toBe(mode === 'async' ? undefined : 'The note.');
  expect(manager.hasActiveAsyncSubagents()).toBe(false);
  expect(message.toolCalls?.[0].subagent).toMatchObject({ mode: mode === 'async' ? 'async' : 'sync',
    status: 'completed', result: 'Research complete.', toolCalls: mode === 'async' ? [] : [{ id: 'read', status: 'completed', result: 'The note.' }] });
  expect(parent.childElementCount).toBe(0);
  expect(message.contentBlocks).toEqual([{ type: 'subagent', subagentId: 'task', ...(mode === 'async' ? { mode: 'async' } : {}) }]);
  const model = JSON.stringify(message);
  manager.attachTaskView(message.toolCalls![0].subagent!, parent);
  const card = agentCard(parent, 'task');
  const description = mode === 'partial-sync' ? 'Subagent task' : 'Research';
  expect(within(card).getByRole('button', { name: t('chat.subagentUI.openInPanel', { description }) })).toBeDefined();
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Research complete.');
  expect(JSON.stringify(message)).toBe(model);
});


it('settles a managed sync task through child-tool completion with the full SDK result', async () => {
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => undefined, new ClaudeTaskResultInterpreter());
  cleanups.push(() => manager.clear());
  expect(manager.handleTaskToolUse('task-sdk', { run_in_background: false, description: 'Read report' }, parent).action)
    .toBe('created_sync');
  const card = agentCard(parent, 'task-sdk');
  expect(cardStatus(card)).toBe(t('chat.tools.status.running'));
  const tool: ToolCallInfo = { id: 'read-1', name: 'Read', input: { file_path: 'test.md' }, status: 'running', isExpanded: false };
  manager.addSyncToolCall('task-sdk', tool);
  manager.updateSyncToolResult('task-sdk', 'read-1', { ...tool, status: 'completed', result: 'file content' });
  expect(manager.getSyncSubagent('task-sdk')?.toolCalls).toEqual([
    expect.objectContaining({ id: 'read-1', input: { file_path: 'test.md' }, status: 'completed', result: 'file content' }),
  ]);

  const result = 'Full sync subagent result with multiple lines.\n\nSecond paragraph.';
  const info = manager.finalizeSyncSubagent('task-sdk', 'truncated', false, {
    rawOutput: { status: 'completed', content: [{ type: 'text', text: result }], agentId: 'sdk-agent' },
  });
  expect(info).toMatchObject({ id: 'task-sdk', status: 'completed', result });
  expect(manager.getSyncSubagent('task-sdk')).toBeUndefined();
  expect(agentCard(parent, 'task-sdk')).toBe(card);
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  expect(cardContent(card)).toContain('Second paragraph.');
  expect(cardContent(card)).toContain('Full sync subagent result with multiple lines.');
  expect(cardContent(card)).not.toContain('truncated');
  expect(await axe(parent)).toHaveNoViolations();
});


it.each(['sync', 'async'] as const)('opens and closes managed %s task cards by mouse and keyboard', async mode => {
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => undefined, new ClaudeTaskResultInterpreter());
  cleanups.push(() => manager.clear());
  manager.handleTaskToolUse('task', { description: 'Test task', run_in_background: mode === 'async' }, parent);
  const wrapper = agentCard(parent, 'task');
  const header = within(wrapper).getByRole('button', { name: /Test task - click to expand$/ });
  const content = wrapper.querySelector<HTMLElement>(':scope > .claudian-tool-content')!;
  expect(header.getAttribute('tabindex')).toBe('0');
  expect(header.getAttribute('aria-label')).toContain('click to expand');
  const expectExpanded = (expanded: boolean) => {
    expect(header.getAttribute('aria-expanded')).toBe(String(expanded));
    expect(wrapper.classList.contains('expanded')).toBe(expanded);
    expect(content.classList.contains('claudian-hidden')).toBe(!expanded);
  };
  expectExpanded(false);
  for (const input of ['click', 'Enter', ' '] as const) {
    if (input === 'click') fireEvent.click(header);
    else fireEvent.keyDown(header, { key: input });
    expectExpanded(true);
    if (input === 'click') fireEvent.click(header);
    else fireEvent.keyDown(header, { key: input === 'Enter' ? ' ' : 'Enter' });
    expectExpanded(false);
  }
  expect(await axe(parent)).toHaveNoViolations();
});


it('localizes managed task card controls while preserving native content and progress', async () => {
  const englishOpen = t('chat.subagentUI.openInPanel', { description: 'Native task' });
  const englishRunning = t('chat.tools.status.running');
  setLocale('zh-CN');
  expect(t('chat.subagentUI.openInPanel', { description: 'Native task' })).not.toBe(englishOpen);
  expect(t('chat.tools.status.running')).not.toBe(englishRunning);
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => undefined, new ClaudeTaskResultInterpreter());
  cleanups.push(() => manager.clear());
  manager.handleTaskToolUse('localized', { description: 'Native task', prompt: 'Native prompt', run_in_background: false }, parent);
  const card = agentCard(parent, 'localized');
  expect(within(card).getByRole('button', { name: t('chat.subagentUI.openInPanel', { description: 'Native task' }) })).toBeDefined();
  expect(cardStatus(card)).toBe(t('chat.tools.status.running'));
  const child: ToolCallInfo = { id: 'native-read', name: 'Read', input: { file_path: 'native.md' }, status: 'running' };
  manager.addSyncToolCall('localized', child);
  manager.updateSyncToolResult('localized', child.id, { ...child, status: 'completed', result: 'Native child output' });
  expect(manager.getSyncSubagent('localized')?.toolCalls).toEqual([expect.objectContaining({ result: 'Native child output' })]);
  // Fields an update omits keep their last values; progress stays native data for the task panel to format.
  manager.applyProgress({ toolCallId: 'localized', lastToolName: 'Read', toolUses: 1, totalTokens: 999, durationMs: 1500 });
  manager.applyProgress({ toolCallId: 'localized', toolUses: 2, totalTokens: 1000 });
  manager.applyProgress({ toolCallId: 'localized', totalTokens: 100000, summary: 'Native summary' });
  expect(manager.getProgress('localized')).toEqual({
    toolCallId: 'localized', lastToolName: 'Read', toolUses: 2, totalTokens: 100000, durationMs: 1500, summary: 'Native summary',
  });
  const info = manager.finalizeSyncSubagent('localized', 'Native result', false);
  expect(info).toMatchObject({ description: 'Native task', prompt: 'Native prompt', result: 'Native result' });
  expect(cardStatus(card)).toBe(t('chat.tools.status.completed'));
  fireEvent.keyDown(cardHeader(card), { key: ' ' });
  expect(cardHeader(card).getAttribute('aria-expanded')).toBe('true');
  expect(cardContent(card)).toContain('Native result');
  expect(await axe(parent)).toHaveNoViolations();
});

it.each([
  { label: 'orphaned without a result', info: { status: 'error', asyncStatus: 'orphaned' }, status: 'error', expected: () => t('chat.subagentUI.orphanedResult') },
  { label: 'orphaned with a native result', info: { status: 'error', asyncStatus: 'orphaned', result: 'Conversation ended early' }, status: 'error', expected: () => 'Conversation ended early' },
  { label: 'completed without a result', info: { status: 'completed' }, status: 'completed', expected: () => t('chat.tools.noResult') },
  { label: 'completed with a native result', info: { status: 'completed', result: 'DONE' }, status: 'completed', expected: () => 'DONE' },
  { label: 'errored without a result', info: { status: 'error' }, status: 'error', expected: () => t('chat.tools.noResult') },
  { label: 'errored with a native result', info: { status: 'error', result: 'ERROR' }, status: 'error', expected: () => 'ERROR' },
] as const)('settles a background card $label with localized fallbacks only', async ({ info, status, expected }) => {
  setLocale('zh-CN');
  const parent = document.body.createDiv();
  const manager = new SubagentManager(() => undefined, new ClaudeTaskResultInterpreter());
  cleanups.push(() => manager.clear());
  const record: SubagentInfo = { id: 'settled', description: 'Native task', mode: 'async', isExpanded: false, toolCalls: [], ...info };
  const saved = JSON.stringify(record);
  manager.attachTaskView(record, parent);
  const card = agentCard(parent, 'settled');
  expect(cardStatus(card)).toBe(t(`chat.tools.status.${status}`));
  expect(cardContent(card)).toContain(expected());
  expect(JSON.stringify(record)).toBe(saved);
  expect(await axe(parent)).toHaveNoViolations();
});
