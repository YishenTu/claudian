// @vitest-environment jsdom
import '@/providers';

import { deferred } from '@test/helpers/async';
import { createHarness, FakeSession, requestedScope } from '@test/helpers/ChatExecutionHarness';
import { createFixture, waitForCall } from '@test/helpers/ChatInputHarness';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { testDate } from '@test/helpers/testClock';
import { waitFor } from '@testing-library/dom';
import { Notice } from 'obsidian';

import type { ConversationMetadataSnapshot, ToolCallInfo } from '@/core/types';
import { FileContextManager } from '@/features/chat/composer/FileContextManager';
import { cancelSelectedDestinationTurn } from '@/features/chat/tabs/TabInputEvents';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

const id = 'conv-1-source';
const token = `@[Old title](claudian-session:${id})`;
const time = testDate().getTime();

async function setup(sourceId = id) {
  const native = createHarness();
  const fixture = (await createFixture({ getExecutionCoordinator: () => native.coordinator }));
  Object.assign(fixture.plugin, { findConversationAcrossViews: () => null });
  // Mentions resolve from metadata alone; the source's history is never read (the harness returns none).
  const sources = new Map<string, ConversationMetadataSnapshot>([[sourceId, conversationRecord(sourceId, {
    title: 'Current title', providerId: 'codex', sessionId: 'native-source', createdAt: time, lastActivityAt: time,
  })]]);
  const current = fixture.plugin.getConversationMetadata('conversation-1');
  fixture.plugin.getConversationMetadata.mockImplementation(conversationId => (
    conversationId === 'conversation-1' ? current : sources.get(conversationId) ?? null
  ));
  return { ...fixture, native, sources };
}

beforeEach(() => {
  const execute = FakeSession.prototype.execute;
  vi.spyOn(FakeSession.prototype, 'execute').mockImplementation(function (this: FakeSession, request) {
    const result = execute.call(this, request);
    const run = this.runs.at(-1)!;
    run.events.push({ type: 'turn_started', accepted: true, scope: requestedScope(this, run, 1) });
    run.events.push({ type: 'turn_completed', scope: requestedScope(this, run, 2), reason: 'completed' });
    run.events.end();
    return result;
  });
});
afterEach(() => vi.restoreAllMocks());

it.each(['\n', '\r\n', '\r'])('sends a picker reference whose saved title contains %j', async newline => {
  const fixture = (await setup());
  const manager = new FileContextManager(new VaultMentionDataProvider({
    vault: { getFiles: () => [], getAllLoadedFiles: () => [] },
  } as never), {
    getConversationList: () => [{
      id, title: `First${newline}Second`, providerId: 'codex',
      hasSessionReference: true, isLegacySession: false,
      createdAt: time, lastActivityAt: time, messageCount: 2, preview: '',
    }],
    getCurrentConversationId: () => 'conversation-1',
  });
  try {
    await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
    const source = manager.getMentionSource();
    const match = source.match('@First', 6)!;
    const items = await source.load(match, new AbortController().signal);
    const item = items.find(item => item.label === `First${newline}Second`);
    if (!item || item.kind !== 'value') throw new Error('Expected session picker item');
    const selected = source.select(item, match);
    if (selected.kind !== 'replace') throw new Error('Expected session reference');
    fixture.input.value = `Use ${selected.text}`;
    await fixture.controller.sendMessage();
    const request = fixture.native.backends.get('claude')!.sessions.flatMap(session => session.requests)[0];
    expect(request.input).toEqual([{ type: 'text', text: 'Use @"Current title"' }]);
    expect(request.context?.sessionReferences).toEqual([{
      id, title: 'Current title', providerId: 'codex', updatedAt: new Date(time).toISOString(),
    }]);
  } finally {
    manager.destroy();
    await fixture.native.coordinator.dispose();
    await fixture.native.registry.dispose();
  }
});

