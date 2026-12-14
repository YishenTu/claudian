// @test-ci {"native":true,"inputs":["tests/helpers/providers/opencode/OpencodeNativePeer.cjs"]}
import * as path from 'node:path';

import { ASYNC_WAIT_TIMEOUT_MS } from '@test/helpers/async';
import { createForkTestEnvironment } from '@test/helpers/features/chat/ProviderForkTestHarness';
import { createFixture, request } from '@test/helpers/providers/opencode/OpencodeHTTPExecutionFixture';
import { writeOpencodeNativePeer } from '@test/helpers/providers/opencode/OpencodeNativePeer';

import { type ProviderExecutionEvent, ProviderExecutionLifecycleRegistry, type ProviderSessionEvent } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import { providerOutputEventToStreamChunk } from '@/features/chat/rendering/providerOutputChunks';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { OpencodeExecutionBackend } from '@/providers/opencode/execution/OpencodeExecutionBackend';
import { OpencodeServerService } from '@/providers/opencode/http/OpencodeServerService';
import { opencodeProviderRegistration } from '@/providers/opencode/registration';

registerProviderModules([claudeProviderRegistration, opencodeProviderRegistration]);

it('delivers child completion and automatic parent replies after the requested turn', async () => {
  const f = await createFixture();
  const events: ProviderSessionEvent[] = [];
  let completed!: () => void;
  const background = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => { events.push(event); if (event.type === 'background_turn_completed') completed(); });
  try {
    const requested = [];
    for await (const event of f.session.execute(request('background')).events) requested.push(event);
    expect(requested.at(-1)?.type).toBe('turn_completed');
    expect(requested).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'tool_completed', content: 'Child read result', toolScope: { kind: 'subagent', subagentId: 'tool_child' } })]));
    const childCompletion = requested.find(event => event.type === 'tool_completed' && event.content === 'Child read result')!;
    expect(providerOutputEventToStreamChunk(childCompletion)).toMatchObject({
      type: 'subagent_tool_result', subagentId: 'tool_child',
      providerPayload: { rawOutput: { content: [{ type: 'text', text: 'Child read result' }] } },
    });
    await background;
    // Child activity reaches the parent card as display-only session progress.
    expect(events.flatMap(event => event.type === 'subagent_progress' ? [event.progress] : [])).toEqual([
      expect.objectContaining({ toolCallId: 'tool_child', toolUses: 1, lastToolName: 'Read' }),
      expect.objectContaining({ toolCallId: 'tool_child', toolUses: 1, lastToolName: 'Read', totalTokens: 1500, durationMs: expect.any(Number) }),
    ]);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text_delta', text: 'Automatic reply', scope: expect.objectContaining({ kind: 'background' }) }),
    ]));
    expect(events.filter(event => event.type === 'async_subagent_completed')).toEqual([
      expect.objectContaining({ subagentId: 'ses_child', toolCallId: 'tool_child', result: 'Child result', status: 'completed' }),
    ]);
  } finally { await f.dispose(); }
});

it.each([
  { text: 'background-shell', version: '2.3' },
  { text: 'background-shell-2.4', version: '2.4' },
])('reports a finished background shell in the automatic reply it wakes on OpenCode $version', async ({ text }) => {
  const f = await createFixture();
  const events: ProviderSessionEvent[] = [];
  let completed!: () => void;
  const background = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => { events.push(event); if (event.type === 'background_turn_completed') completed(); });
  try {
    const requested: ProviderExecutionEvent[] = [];
    for await (const event of f.session.execute(request(text)).events) requested.push(event);
    expect(requested.filter(event => event.type === 'task_notification')).toEqual([]);
    await background;
    const notification = events.findIndex(event => event.type === 'task_notification');
    expect(events[notification]).toMatchObject({
      content: '```sh\nnpm test\n```\n\n```text\nok 3 tests\n\n\nExit code: 4\n```',
      scope: expect.objectContaining({ kind: 'background' }),
    });
    expect(notification).toBeLessThan(events.findIndex(event => event.type === 'text_delta' && event.text === 'Automatic reply'));
  } finally { await f.dispose(); }
});