it.each(['f690c4f6-a773-4cb0-a67b-4b08a6ec21b3', 'ses_native-ID.1'])(
  'sends a native-ID picker selection as a reference the agent reads by id (%s)', async sourceId => {
    const fixture = (await setup(sourceId));
    const app = { vault: { getFiles: () => [], getAllLoadedFiles: () => [] } };
    const manager = new FileContextManager(new VaultMentionDataProvider(app as never), {
      getConversationList: () => [{
        id: sourceId, title: 'Imported session', providerId: 'codex',
        hasSessionReference: true, isLegacySession: false,
        createdAt: time, lastActivityAt: time, messageCount: 2, preview: '',
      }],
      getCurrentConversationId: () => 'conversation-1',
    });
    try {
      await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
      const source = manager.getMentionSource();
      const match = source.match('@Imported', 9)!;
      const items = await source.load(match, new AbortController().signal);
      const item = items.find(item => item.label === 'Imported session');
      if (!item || item.kind !== 'value') throw new Error('Expected the imported session');
      const selection = source.select(item, match);
      if (selection.kind !== 'replace') throw new Error('Expected a session mention');
      fixture.input.value = `Use ${selection.text}`;

      await fixture.controller.sendMessage();

      const request = fixture.native.backends.get('claude')!.sessions.flatMap(session => session.requests)[0];
      expect(request.input).toEqual([{ type: 'text', text: 'Use @"Current title"' }]);
      expect(request.context?.sessionReferences).toEqual([{
        id: sourceId, title: 'Current title', providerId: 'codex', updatedAt: new Date(time).toISOString(),
      }]);
      // No snapshot file is written, so the request grants no extra readable directory.
      expect(request.configuration).not.toHaveProperty('readableRoots');
    } finally {
      manager.destroy();
      await fixture.native.coordinator.dispose();
      await fixture.native.registry.dispose();
    }
  },
);

it.each([false, true])('resolves current titles once and carries snapshots through real handoff (queued: %s)', async queued => {
  const fixture = (await setup());
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  try {
    const releaseTurn = queued ? await fixture.holdResponse() : async () => undefined;
    fixture.input.value = `Use ${token} and ${token}`;
    await fixture.controller.sendMessage();
    const requests = () => fixture.native.backends.get('claude')!.sessions.flatMap(session => session.requests);
    if (queued) {
      await releaseTurn();
      fixture.controller.queue.scheduleContinuation();
    }
    await waitFor(() => expect(requests()).toHaveLength(1));
    const request = requests()[0];
    expect(request.input).toEqual([{ type: 'text', text: 'Use @"Current title" and @"Current title"' }]);
    expect(request.context?.sessionReferences).toEqual([{
      id, title: 'Current title', providerId: 'codex', updatedAt: new Date(time).toISOString(),
    }]);
    expect(fixture.plugin.ensureConversationMetadataLoaded).toHaveBeenCalledTimes(1);
    const user = fixture.state.messages.find(message => message.role === 'user');
    expect(user?.displayContent).toBe('Use @"Current title" and @"Current title"');
    expect(user?.executionInput?.context?.sessionReferences).toEqual(request.context?.sessionReferences);
  } finally { await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose(); }
});

it('preserves both original reference drafts when their queued messages are edited', async () => {
  const fixture = await setup();
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  const release = await fixture.holdResponse();
  const first = `    firstIndented()\n\nUse ${token}  \n`;
  const second = `    secondIndented()\n\nUse ${token}  \n`;
  try {
    fixture.input.value = first;
    await fixture.controller.sendMessage();
    expect(fixture.controller.queue.message?.turnRequest.draftContent).toBe(first);
    fixture.input.value = second;
    await fixture.controller.sendMessage();
    expect(fixture.plugin.ensureConversationMetadataLoaded).toHaveBeenCalledTimes(2);
    expect(fixture.controller.queue.message?.turnRequest.text).toBe(
      'firstIndented()\n\nUse @"Current title"\n\nsecondIndented()\n\nUse @"Current title"',
    );
    fixture.controller.queue.withdrawToComposer();
    expect(fixture.input.value).toBe(`${first}\n${second}`);
    expect(fixture.controller.queue.message).toBeNull();
    expect(fixture.native.backends.get('claude')!.sessions).toHaveLength(0);
  } finally {
    await release();
    await fixture.native.coordinator.dispose();
    await fixture.native.registry.dispose();
  }
});

it('preserves the original token draft when the session does not exist', async () => {
  const fixture = (await setup());
  try {
    fixture.sources.clear();
    fixture.input.value = token;
    await fixture.controller.sendMessage();
    expect(fixture.input.value).toBe(token);
    expect(fixture.state.messages).toEqual([]);
    expect(Notice).toHaveBeenCalledWith('Could not mention session "Old title": That session no longer exists.');
    expect(fixture.native.backends.get('claude')!.sessions).toHaveLength(0);
  } finally { await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose(); }
});