it.each([
  { text: 'background-rerun', version: '2.3', result: 'Child result' },
  { text: 'background-rerun-legacy', version: '2.2', result: 'Child waiting' },
])('completes a child that idles with a background shell when OpenCode $version reports it done', async ({ text, result }) => {
  const f = await createFixture();
  const events: ProviderSessionEvent[] = [];
  let completed!: () => void;
  const background = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => { events.push(event); if (event.type === 'text_delta' && event.text === 'Automatic reply') completed(); });
  try {
    for await (const event of f.session.execute(request(text)).events) {
      if (event.type === 'execution_error') throw new Error(event.message);
    }
    await background;
    expect(events.filter(event => event.type === 'async_subagent_completed')).toEqual([
      expect.objectContaining({ subagentId: 'ses_child', toolCallId: 'tool_child', result, status: 'completed' }),
    ]);
  } finally { await f.dispose(); }
});

it.each([
  {
    name: 'a grandchild that OpenCode 2.2 reports after its parent child is done',
    text: 'background-nested-legacy',
    completions: [
      { subagentId: 'ses_child', toolCallId: 'tool_child', result: 'Child result', status: 'completed' },
      { subagentId: 'ses_grand', toolCallId: 'ses_child:nested', result: 'Grand result', status: 'completed' },
    ],
  },
  {
    name: 'a child whose spawn result names it only in its launch text',
    text: 'background-text-launch',
    completions: [{ subagentId: 'ses_child', toolCallId: 'tool_child', result: 'Child result', status: 'completed' }],
  },
  {
    name: 'a child that OpenCode 2.4 reports in its background-result envelope',
    text: 'background-2.4',
    completions: [{ subagentId: 'ses_child', toolCallId: 'tool_child', result: 'Child result', status: 'completed' }],
  },
  {
    name: 'a failed child with the failure from its report',
    text: 'background-error',
    completions: [{ subagentId: 'ses_child', toolCallId: 'tool_child', result: 'Rate limit exhausted', status: 'error' }],
  },
])('settles $name', async ({ text, completions }) => {
  const f = await createFixture();
  const events: ProviderSessionEvent[] = [];
  let completed!: () => void;
  const background = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => { events.push(event); if (event.type === 'text_delta' && event.text === 'Automatic reply') completed(); });
  try {
    for await (const event of f.session.execute(request(text)).events) {
      if (event.type === 'execution_error') throw new Error(event.message);
    }
    await background;
    expect(events.filter(event => event.type === 'async_subagent_completed')).toEqual(completions.map(completion => expect.objectContaining(completion)));
  } finally { await f.dispose(); }
});

it.each([
  {
    text: 'background-followup',
    name: 'with its own round answer',
    completions: [['tool_child', 'Child result'], ['tool_followup', 'Follow-up result']],
  },
  {
    text: 'background-followup-intervening',
    name: 'by its prompt when a prompt no spawn sent arrived between',
    completions: [['tool_child', 'Child result'], ['tool_followup', 'Follow-up result']],
  },
  {
    text: 'background-reused-id',
    name: 'when a follow-up in another message reuses its tool call ID',
    completions: [['tool_child', 'Child result'], ['tool_child', 'Follow-up result']],
  },
  {
    text: 'background-followup-joined',
    name: 'with the answer that covered it when an earlier prompt had none yet',
    completions: [['tool_child', 'Notes and tags answer'], ['tool_followup', 'Notes and tags answer'], ['tool_third', 'Links answer']],
  },
])('completes each spawn that joined a running child $name', async ({ text, completions }) => {
  const f = await createFixture();
  const events: ProviderSessionEvent[] = [];
  let completed!: () => void;
  const background = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => {
    events.push(event);
    if (event.type === 'async_subagent_completed' && event.toolCallId === completions.at(-1)![0]) completed();
  });
  try {
    for await (const event of f.session.execute(request(text)).events) {
      if (event.type === 'execution_error') throw new Error(event.message);
    }
    await background;
    expect(events.filter(event => event.type === 'async_subagent_completed')).toEqual(completions.map(([toolCallId, result]) => (
      expect.objectContaining({ subagentId: 'ses_child', toolCallId, result, status: 'completed' })
    )));
  } finally { await f.dispose(); }
});