it('does not send to a replaced conversation while reference resolution is pending', async () => {
  const fixture = (await setup());
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  const gate = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(gate.promise);
  fixture.input.value = token;
  const sending = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  fixture.state.currentConversationId = 'replacement';
  gate.resolve();
  await sending;
  expect(fixture.input.value).toBe(token);
  expect(fixture.native.backends.get('claude')!.sessions).toHaveLength(0);
  await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose();
});

it('restores a plain follow-up queued during failed snapshot preparation', async () => {
  const fixture = (await setup());
  const gate = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(gate.promise);
  try {
    fixture.input.value = token;
    const sending = fixture.controller.sendMessage();
    await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
    fixture.input.value = 'plain follow-up';
    await fixture.controller.sendMessage();
    expect(fixture.controller.queue.message?.content).toBe('plain follow-up');
    gate.reject(new Error('history missing'));
    await sending;
    expect(fixture.controller.queue.message).toBeNull();
    expect(fixture.input.value).toContain(token);
    expect(fixture.input.value).toContain('plain follow-up');
  } finally { await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose(); }
});

it('preserves submission order when a busy-main mention resolves more slowly than a later plain send', async () => {
  const fixture = (await setup());
  const gate = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(gate.promise);
  await fixture.holdResponse();
  try {
    fixture.input.value = token;
    const first = fixture.controller.sendMessage();
    await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
    const capturedSelection = { mode: 'selection' as const, notePath: 'captured.md', selectedText: 'captured text' };
    fixture.selectionSources.editor.getContext.mockReturnValue(capturedSelection);
    fixture.input.value = 'later plain follow-up';
    const second = fixture.controller.sendMessage();
    capturedSelection.selectedText = 'changed after capture';
    fixture.selectionSources.editor.getContext.mockReturnValue({ mode: 'selection', notePath: 'later.md', selectedText: 'later text' });
    gate.resolve();
    await Promise.all([first, second]);
    expect(fixture.controller.queue.message?.turnRequest?.selections).toEqual([{ kind: 'editor', selection: { mode: 'selection', notePath: 'captured.md', selectedText: 'captured text' } }]);
    expect(fixture.controller.queue.message?.content).toBe('@"Current title"\n\nlater plain follow-up');
  } finally { await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose(); }
});


it('withdraws an expired async answer waiting behind busy-main reference preparation', async () => {
  holdNativeTurns();
  const fixture = (await setup());
  fixture.deps.getTabProviderId = () => 'codex';
  const resolution = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(resolution.promise);
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'codex' });
  const active = fixture.controller.sendMessage({ content: 'Active work' });
  await until(() => fixture.native.backends.get('codex')!.sessions.some(session => session.requests.length > 0));
  const native = fixture.native.backends.get('codex')!.sessions[0];
  native.steerResult = false;
  const tool: ToolCallInfo = { id: 'ask', name: 'AskUserQuestion', status: 'completed', input: {
    replyMode: 'user-message', questions: [{ id: '0', question: 'Which check?', options: [{ label: 'History' }] }],
  } };
  fixture.state.addMessage({ id: 'assistant', role: 'assistant', content: '', timestamp: time, toolCalls: [tool] });
  fixture.input.value = token;
  const mention = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  fixture.input.value = 'Keep this draft';
  const send = vi.spyOn(fixture.controller, 'sendMessage');
  const abort = new AbortController();
  const answer = fixture.controller.answerQuestion(tool, { '0': 'History' }, 'conversation-1', abort.signal)
    .then(() => 'sent', () => 'not sent');
  await until(() => send.mock.calls.length === 1);
  abort.abort();
  tool.questionStatus = 'expired';
  resolution.resolve();
  try {
    await mention;
    const outcome = await answer;
    expect(fixture.controller.queue.message?.turnRequest?.text).toBe('@"Current title"');
    expect(fixture.input.value).toBe('Keep this draft');
    expect(outcome).toBe('not sent');
    finishNativeTurn(native, 0);
    await active;
    await until(() => native.requests.length === 2);
    expect(native.requests[1].input)
      .toEqual([{ type: 'text', text: '@"Current title"' }]);
  } finally {
    fixture.controller.queue.clear();
    fixture.controller.cancelStreaming();
    native.runs.forEach(run => run.cancel());
    await active;
    await fixture.native.coordinator.dispose();
    await fixture.native.registry.dispose();
  }
});

it('cancels and drains queued snapshot preparation before plugin shutdown finishes', async () => {
  const fixture = (await setup());
  const session = fixture.session;
  const gate = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(gate.promise);
  await fixture.holdResponse();
  fixture.input.value = token;
  const sending = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  let stopped = false;
  session.beginShutdown();
  const draining = fixture.controller.drainSessionMentionPreparations().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(stopped).toBe(false);
  gate.resolve();
  await Promise.all([sending, draining]);
  expect(fixture.controller.queue.message).toBeNull();
  expect(fixture.input.value).toBe(token);
  await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose();
});

it('keeps a stopped snapshot preparation as pending work until it settles', async () => {
  const fixture = (await setup());
  const gate = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(gate.promise);
  const releaseTurn = await fixture.holdResponse();
  fixture.input.value = token;
  const sending = fixture.controller.sendMessage();
  try {
    await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
    fixture.controller.cancelStreaming();
    await releaseTurn();

    // Stop withdraws the preparation from the UI, but it still resumes and restores its draft later.
    expect(fixture.controller.isPreparingMainTurn).toBe(false);
    expect(fixture.controller.hasUnsettledMainWork).toBe(true);
    gate.resolve();
    await sending;
    expect(fixture.controller.hasUnsettledMainWork).toBe(false);
    expect(fixture.input.value).toBe(token);
  } finally {
    gate.resolve();
    await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose();
  }
});

it.each([false, true])('restores prepared drafts when rewind begins during reference resolution (plain follow-up: %s)', async followUp => {
  const fixture = (await setup());
  const resolution = deferred<void>();
  const initialization = deferred<boolean>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(resolution.promise);
  const initialize = vi.fn().mockReturnValue(initialization.promise);
  fixture.deps.ensureExecutionInitialized = initialize;
  const conversation = fixture.deps.conversationController;
  fixture.state.messages = [
    { id: 'previous-user', role: 'user', content: 'previous prompt', userMessageId: 'native-user', timestamp: time },
    { id: 'previous-assistant', role: 'assistant', content: 'previous answer', assistantMessageId: 'native-assistant', timestamp: time },
  ];
  const releaseTurn = await fixture.holdResponse();
  fixture.input.value = token;
  const sending = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  let following: Promise<void> | undefined;
  if (followUp) {
    fixture.input.value = 'later plain follow-up';
    following = fixture.controller.sendMessage();
  }
  expect(fixture.input.value).toBe('');
  await releaseTurn();
  const rewinding = conversation.rewind('previous-user', 'conversation');
  try {
    await waitForCall(initialize);
    expect(fixture.state.isRewinding).toBe(true);
    resolution.resolve();
    await Promise.all([sending, following]);
    expect(fixture.native.backends.get('claude')!.sessions).toHaveLength(0);
    expect(fixture.controller.queue.message).toBeNull();
    expect(fixture.input.value.split('\n\n').sort()).toEqual(
      (followUp ? [token, 'later plain follow-up'] : [token]).sort(),
    );
  } finally {
    initialization.resolve(false);
    await rewinding;
    await fixture.native.coordinator.dispose();
    await fixture.native.registry.dispose();
  }
});

function holdNativeTurns() {
  vi.restoreAllMocks();
  const execute = FakeSession.prototype.execute;
  return vi.spyOn(FakeSession.prototype, 'execute').mockImplementation(function (this: FakeSession, request) {
    const result = execute.call(this, request);
    const run = this.runs.at(-1)!;
    run.events.push({ type: 'turn_started', accepted: true, scope: requestedScope(this, run, 1) });
    return result;
  });
}

function finishNativeTurn(session: FakeSession, index: number) {
  const run = session.runs[index];
  run.events.push({ type: 'turn_completed', scope: requestedScope(session, run, 2), reason: 'completed' });
  run.events.end();
}

async function until(check: () => boolean) {
  await waitFor(() => expect(check()).toBe(true));
}