it('keeps a child working on a queued follow-up after a cancelled run settles the first spawn', async () => {
  const f = await createFixture();
  const events: ProviderSessionEvent[] = [];
  let completed!: () => void;
  const background = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => { events.push(event); if (event.type === 'text_delta' && event.text === 'Automatic reply') completed(); });
  try {
    for await (const event of f.session.execute(request('background-followup-cancelled')).events) {
      if (event.type === 'execution_error') throw new Error(event.message);
    }
    await background;
    expect(events.filter(event => event.type === 'async_subagent_completed')).toEqual([
      expect.objectContaining({ subagentId: 'ses_child', toolCallId: 'tool_child', result: 'Subagent cancelled', status: 'cancelled' }),
      expect.objectContaining({ subagentId: 'ses_child', toolCallId: 'tool_followup', result: 'Follow-up result', status: 'completed' }),
    ]);
    // The follow-up's work stays in the child's background turn, which ends only with the child.
    const turnOf = (event: ProviderSessionEvent | undefined) => event?.scope?.kind === 'background' ? event.scope.turnId : undefined;
    const childTurn = turnOf(events.find(event => event.type === 'tool_completed' && event.content === 'Follow-up read result'));
    expect(childTurn).toBeDefined();
    const childTurnEnd = events.findIndex(event => event.type === 'background_turn_completed' && turnOf(event) === childTurn);
    expect(childTurnEnd).toBeGreaterThan(events.findLastIndex(event => event.type === 'async_subagent_completed'));
  } finally { await f.dispose(); }
});

it.each(['background-approval', 'background-nested', 'mcp-form-late'])('keeps %s interactions current and protects execution from cooling after the parent finishes', async text => {
  const env = await createForkTestEnvironment();
  const cliPath = path.join(env.root, 'opencode.cjs');
  writeOpencodeNativePeer(cliPath, { scenario: 'execution', version: '2.0.12' });
  env.host.getResolvedProviderCliPath = async () => cliPath;
  env.host.notifyProviderChatOptionsChanged = () => undefined;
  env.host.settings.providerConfigs.opencode = { enabled: true, visibleModels: ['deepseek/chat'], discoveredModels: [{ rawId: 'deepseek/chat', label: 'DeepSeek' }] };
  const serverService = new OpencodeServerService();
  const backend = new OpencodeExecutionBackend(env.host.getRuntimeHost('opencode'), { serverService });
  const conversation = await env.repository.create({ providerId: 'opencode' });
  let release!: () => void, childAsked!: () => void, replied!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const asked = new Promise<void>(resolve => { childAsked = resolve; });
  const automaticReply = new Promise<void>(resolve => { replied = resolve; });
  let idle!: () => void;
  const settled = new Promise<void>(resolve => { idle = resolve; });
  const interactions: string[] = [];
  const events: ProviderSessionEvent[] = [];
  const coordinator = new ChatExecutionCoordinator({
    lifecycleRegistry: new ProviderExecutionLifecycleRegistry(), resolveBackend: () => backend,
    persistence: env.repository, workingDirectory: env.root, createId: () => 'execution-child',
    interactionPort: {
      requestApproval: async request => {
        if (request.description?.includes('echo child')) { interactions.push('approval'); await gate; }
        return { interactionId: request.interactionId, value: 'Allow once' };
      },
      askUserQuestion: async request => {
        if (Array.isArray(request.input.questions) && ['Child color', 'probe is requesting input'].includes(request.input.questions[0]?.header)) { interactions.push('question'); childAsked(); await gate; }
        return { interactionId: request.interactionId, answers: { q0: 'blue' } };
      },
      dismissInteraction() {},
    },
    onBackgroundWorkChanged: working => {
      if (!working && events.some(event => event.type === 'text_delta' && event.text === 'Automatic reply')) idle();
    },
    onSessionEvent: event => {
      events.push(event);
      if (event.type === 'text_delta' && event.text === 'Automatic reply') replied();
    },
  });
  try {
    await coordinator.bindConversation({ conversationId: conversation.id, providerId: 'opencode' });
    const result = await coordinator.execute({
      submissionId: 'user-child', timestamp: 1,
      rawDisplayText: text, canonicalText: text, images: [],
      configuration: request().configuration, toolPolicy: { kind: 'provider-default' },
    });
    expect(result.status).toBe('completed');
    expect(result).not.toHaveProperty('error');
    if (text === 'mcp-form-late') await asked;
    expect(coordinator.hasBackgroundWork).toBe(true);
    await asked;
    expect(interactions).toEqual(text === 'mcp-form-late' ? ['question'] : ['approval', 'question']);
    release();
    await automaticReply;
    await settled;
    const completions = events.filter(event => event.type === 'async_subagent_completed');
    // A child waits for its own background grandchild before it completes.
    const expectedChildren = text === 'mcp-form-late' ? [] : text === 'background-nested' ? ['ses_grand', 'ses_child'] : ['ses_child'];
    expect(completions.map(event => event.subagentId)).toEqual(expectedChildren);
    expect(completions.filter(event => event.subagentId === 'ses_child').map(event => event.result)).toEqual(text === 'mcp-form-late' ? [] : ['Child result']);
    expect(new Set(completions.map(event => event.originatingTurnId)).size).toBe(text === 'mcp-form-late' ? 0 : 1);
    expect(coordinator.hasBackgroundWork).toBe(false);
  } finally { release(); await coordinator.dispose(); await serverService.dispose(); await env.dispose(); }
});

it('ends a stopped automatic reply as interrupted, as its native idle outcome replays it', async () => {
  const f = await createFixture();
  const events: ProviderSessionEvent[] = [];
  f.session.onEvent(event => events.push(event));
  const waitForCondition = async (condition: () => boolean) => {
    for (const deadline = Date.now() + ASYNC_WAIT_TIMEOUT_MS; !condition(); await new Promise(resolve => setTimeout(resolve, 10))) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for the automatic reply');
    }
  };
  try {
    for await (const event of f.session.execute(request('background-stop')).events) void event;
    await waitForCondition(() => events.some(event => event.type === 'text_delta' && event.text === 'Automatic reply'));
    f.session.cancel();
    const turnOf = (event: ProviderSessionEvent | undefined) => event?.scope.kind === 'background' ? event.scope.turnId : undefined;
    const reply = turnOf(events.find(event => event.type === 'text_delta' && event.text === 'Automatic reply'));
    const completion = () => events.find(event => event.type === 'background_turn_completed' && turnOf(event) === reply);
    await waitForCondition(() => completion() !== undefined);
    expect(completion()).toMatchObject({ reason: 'interrupted' });
  } finally { await f.dispose(); }
});

it('cancels a background child waiting for approval and can continue the native parent', async () => {
  let childAsked!: () => void;
  const asked = new Promise<void>(resolve => { childAsked = resolve; });
  let dismissed!: () => void;
  const dismissal = new Promise<void>(resolve => { dismissed = resolve; });
  let approvals = 0;
  const f = await createFixture(false, async signal => {
    if (++approvals !== 2) return;
    childAsked();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => { dismissed(); resolve(); }, { once: true }));
  });
  const events: ProviderSessionEvent[] = [];
  f.session.onEvent(event => events.push(event));
  try {
    const parent: ProviderExecutionEvent[] = [];
    for await (const event of f.session.execute(request('background-approval')).events) parent.push(event);
    expect(parent.at(-1)?.type).toBe('turn_completed');
    await asked;
    f.session.cancel();
    expect(f.session.getSnapshot().status).toBe('invalidated');
    await dismissal;
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'background_turn_completed', reason: 'provider-ended' })]));
    const continued: ProviderExecutionEvent[] = [];
    for await (const event of f.session.execute(request('continue')).events) continued.push(event);
    expect(continued.at(-1)?.type).toBe('turn_completed');
    expect(f.session.getSnapshot().providerSessionId).toBe('ses_test');
  } finally { await f.dispose(); }
});