it('dispatches an older queued message before a newer mention still resolving', async () => {
  const execute = holdNativeTurns();
  const fixture = (await setup());
  const resolution = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(resolution.promise);
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  fixture.input.value = 'active turn';
  const active = fixture.controller.sendMessage();
  await until(() => execute.mock.calls.length > 0);
  const session = fixture.native.backends.get('claude')!.sessions[0];
  fixture.input.value = 'older plain follow-up';
  await fixture.controller.sendMessage();
  fixture.input.value = token;
  const mention = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  try {
    finishNativeTurn(session, 0);
    await active;
    await until(() => session.requests.length === 2);
    expect(session.requests[1].input).toEqual([{ type: 'text', text: 'older plain follow-up' }]);
    resolution.resolve();
    await mention;
    expect(fixture.controller.queue.message?.content).toBe('@"Current title"');
    finishNativeTurn(session, 1);
    await until(() => session.requests.length === 3);
    expect(session.requests[2].context?.sessionReferences?.[0].id).toBe(id);
    finishNativeTurn(session, 2);
    await until(() => !fixture.state.isStreaming);
  } finally {
    fixture.controller.cancelStreaming();
    resolution.resolve();
    session.runs.forEach(run => run.cancel());
    await Promise.allSettled([active, mention]);
    await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose();
  }
});

it.each([false, true])('releases preparation ordering at admission while the next turn is still running (mention fails: %s)', async fails => {
  const execute = holdNativeTurns();
  const fixture = (await setup());
  const resolution = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(resolution.promise);
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  fixture.input.value = 'active turn';
  const active = fixture.controller.sendMessage();
  await until(() => execute.mock.calls.length > 0);
  const session = fixture.native.backends.get('claude')!.sessions[0];
  fixture.input.value = token;
  const mention = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  fixture.input.value = 'later plain follow-up';
  const later = fixture.controller.sendMessage();
  fixture.input.value = 'last follow-up';
  const last = fixture.controller.sendMessage();
  try {
    finishNativeTurn(session, 0);
    await active;
    if (fails) fixture.sources.clear();
    resolution.resolve();
    await until(() => session.requests.length === 2);
    expect(session.requests[1].input).toEqual([{ type: 'text', text: fails ? 'later plain follow-up' : '@"Current title"' }]);
    const queued = fails ? 'last follow-up' : 'later plain follow-up\n\nlast follow-up';
    await until(() => fixture.controller.queue.message?.content === queued);
    fixture.controller.queue.withdrawToComposer();
    expect(fixture.input.value).toContain(queued);
    expect(fixture.input.value.includes(token)).toBe(fails);
    finishNativeTurn(session, 1);
    await Promise.all([mention, later, last]);
  } finally {
    fixture.controller.cancelStreaming();
    resolution.resolve();
    session.runs.forEach(run => run.cancel());
    await Promise.allSettled([active, mention, later, last]);
    await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose();
  }
});

it.each(['withdraw', 'cancel', 'initialization'])('restores token text and refreshes references after %s', async recovery => {
  const fixture = (await setup());
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  try {
    const releaseTurn = recovery !== 'initialization' ? await fixture.holdResponse() : async () => undefined;
    if (recovery === 'initialization') fixture.deps.ensureExecutionInitialized = async () => false;
    fixture.input.value = token;
    await fixture.controller.sendMessage();
    if (recovery !== 'initialization') {
      fixture.input.value = 'plain follow-up';
      await fixture.controller.sendMessage();
      if (recovery === 'withdraw') fixture.controller.queue.withdrawToComposer();
      else fixture.controller.cancelStreaming();
    }
    const suffix = recovery === 'initialization' ? '' : '\n\nplain follow-up';
    expect(fixture.input.value).toBe(token + suffix);
    await releaseTurn();
    fixture.deps.ensureExecutionInitialized = async () => true;
    // The retry resolves the reference again instead of reusing the withdrawn one.
    fixture.sources.get(id)!.title = 'Retitled';
    await fixture.controller.sendMessage();
    const request = fixture.native.backends.get('claude')!.sessions.flatMap(session => session.requests)[0];
    expect(request.input).toEqual([{ type: 'text', text: '@"Retitled"' + suffix }]);
    expect(request.context?.sessionReferences?.[0].id).toBe(id);
  } finally { await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose(); }
});

it.each([false, true])('retains queued priority and captured selections through the timer gap (new selection: %s)', async different => {
  holdNativeTurns();
  vi.useFakeTimers();
  const fixture = (await setup());
  const loading = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(loading.promise);
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  fixture.input.value = 'active turn';
  const active = fixture.controller.sendMessage();
  await vi.advanceTimersByTimeAsync(0);
  const session = fixture.native.backends.get('claude')!.sessions[0];
  const older = {
    editor: { mode: 'selection' as const, notePath: 'same.md', selectedText: 'older editor' },
    browser: { source: 'browser', selectedText: 'older browser' },
    canvas: { canvasPath: 'same.canvas', nodeIds: ['older-node'] },
  };
  const newer = {
    editor: { mode: 'selection' as const, notePath: 'same.md', selectedText: 'newer editor' },
    browser: { source: 'browser', selectedText: 'newer browser' },
    canvas: { canvasPath: 'same.canvas', nodeIds: ['newer-node'] },
  };
  const expected = [older, ...(different ? [newer] : [])].flatMap(value => [
    { kind: 'editor', selection: { ...value.editor } },
    { kind: 'browser', selection: { ...value.browser } },
    { kind: 'canvas', selection: { ...value.canvas, nodeIds: [...value.canvas.nodeIds] } },
  ]);
  fixture.selectionSources.editor.getContext.mockReturnValue(older.editor);
  fixture.selectionSources.browser.getContext.mockReturnValue(older.browser);
  fixture.selectionSources.canvas.getContext.mockReturnValue(older.canvas);
  fixture.input.value = 'older plain follow-up';
  await fixture.controller.sendMessage();
  fixture.selectionSources.editor.getContext.mockReturnValue(different ? newer.editor : null);
  fixture.selectionSources.browser.getContext.mockReturnValue(different ? newer.browser : null);
  fixture.selectionSources.canvas.getContext.mockReturnValue(different ? newer.canvas : null);
  fixture.input.value = token;
  const mention = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  older.editor.selectedText = newer.editor.selectedText = 'live editor changed';
  older.browser.selectedText = newer.browser.selectedText = 'live browser changed';
  older.canvas.nodeIds.push('live-node');
  newer.canvas.nodeIds.push('live-node');
  try {
    finishNativeTurn(session, 0);
    await active;
    loading.resolve();
    // Drain promise continuations while deliberately withholding the queued timer.
    for (let tick = 0; tick < 100; tick++) await Promise.resolve();
    expect(session.requests).toHaveLength(1);
    expect(fixture.controller.queue.message?.content).toBe('older plain follow-up\n\n@"Current title"');
    await mention;
    await vi.advanceTimersByTimeAsync(0);
    expect(session.requests[1].input).toEqual([{ type: 'text', text: 'older plain follow-up\n\n@"Current title"' }]);
    expect(session.requests[1].context?.sessionReferences?.[0].id).toBe(id);
    expect(session.requests[1].context?.selections).toEqual(expected);
    expect(fixture.state.messages.filter(message => message.role === 'user').at(-1)
      ?.executionInput?.context).toEqual(session.requests[1].context);
    finishNativeTurn(session, 1);
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    fixture.controller.cancelStreaming();
    fixture.controller.queue.clear();
    loading.resolve();
    session.runs.forEach(run => run.cancel());
    await Promise.allSettled([active, mention]);
    await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose();
    vi.useRealTimers();
  }
});

it.each(['cancel', 'withdraw', 'discard', 'shutdown', 'replacement'] as const)(
  'retains scheduled queued input through %s without a stray handoff', async action => {
    vi.useFakeTimers();
    const fixture = (await setup());
    const session = fixture.session;
    fixture.deps.canStartTurn = () => session.acceptsIntents;
    await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
    try {
      const releaseTurn = await fixture.holdResponse();
      fixture.input.value = token;
      await fixture.controller.sendMessage();
      await releaseTurn();
      fixture.controller.queue.scheduleContinuation();
      switch (action) {
        case 'cancel': fixture.controller.cancelStreaming(); break;
        case 'withdraw': fixture.controller.queue.withdrawToComposer(); break;
        case 'discard': fixture.controller.queue.clear(); break;
        case 'replacement': fixture.state.currentConversationId = 'replacement'; break;
        case 'shutdown': session.beginShutdown(); break;
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.native.backends.get('claude')!.sessions.flatMap(value => value.requests).length).toBe(0);
      expect(fixture.input.value).toBe(['cancel', 'withdraw', 'replacement'].includes(action) ? token : '');
      expect(fixture.native.backends.get('claude')!.sessions.flatMap(value => value.requests)
        .map(request => request.context?.sessionReferences?.[0].id)).toEqual([]);
    } finally {
      fixture.controller.queue.clear();
      await fixture.native.coordinator.dispose(); await fixture.native.registry.dispose();
      vi.useRealTimers();
    }
  },
);