it.each(['configuration', 'prompt'])('keeps an earlier child in its own scope during a later turn %s', async stage => {
  const f = await createFixture(false, undefined, `LATE_CHILD_STAGE=${stage}`);
  const background: ProviderSessionEvent[] = [];
  const foreground: ProviderExecutionEvent[] = [];
  let completed!: () => void;
  const childCompleted = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => {
    background.push(event);
    if (event.type === 'async_subagent_completed') completed();
  });
  try {
    for await (const event of f.session.execute(request('background-overlap')).events) {
      if (event.type === 'execution_error') throw new Error(event.message);
    }
    const run = f.session.execute(request('cancel'));
    const consume = (async () => {
      for await (const event of run.events) foreground.push(event);
    })();
    await childCompleted;
    run.cancel();
    await consume;
    expect(background).toEqual(expect.arrayContaining([expect.objectContaining({
      type: 'tool_completed', content: 'Late child result',
      scope: expect.objectContaining({ kind: 'background' }),
    })]));
    expect(foreground.filter(event => event.type === 'tool_completed' && event.content === 'Late child result')).toEqual([]);
  } finally { await f.dispose(); }
});

it.each([
  { launching: 'normal', later: 'yolo', prompts: 1 },
  { launching: 'yolo', later: 'normal', prompts: 0 },
])('answers a background child launched under $launching by its own mode during a later $later turn', async ({ launching, later, prompts }) => {
  const f = await createFixture(false, undefined, 'LATE_CHILD_STAGE=prompt');
  let completed!: () => void;
  const childCompleted = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => { if (event.type === 'async_subagent_completed') completed(); });
  const withMode = (text: string, permissionMode: string) => {
    const turn = request(text);
    return { ...turn, configuration: { ...turn.configuration, permissionMode } };
  };
  try {
    for await (const event of f.session.execute(withMode('background-overlap-approval', launching)).events) {
      if (event.type === 'execution_error') throw new Error(event.message);
    }
    const run = f.session.execute(withMode('cancel', later));
    const consume = (async () => { for await (const event of run.events) void event; })();
    // The child completes only after its approval request has been answered.
    await childCompleted;
    run.cancel();
    await consume;
    expect(f.approvals.filter(approval => (approval as { description?: string }).description === 'shell: echo late')).toHaveLength(prompts);
  } finally { await f.dispose(); }
});

it.each([
  { text: 'background-auto-approval', description: 'shell: echo auto', mode: 'yolo', prompts: 0 },
  { text: 'background-auto-approval', description: 'shell: echo auto', mode: 'normal', prompts: 1 },
  { text: 'background-auto-child-approval', description: 'shell: echo auto child', mode: 'yolo', prompts: 0 },
  { text: 'background-auto-child-approval', description: 'shell: echo auto child', mode: 'normal', prompts: 1 },
])('answers $text by the latest $mode run', async ({ text, description, mode, prompts }) => {
  const f = await createFixture();
  let completed!: () => void;
  const background = new Promise<void>(resolve => { completed = resolve; });
  f.session.onEvent(event => { if (event.type === 'background_turn_completed') completed(); });
  try {
    const turn = request(text);
    for await (const event of f.session.execute({ ...turn, configuration: { ...turn.configuration, permissionMode: mode } }).events) {
      if (event.type === 'execution_error') throw new Error(event.message);
    }
    await background;
    expect(f.approvals.filter(approval => (approval as { description?: string }).description === description)).toHaveLength(prompts);
  } finally { await f.dispose(); }
});