it('cancels a still-resolving queued mention after the active turn completes', async () => {
  const execute = holdNativeTurns();
  const fixture = (await setup());
  const resolution = deferred<void>();
  fixture.plugin.ensureConversationMetadataLoaded.mockReturnValue(resolution.promise);
  await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  fixture.input.value = 'active turn';
  const active = fixture.controller.sendMessage();
  await until(() => execute.mock.calls.length > 0);
  const session = fixture.native.backends.get('claude')!.sessions[0];
  fixture.input.value = token;
  const mention = fixture.controller.sendMessage();
  await waitForCall(fixture.plugin.ensureConversationMetadataLoaded);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    finishNativeTurn(session, 0);
    await active;
    const cancelled = cancelSelectedDestinationTurn({
      state: fixture.state,
      controllers: { inputController: fixture.controller, sideChatController: { destination: 'main' } },
    } as never);
    resolution.resolve();
    await mention;
    // Let a stray continuation dispatch before teardown can cancel its timer.
    await vi.advanceTimersByTimeAsync(0);
    expect({ cancelled, submittedTurns: session.requests.length, draft: fixture.input.value })
      .toEqual({ cancelled: true, submittedTurns: 1, draft: token });
  } finally {
    vi.useRealTimers();
    resolution.resolve();
    session.runs.forEach(run => run.cancel());
    await fixture.native.coordinator.dispose();
    await fixture.native.registry.dispose();
  }
});

it('resolves a renamed profile picked from @ and retains the draft if the profile is deleted', async () => {
  const fixture = await setup();
  const { profiles } = fixture.plugin;
  const profile = await profiles.save({
    name: 'Old name', description: 'Review notes', prompt: 'Private rules', model: 'sonnet',
    providerId: 'claude', permissionMode: 'yolo', reasoning: 'high',
  });
  const manager = new FileContextManager(new VaultMentionDataProvider(fixture.plugin.app), {
    getConversationList: () => [], getCurrentConversationId: () => null, profiles,
  });
  try {
    await fixture.native.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
    const source = manager.getMentionSource();
    const match = source.match('@Old n', 6)!;
    const item = source.load(match, new AbortController().signal).find(item => item.label === 'Old name');
    if (!item) throw new Error('Missing profile');
    const selected = source.select(item, match);
    if (selected.kind !== 'replace') throw new Error('Expected a profile mention');
    const draft = `Use ${selected.text}on [[note.md]]`;
    await profiles.save({ ...profile, name: 'Reviewer' });
    fixture.input.value = draft;
    await fixture.controller.sendMessage();
    const requests = () => fixture.native.backends.get('claude')!.sessions.flatMap(session => session.requests);
    const request = requests()[0];
    expect(request.input).toEqual([{ type: 'text', text: 'Use @"Reviewer" on [[note.md]]' }]);
    expect(request.context?.profileReferences).toEqual([{ name: 'Reviewer', description: 'Review notes' }]);
    expect(request.configuration.systemInstructions?.instructions).toContain('profiles and session references');
    expect(request.configuration.systemInstructions?.instructions).not.toContain('claudian_create_session');
    expect(request.configuration.systemInstructions?.instructions).not.toMatch(/Private rules|Reviewer|Review notes/);

    await profiles.remove(profile.id);
    fixture.input.value = draft;
    await fixture.controller.sendMessage();
    expect(fixture.input.value).toBe(draft);
    expect(Notice).toHaveBeenCalledWith('Profile "Old name" no longer exists.');
    expect(requests()).toHaveLength(1);
  } finally {
    manager.destroy();
    await fixture.native.coordinator.dispose();
    await fixture.native.registry.dispose();
  }
});
