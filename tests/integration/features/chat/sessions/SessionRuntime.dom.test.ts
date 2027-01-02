/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { holdAnimationFrames, nextAnimationFrame } from '@test/helpers/dom/animationFrames';
import { ControlledIntersectionObserver, resetIntersectionObservers, triggerIntersection } from '@test/helpers/dom/IntersectionObserver';
import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { sessionMail } from '@test/helpers/features/chat/sessionMail';
import { createSessionRuntimePool, type RuntimePoolFixtureOptions } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { App, Component, Menu, Notice, TFile, TFolder } from 'obsidian';
import type { Mock } from 'vitest';

import type { ConversationBranchResult } from '@/core/execution';
import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ClaudianSettings, Conversation, ConversationMetadataSnapshot, ConversationMutablePatch } from '@/core/types';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import { getSessionSettingsSnapshot, updateSessionProviderSettings, updateSessionReasoning } from '@/features/chat/sessions/sessionSettings';
import { activateTab, destroyTab } from '@/features/chat/tabs/TabLifecycle';
import { createTabRuntime } from '@/features/chat/tabs/TabRuntimeFactory';
import { t } from '@/i18n/i18n';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

afterEach(() => { ProviderWorkspaceRegistry.clear(); vi.restoreAllMocks(); document.body.replaceChildren(); });

async function setup(poolOptions: RuntimePoolFixtureOptions = {}) {
  const app = new App();
  Object.assign(app.vault.adapter, { basePath: '/vault' });
  const backend = new FakeSideBackend();
  vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockReturnValue(backend);
  ProviderWorkspaceRegistry.register('claude', { initialize: async () => ({}) });
  const settings: ClaudianSettings = Object.assign(structuredClone(DEFAULT_CLAUDIAN_SETTINGS), {
    model: 'claude-sonnet-4-5', permissionMode: 'normal', effortLevel: 'high', excludedTags: [],
    providerConfigs: { claude: claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'high']) },
  });
  const conversation = {
    id: 'conversation', providerId: 'claude', selectedModel: settings.model, sessionId: 'native',
    title: 'Conversation', messages: [], createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
  } as Conversation;
  let nativeHistory: Conversation['messages'] = [];
  // Other sessions a test mentions; any id not listed here does not exist.
  const mentionable = new Map<string, ConversationMetadataSnapshot>();
  const saves: ConversationMutablePatch[] = [];
  const statusChanges = vi.fn();
  const pool = createSessionRuntimePool(() => plugin, { onStatusChanged: statusChanges, ...poolOptions });
  const messaging = new SessionMessagingService({ getHost: () => plugin, getActiveConversationId: () => conversation.id, refreshModelControls: () => undefined });
  onTestFinished(() => messaging.dispose());
  const plugin = await createChatFeatureHost({
    sessionRuntimes: pool, bindSessionTools: id => messaging.bindSessionTools(id),
    app, settings,
    getConversationSummary: id => mentionable.get(id) ?? conversation,
    getConversationMetadata: id => id === conversation.id ? conversation : mentionable.get(id) ?? null,
    ensureConversationMetadataLoaded: vi.fn(async () => undefined),
    getConversationById: vi.fn(async () => ({ ...conversation, messages: structuredClone(nativeHistory) })),
    getConversationList: () => [{ ...conversation, messageCount: conversation.messages.length, preview: '' }], renameConversation: async () => undefined,
    findConversationAcrossViews: () => null,
    updateConversation: async (id: string, patch: ConversationMutablePatch) => {
      saves.push(structuredClone(patch));
      const { messages: _messages, ...metadata } = patch;
      Object.assign(mentionable.get(id) ?? conversation, metadata);
    },
    executionPersistence: {
      registerExecutionBinding() {}, releaseExecutionBinding() {},
      assertConversationExecutionAuthority: async () => undefined,
      persistExecutionSnapshot: async () => true, recordConversationActivity: async () => undefined,
    },
    projects: createProjectsFake(),
  });
  const workspace = await ProviderWorkspaceRegistry.ensureInitialized(plugin.providerHost, 'claude');
  const attach = async (options: { blank?: boolean; hydrate?: boolean; openConversation?: (id: string) => Promise<void> } = {}) => {
    const tab = await createTabRuntime({
      plugin, conversation: options.blank ? undefined : conversation, component: new Component(), containerEl: document.body.createDiv(),
      mentionDataProvider: new VaultMentionDataProvider(app), getProviderCatalogConfig: () => null,
      isRuntimeLive: () => true, openConversation: options.openConversation ?? (async () => undefined), startNewConversation: async () => undefined,
    });
    if (options.hydrate !== false) await tab.session.runtime.model.hydrate();
    activateTab(tab);
    return tab;
  };
  return { attach, pool, plugin, backend, workspace, messaging, saves, statusChanges, mentionable, setNativeHistory: (messages: Conversation['messages']) => { nativeHistory = messages; } };
}

/** Ends an idle provider session as its idle deadline does, which lets a detached model release its history. */
async function releaseProvider({ executionCoordinator }: ChatSessionRuntime): Promise<void> {
  executionCoordinator.markNativeHistoryChanged();
  await executionCoordinator.releaseForChangedHistory();
  expect(executionCoordinator.hasProviderSession).toBe(false);
}

it('reattaches a held blank draft session, with its selections, to the next presentation', async () => {
  const h = (await setup());
  const first = await h.attach({ blank: true });
  const runtime = first.session.runtime;
  await updateSessionProviderSettings(runtime, h.plugin, { selectedPermissionMode: 'yolo' });
  await h.plugin.mutateSettings(settings => { settings.savedProviderPermissionMode.claude = 'manual'; });
  const hold = h.pool.holdDraft(runtime);
  await destroyTab(first);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runtime.isDisposed).toBe(false);

  const second = await createTabRuntime({
    plugin: h.plugin, component: new Component(), containerEl: document.body.createDiv(),
    mentionDataProvider: new VaultMentionDataProvider(h.plugin.app), getProviderCatalogConfig: () => null,
    isRuntimeLive: () => true, openConversation: async () => undefined, startNewConversation: async () => undefined,
    draftSessionKey: hold.key,
  });
  hold.release();

  expect(second.session.runtime).toBe(runtime);
  expect(getSessionSettingsSnapshot(second.session.runtime, h.plugin).permissionMode).toBe('yolo');
  await destroyTab(second);
});

it('continues a requested response with no tab, then restores a pending approval and open response', async () => {
  const h = (await setup());
  const first = await h.attach();
  first.controllers.drafts.restore('main', { content: 'Read the note' });
  const sending = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const native = h.backend.latest;
  native.emitText('Before detach.');
  await waitFor(() => expect(first.state.currentTextContent).toBe('Before detach.'));
  await destroyTab(first);
  native.emitText(' While detached.');
  const approval = native.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    interactionId: 'approval', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId,
    kind: 'approval', toolName: 'Read', input: {}, description: 'Read note',
  }, new AbortController().signal);
  void approval.catch(() => undefined);
  await waitFor(() => expect(h.pool.get('conversation')?.statusAttention?.kind).toBe('action-required'));
  expect(native.cancelCalls).toBe(0);
  const second = await h.attach();
  expect(second.session.runtime).toBe(first.session.runtime);
  await waitFor(() => expect(second.dom.messagesEl.textContent).toContain('Before detach. While detached.'));
  fireEvent.click(within(second.dom.contentEl).getByRole('button', { name: 'Allow once' }));
  await expect(approval).resolves.toMatchObject({ value: 'Allow once' });
  native.emitText(' After reattach.');
  native.complete();
  await sending;
  expect(second.state.messages.at(-1)?.contentBlocks).toEqual([
    { type: 'text', content: 'Before detach. While detached. After reattach.' },
  ]);
  expect(h.saves.at(-1)?.messages?.at(-1)?.contentBlocks).toEqual(second.state.messages.at(-1)?.contentBlocks);
  expect(native.cancelCalls).toBe(0);
  await destroyTab(second);
});

it('keeps a model when history release declines', async () => {
  const releases: string[] = [];
  const h = await setup({ releaseHistory: async (id, canRelease) => {
    if (!canRelease()) return false;
    releases.push(id);
    return id !== 'conversation';
  } });
  h.setNativeHistory([{ id: 'retained', role: 'assistant', content: 'Keep this transcript', timestamp: testDate().getTime() }]);
  const first = await h.attach();
  const runtime = first.session.runtime;
  const model = runtime.model;
  await destroyTab(first);
  // Cleanup has returned false before the next user event can reattach this conversation.
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(releases).toEqual(['conversation']);
  expect(runtime.peekModel === model).toBe(true);
  const readHistory = vi.spyOn(h.plugin, 'loadConversationForSession');
  const second = await h.attach();
  expect(second.session.runtime.model === model).toBe(true);
  expect(second.dom.messagesEl.textContent).toContain('Keep this transcript');
  expect(readHistory).not.toHaveBeenCalled();
  await destroyTab(second);
});

it('keeps a detached model whose eviction save was overtaken by a newer change', async () => {
  const releases: string[] = [];
  const h = await setup({ releaseHistory: async (id, canRelease) => {
    if (!canRelease()) return false;
    releases.push(id);
    return true;
  } });
  const at = testDate().getTime();
  const tab = await h.attach();
  const runtime = tab.session.runtime;
  const model = runtime.model;
  const state = model.state;
  state.messages = [...state.messages, { id: 'local', role: 'assistant', content: 'Unsaved reply', timestamp: at }];
  state.markConversationDirty();
  const write = vi.spyOn(h.plugin, 'updateConversation');
  let finishWrite!: () => void;
  write.mockImplementationOnce(() => new Promise<void>(resolve => { finishWrite = resolve; }));

  await destroyTab(tab);
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  // Output that lands while eviction's save is writing is not in that save.
  state.messages = [...state.messages, { id: 'later', role: 'assistant', content: 'Later reply', timestamp: at }];
  state.markConversationDirty();
  finishWrite();
  await vi.waitFor(() => expect(state.hasPendingConversationSave).toBe(true));
  await new Promise<void>(resolve => setImmediate(resolve));

  expect(releases).toEqual([]);
  expect(runtime.peekModel === model).toBe(true);
  expect(model.state.messages.map(message => message.id)).toContain('later');
});

// The user continues a conversation in the provider's own client, which changes its native revision.
async function setupRevisionedSession(options: RuntimePoolFixtureOptions = {}) {
  const native = { revision: 'before' };
  // Each read's result, in call order; a read reports the revision current when it was requested.
  const reads: Array<string | null> = [];
  const read = options.readNativeHistoryRevision ?? (async () => native.revision);
  const h = await setup({ retainedDetachedSessions: 1, ...options, readNativeHistoryRevision: async id => {
    const revision = read(id);
    reads.push(await revision);
    return revision;
  } });
  const at = testDate().getTime();
  const cached = { id: 'cached', role: 'assistant' as const, content: 'Cached reply', timestamp: at };
  h.setNativeHistory([cached]);
  const first = await h.attach();
  const runtime = first.session.runtime;
  const model = runtime.model;
  await model.ensureExecutionInitialized();
  const continueElsewhere = () => {
    native.revision = 'after external turn';
    h.setNativeHistory([cached, { id: 'external', role: 'assistant', content: 'Reply from the CLI', timestamp: at }]);
  };
  const detach = async () => {
    await destroyTab(first);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runtime.peekModel === model).toBe(true);
  };
  return { h, native, reads, first, runtime, model, provider: h.backend.latest, continueElsewhere, detach };
}

async function selectDenialDuringBaselineRead() {
  let revision = 'before';
  let holdRead = false;
  const reading = deferred<void>();
  const releaseRead = deferred<void>();
  const ended = vi.fn();
  const s = await setupRevisionedSession({ onTurnEnded: ended, readNativeHistoryRevision: async () => {
    if (holdRead) {
      reading.resolve();
      await releaseRead.promise;
    }
    return revision;
  } });
  const denials = ['First command', 'Second command'];
  Object.assign(s.provider, { getReviewDenials: () => denials.map(label => ({
    value: label, label, action: { kind: 'command', subject: label, location: '/vault' }, approve: async () => {
      revision = 'after approval';
      denials.splice(denials.indexOf(label), 1);
      return true;
    },
  })) });
  const approval = s.first.executionCoordinator.approveRecentDenial();
  const picker = await within(s.first.dom.contentEl).findByRole('region', { name: t('chat.approval.review.pickerTitle') });
  const first = within(picker).getByRole('button', { name: 'First command' });
  expect(within(first).getByText('/vault')).toBeTruthy();
  holdRead = true;
  fireEvent.click(first);
  await reading.promise;
  return { s, approval, denials, ended, finishRead(changedTo?: string) {
    if (changedTo) revision = changedTo;
    holdRead = false;
    releaseRead.resolve();
  } };
}

it('dismisses a selected denial when native history changed outside Claudian before the approval', async () => {
  const { s, approval, denials, ended, finishRead } = await selectDenialDuringBaselineRead();
  finishRead('rewound elsewhere');
  expect(await approval).toBe('dismissed');
  expect(denials).toEqual(['First command', 'Second command']);
  // The change stays recorded, so a later selection is dismissed too.
  const retry = s.first.executionCoordinator.approveRecentDenial();
  fireEvent.click(await within(s.first.dom.contentEl).findByRole('button', { name: 'First command' }));
  expect(await retry).toBe('dismissed');
  expect(denials).toEqual(['First command', 'Second command']);
  expect(ended).not.toHaveBeenCalled();
  await destroyTab(s.first);
});

it('checks write authority after reading the idle approval baseline', async () => {
  const { s, approval, denials, ended, finishRead } = await selectDenialDuringBaselineRead();
  vi.spyOn(s.h.plugin.executionPersistence, 'assertConversationExecutionAuthority').mockRejectedValue(new Error('Write authority revoked'));
  finishRead();
  await expect(approval).rejects.toThrow('Write authority revoked');
  expect(denials).toEqual(['First command', 'Second command']);
  expect(ended).not.toHaveBeenCalled();
  await destroyTab(s.first);
});

it('retains remaining review denials after an idle approval writes native history', async () => {
  const { s, approval, finishRead } = await selectDenialDuringBaselineRead();
  finishRead();
  expect(await approval).toBe('approved');
  await s.detach();
  const second = await s.h.attach();
  expect(s.provider.disposeCalls).toBe(0);
  const retry = second.executionCoordinator.approveRecentDenial();
  fireEvent.click(await within(second.dom.contentEl).findByRole('button', { name: 'Second command' }));
  expect(await retry).toBe('approved');
  await destroyTab(second);
});

it.each([
  { change: 'none', reloads: false },
  { change: 'while detached', reloads: true },
  { change: 'while still shown', reloads: true },
] as const)('returning to a retained session with native history changed $change reloads: $reloads', async ({ change, reloads }) => {
  const s = await setupRevisionedSession();
  if (change === 'while still shown') s.continueElsewhere();
  await s.detach();
  if (change === 'while detached') s.continueElsewhere();

  const second = await s.h.attach();
  // The baseline from attach, then the check on return: the outcome is that comparison's, not a missing baseline's.
  expect(s.reads).toEqual(['before', reloads ? 'after external turn' : 'before', ...reloads ? ['after external turn'] : []]);
  expect(second.session.runtime).toBe(s.runtime);
  expect(s.runtime.peekModel === s.model).toBe(!reloads);
  expect(second.dom.messagesEl.textContent?.includes('Reply from the CLI')).toBe(reloads);
  // A stale provider process would answer from context that misses the external turn.
  expect(s.provider.disposeCalls).toBe(reloads ? 1 : 0);
  await destroyTab(second);
});

it('reloads a retained session whose revision can no longer be read after it was known', async () => {
  // DeepSeek's Host exited, releasing its writer lock to dsh web: the revision is unknown, not unchanged.
  let hostRunning = true;
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => hostRunning ? 'before' : null });
  await s.detach();
  hostRunning = false;
  s.continueElsewhere();

  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  expect(s.provider.disposeCalls).toBe(1);
  await destroyTab(second);
});

it('compares a quick reopen against the first baseline read still in flight', async () => {
  const firstRead = deferred<void>();
  let calls = 0;
  const native = { revision: 'before' };
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => {
    const revision = native.revision;
    if (++calls === 1) await firstRead.promise;
    return revision;
  } });
  await s.detach();
  native.revision = 'after external turn';
  s.continueElsewhere();

  const reopening = s.h.attach();
  firstRead.resolve();
  const second = await reopening;
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  expect(s.provider.disposeCalls).toBe(1);
  await destroyTab(second);
});

it('delivers a queued message after the provider transition that ends the session it waits behind', async () => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  // Its end is published while the transition still refuses sessions.
  s.provider.backgroundTasks = [{ id: 'server', kind: 'shell', description: 'Dev server', since: testDate().getTime() }];
  await s.detach();
  s.continueElsewhere();
  expect(await s.h.messaging.sendAsUser('conversation', { text: 'Continue after CLI' })).toBe('queued');
  const requested = s.h.backend.nextRequest(() => true);
  await s.h.plugin.providerHost.executionLifecycleRegistry.runTransition(['claude'], async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  expect((await requested).input).toEqual([{ type: 'text', text: 'Continue after CLI' }]);
  s.h.backend.latest.complete();
  await s.runtime.turns.drain();
});

it('delivers a message whose provider transition begins while it is being prepared', async () => {
  const h = await setup();
  const { executionLifecycleRegistry } = h.plugin.providerHost;
  const finish = deferred<void>();
  onTestFinished(() => finish.resolve());
  let transition: Promise<void> | undefined;
  const read = h.plugin.getReconciledConversation.bind(h.plugin);
  vi.spyOn(h.plugin, 'getReconciledConversation').mockImplementation(async id => {
    // The message's own turn has started; it reads the binding just before acquiring a provider session.
    if (h.pool.get(id)?.turns.isActive) transition ??= executionLifecycleRegistry.runTransition(['claude'], () => finish.promise);
    return read(id);
  });
  const requested = h.backend.nextRequest(() => true);
  await h.messaging.sendAsUser('conversation', { text: 'Sent during a settings change' });
  const { mailbox } = h.pool.get('conversation')!;
  await waitFor(() => expect(transition).toBeDefined());
  await waitFor(() => expect(mailbox?.hasPending).toBe(true));
  expect(h.backend.sessions).toHaveLength(0);

  finish.resolve();
  await transition;
  expect((await requested).input).toEqual([{ type: 'text', text: 'Sent during a settings change' }]);
  h.backend.latest.complete();
  await h.pool.get('conversation')!.turns.drain();
});

it('delivers a message whose provider transition begins after its session is ready', async () => {
  const s = await setupRevisionedSession();
  await s.detach();
  const { executionLifecycleRegistry } = s.h.plugin.providerHost;
  const finish = deferred<void>();
  onTestFinished(() => finish.resolve());
  let transition: Promise<void> | undefined;
  const resolveWorkspace = ProviderRegistry.resolveExecutionWorkspace.bind(ProviderRegistry);
  vi.spyOn(ProviderRegistry, 'resolveExecutionWorkspace').mockImplementation(async (...args) => {
    transition ??= executionLifecycleRegistry.runTransition(['claude'], () => finish.promise);
    return resolveWorkspace(...args);
  });
  const requested = s.h.backend.nextRequest(() => true);
  await s.h.messaging.sendAsUser('conversation', { text: 'Sent during a settings change' });
  await waitFor(() => expect(transition).toBeDefined());
  await s.runtime.turns.drain();
  expect(s.runtime.mailbox?.hasPending).toBe(true);

  finish.resolve();
  await transition;
  expect((await requested).input).toEqual([{ type: 'text', text: 'Sent during a settings change' }]);
  s.h.backend.latest.complete();
  await s.runtime.turns.drain();
});

it('does not strand a prompt queued behind a message that a provider transition defers', async () => {
  const h = await setup();
  const tab = await h.attach();
  const { runtime } = tab.session;
  const { executionLifecycleRegistry } = h.plugin.providerHost;
  const reading = deferred<void>();
  const release = deferred<void>();
  const finish = deferred<void>();
  onTestFinished(() => finish.resolve());
  let transition: Promise<void> | undefined;
  const read = h.plugin.getReconciledConversation.bind(h.plugin);
  vi.spyOn(h.plugin, 'getReconciledConversation').mockImplementation(async id => {
    if (!transition && runtime.turns.isActive) {
      transition = executionLifecycleRegistry.runTransition(['claude'], () => finish.promise);
      reading.resolve();
      await release.promise;
    }
    return read(id);
  });
  await h.messaging.sendAsUser('conversation', { text: 'Session message' });
  await reading.promise;
  tab.controllers.drafts.restore('main', { content: 'My own prompt' });
  await tab.controllers.inputController.sendMessage();
  expect(runtime.model.hasQueuedInput).toBe(true);
  release.resolve();
  // The provider still refuses sessions, so the prompt returns to the composer instead of staying queued.
  await waitFor(() => expect(tab.dom.inputEl.value).toBe('My own prompt'));
  expect(runtime.model.hasQueuedInput).toBe(false);

  const requested = h.backend.nextRequest(() => true);
  finish.resolve();
  await transition;
  expect((await requested).input).toEqual([{ type: 'text', text: 'Session message' }]);
  h.backend.latest.complete();
  await runtime.turns.drain();
  await destroyTab(tab);
});

it.each(['disconnect', 'provider transition'] as const)('does not strand a prompt queued behind a message whose acknowledgement a %s loses', async loss => {
  const h = await setup();
  const tab = await h.attach();
  const { runtime } = tab.session;
  await runtime.model.ensureExecutionInitialized();
  const native = h.backend.latest;
  native.confirmOnExecute = false;
  const handedOff = h.backend.nextRequest(() => true);
  await h.messaging.sendAsUser('conversation', { text: 'Session message' });
  await handedOff;
  tab.controllers.drafts.restore('main', { content: 'My own prompt' });
  await tab.controllers.inputController.sendMessage();
  expect(runtime.model.hasQueuedInput).toBe(true);

  const finish = deferred<void>();
  onTestFinished(() => finish.resolve());
  const next = h.backend.nextRequest(() => true);
  let resent: Promise<unknown> | undefined;
  if (loss === 'disconnect') {
    native.confirmOnExecute = true;
    native.fail('Connection lost');
  } else {
    const transition = h.plugin.providerHost.executionLifecycleRegistry.runTransition(['claude'], () => finish.promise);
    // The provider still refuses sessions, so the prompt returns to the composer.
    await vi.waitUntil(() => tab.dom.inputEl.value === 'My own prompt');
    finish.resolve();
    await transition;
    resent = tab.controllers.inputController.sendMessage();
  }
  // The uncertain session message is never sent again.
  expect((await next).input).toEqual([{ type: 'text', text: 'My own prompt' }]);
  expect(runtime.model.hasQueuedInput).toBe(false);
  h.backend.latest.complete();
  await resent;
  await runtime.turns.drain();
  expect(h.backend.sessions.flatMap(session => session.requests)).toHaveLength(2);
  await destroyTab(tab);
});

it('detects an outside change that lands while a session kept by its native task reloads', async () => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  await s.detach();
  s.continueElsewhere();
  const load = s.h.plugin.loadConversationForSession.bind(s.h.plugin);
  const at = testDate().getTime();
  vi.spyOn(s.h.plugin, 'loadConversationForSession').mockImplementationOnce(async id => {
    const loaded = await load(id);
    s.native.revision = 'after a second external turn';
    s.h.setNativeHistory([{ id: 'second', role: 'assistant', content: 'Second reply from the CLI', timestamp: at }]);
    return loaded;
  });
  await s.h.pool.revalidate('conversation');
  await s.h.pool.revalidate('conversation');
  expect(s.runtime.model.state.messages.map(message => message.content)).toEqual(['Second reply from the CLI']);
});

it('shows automatic output once after an external change reloads a session its native task keeps alive', async () => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  await s.detach();
  s.continueElsewhere();
  expect(await s.h.messaging.sendAsUser('conversation', { text: 'Continue after CLI' })).toBe('queued');

  const at = testDate().getTime();
  s.h.setNativeHistory([
    { id: 'external', role: 'assistant', content: 'Reply from the CLI', timestamp: at },
    { id: 'native-wake', role: 'assistant', isAutomaticResponse: true, content: '', timestamp: at,
      contentBlocks: [{ type: 'task_notification', content: 'Command finished' }] },
  ]);
  s.provider.emitSessionEvent({ type: 'task_notification', content: 'Command finished' });
  await s.runtime.awaitBackgroundWork();
  await new Promise<void>(resolve => setImmediate(resolve));
  const { messages } = s.runtime.model.state;
  expect(messages.map(message => message.content)).toContain('Reply from the CLI');
  expect(messages.flatMap(message => message.contentBlocks ?? [])
    .filter(block => block.type === 'task_notification')).toHaveLength(1);
});

it('reads a detached session that changed outside Claudian from native history', async () => {
  const s = await setupRevisionedSession();
  await s.detach();
  s.continueElsewhere();
  const at = testDate().getTime();
  s.h.setNativeHistory([
    { id: 'prompt', role: 'user', content: 'Asked in the CLI', timestamp: at },
    { id: 'external', role: 'assistant', content: 'Reply from the CLI', timestamp: at },
  ]);
  const { port } = s.h.messaging.bindSessionTools('conversation');
  const read = await port.read({ sessionId: 'conversation' }, new AbortController().signal);
  expect(JSON.stringify(read)).toContain('Reply from the CLI');
});

it('releases an unmodified transcript without rewriting its record', async () => {
  const h = await setup();
  const tab = await h.attach();
  const { runtime } = tab.session;
  await runtime.model.ensureExecutionInitialized();
  await destroyTab(tab);
  await releaseProvider(runtime);
  await waitFor(() => expect(runtime.peekModel).toBeNull());
  expect(h.saves).toEqual([]);
});

it('refuses a send through a provider session that cannot release yet and replaces it once it can', async () => {
  const s = await setupRevisionedSession();
  // A background shell task from the earlier turn keeps the provider process from releasing.
  s.provider.liveNativeTask = true;
  await s.detach();
  s.continueElsewhere();

  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  expect(s.provider.disposeCalls).toBe(0);
  second.controllers.drafts.restore('main', { content: 'Continue from the CLI turn' });
  await second.controllers.inputController.sendMessage();
  expect(s.provider.requests).toHaveLength(0);
  expect(s.h.backend.sessions).toHaveLength(1);
  // The refusal names what the user must do, not a generic retry.
  expect(Notice).toHaveBeenLastCalledWith(t('chat.changedOutsideWithBackgroundTask'));

  s.provider.liveNativeTask = false;
  second.controllers.drafts.restore('main', { content: 'Continue from the CLI turn' });
  const sending = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.h.backend.sessions).toHaveLength(2));
  expect(s.provider.disposeCalls).toBe(1);
  expect(s.provider.requests).toHaveLength(0);
  await waitFor(() => expect(s.h.backend.latest.requests).toHaveLength(1));
  s.h.backend.latest.complete();
  await sending;
  await destroyTab(second);
});

it('queues mailbox input while a native task prevents replacement after an external history change', async () => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  await s.detach();
  s.continueElsewhere();
  const requested = s.h.backend.nextRequest(() => true);
  const status = await s.h.messaging.sendAsUser('conversation', { text: 'Continue after CLI' });
  expect(status).toBe('queued');
  expect(s.provider.requests).toHaveLength(0);
  expect(s.provider.disposeCalls).toBe(0);
  s.provider.liveNativeTask = false;
  s.provider.emitSessionEvent({ type: 'background_tasks_changed' });
  const request = await requested;
  expect(request.input).toEqual([{ type: 'text', text: 'Continue after CLI' }]);
  expect(s.provider.disposeCalls).toBe(1);
  expect(s.h.backend.latest).not.toBe(s.provider);
  expect(s.runtime.model.state.messages.some(message => message.content === 'Reply from the CLI')).toBe(true);
  s.h.backend.latest.complete();
  await s.runtime.turns.drain();
});

it('counts a provider-started background turn as its own work, so a send during its live task still reaches the session', async () => {
  const s = await setupRevisionedSession();
  // A task notification: the provider writes and starts the turn before Claudian observes it.
  s.provider.liveNativeTask = true;
  s.native.revision = 'task notification written';
  s.provider.emitBackgroundEvent({ type: 'background_turn_started' });
  expect(s.runtime.isMainWorking).toBe(true);
  s.native.revision = 'background turn written';
  // The turn leaves the next background task running, which keeps the provider process from releasing.
  s.provider.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed', nativeAssistantId: 'background-checkpoint' });
  expect(await s.h.pool.whenSettled('conversation')).toBe(true);
  await s.detach();

  const second = await s.h.attach();
  expect(s.provider.disposeCalls).toBe(0);
  second.controllers.drafts.restore('main', { content: 'Continue after the task notification' });
  const sending = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.provider.requests).toHaveLength(1));
  expect(s.h.backend.sessions).toHaveLength(1);
  s.provider.complete();
  await sending;
  await destroyTab(second);
});

it('counts a send during a provider-started background turn as its own work, so later sends during its live task still reach the session', async () => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  s.native.revision = 'task notification written';
  s.provider.emitBackgroundEvent({ type: 'background_turn_started' });
  // The user sends before the background turn's first token; native folds it into that turn.
  s.first.controllers.drafts.restore('main', { content: 'Meanwhile' });
  const sending = s.first.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.provider.requests).toHaveLength(1));
  s.native.revision = 'background turn and send written';
  s.provider.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'provider-ended' });
  s.provider.complete();
  await sending;
  expect(await s.h.pool.whenSettled('conversation')).toBe(true);
  await s.detach();

  const second = await s.h.attach();
  expect(s.provider.disposeCalls).toBe(0);
  second.controllers.drafts.restore('main', { content: 'Continue while the task runs' });
  const next = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.provider.requests).toHaveLength(2));
  expect(s.h.backend.sessions).toHaveLength(1);
  s.provider.complete();
  await next;
  await destroyTab(second);
});

it('replaces a delayed stale provider session from the conversation binding current at send', async () => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  await s.detach();
  s.continueElsewhere();
  const second = await s.h.attach();
  // The conversation acquired its native session id after the stale process was bound.
  const readHistory = vi.mocked(s.h.plugin.getConversationById).getMockImplementation()!;
  vi.mocked(s.h.plugin.getConversationById).mockImplementation(async id => {
    const conversation = await readHistory(id);
    return conversation && { ...conversation, sessionId: 'acquired-after-first-send' };
  });

  s.provider.liveNativeTask = false;
  second.controllers.drafts.restore('main', { content: 'Continue from the CLI turn' });
  const sending = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.h.backend.sessions).toHaveLength(2));
  expect(s.h.backend.latest.config.resumeSeed?.providerSessionId).toBe('acquired-after-first-send');
  await waitFor(() => expect(s.h.backend.latest.requests).toHaveLength(1));
  s.h.backend.latest.complete();
  await sending;
  await destroyTab(second);
});

it('compares a quick reopen against a baseline read still in flight after hydration', async () => {
  let hostRunning = false;
  const retryStarted = deferred<void>();
  const finishRetry = deferred<void>();
  const native = { revision: 'before' };
  const h = await setup({ retainedDetachedSessions: 1, readNativeHistoryRevision: async () => {
    if (!hostRunning) return null;
    const revision = native.revision;
    retryStarted.resolve();
    await finishRetry.promise;
    return revision;
  } });
  const readHistory = vi.mocked(h.plugin.getConversationById).getMockImplementation()!;
  vi.spyOn(h.plugin, 'getConversationById').mockImplementation(async id => { hostRunning = true; return readHistory(id); });
  const first = await h.attach();
  await first.session.runtime.model.ensureExecutionInitialized();
  const provider = h.backend.latest;
  await retryStarted.promise;
  await destroyTab(first);
  native.revision = 'external';
  h.setNativeHistory([{ id: 'external', role: 'assistant', content: 'External during the retry', timestamp: testDate().getTime() }]);

  const reopening = h.attach();
  finishRetry.resolve();
  const second = await reopening;
  expect(second.dom.messagesEl.textContent).toContain('External during the retry');
  expect(provider.disposeCalls).toBe(1);
  await destroyTab(second);
});

it.each(['completed', 'pending'] as const)('keeps its own completed turn when reopening with a %s settlement revision read', async settlementRead => {
  let revision = 'before';
  let holdNextRead = false;
  const readStarted = deferred<void>();
  const finishRead = deferred<void>();
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => {
    const current = revision;
    if (holdNextRead) {
      holdNextRead = false;
      readStarted.resolve();
      await finishRead.promise;
    }
    return current;
  } });
  s.first.controllers.drafts.restore('main', { content: 'Continue' });
  const sending = s.first.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.provider.requests).toHaveLength(1));
  // The provider appends this turn to native history before the turn settles.
  revision = 'after own turn';
  holdNextRead = settlementRead === 'pending';
  s.provider.emitText('Own reply');
  s.provider.complete();
  await sending;
  await waitFor(() => expect(s.runtime.isWorking).toBe(false));
  if (settlementRead === 'pending') await readStarted.promise;
  await s.detach();

  // Revalidation starts while the settlement read still holds the old baseline.
  // Both reads see the same post-turn token: there has been no external write.
  const reopening = s.h.attach();
  finishRead.resolve();
  const second = await reopening;
  const keptModel = s.runtime.peekModel === s.model;
  const transcript = second.dom.messagesEl.textContent;
  const disposals = s.provider.disposeCalls;
  await destroyTab(second);
  expect(keptModel).toBe(true);
  expect(transcript).toContain('Own reply');
  expect(disposals).toBe(0);
});

it.each(['completed', 'pending'] as const)('learns an initially unknown native revision after hydration with a %s initial read', async initialRead => {
  let hostRunning = false;
  const finishInitialRead = deferred<void>();
  const hydratedRead = deferred<void>();
  const native = { revision: 'hydrated' };
  const h = await setup({ retainedDetachedSessions: 1,
    readNativeHistoryRevision: async () => {
      const revision = hostRunning ? native.revision : null;
      if (revision === null && initialRead === 'pending') await finishInitialRead.promise;
      if (revision !== null) hydratedRead.resolve();
      return revision;
    },
  });
  const readHistory = vi.mocked(h.plugin.getConversationById).getMockImplementation()!;
  vi.spyOn(h.plugin, 'getConversationById').mockImplementation(async id => {
    hostRunning = true;
    return readHistory(id);
  });
  const first = await h.attach();
  finishInitialRead.resolve();
  await first.session.runtime.model.ensureExecutionInitialized();
  const provider = h.backend.latest;
  await destroyTab(first);
  // The baseline is the read hydration started; the external write must come after it.
  await hydratedRead.promise;
  native.revision = 'external';
  h.setNativeHistory([{ id: 'external', role: 'assistant', content: 'External after host startup', timestamp: testDate().getTime() }]);

  const second = await h.attach();
  expect(second.dom.messagesEl.textContent).toContain('External after host startup');
  expect(provider.disposeCalls).toBe(1);
  await destroyTab(second);
});

it('reopening a new session during its first reply cannot establish a partial checkpoint', async () => {
  let revision = 'partial';
  const h = await setup({ readNativeHistoryRevision: async () => revision });
  Object.assign(h.plugin, { createConversation: async () => h.plugin.getConversationSummary('conversation') });
  const first = await h.attach({ blank: true });
  const started = h.backend.nextRequest(() => true);
  const sending = first.controllers.inputController.sendMessage({ destination: 'main', content: 'Start' });
  await started;
  const provider = h.backend.latest;
  provider.liveNativeTask = true;
  provider.beginNativeHistoryCheck = () => ({ classify: () => 'external', dispose() {} });
  await destroyTab(first);
  const second = await h.attach();
  expect(second.session.runtime).toBe(first.session.runtime);
  await second.session.runtime.history.drain();
  revision = 'completed';
  provider.complete();
  await sending;
  await second.session.runtime.history.drain();
  expect(second.session.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  revision = 'outside reply';
  expect(await second.session.runtime.history.beforeWrite()).toBe('stale');
  await destroyTab(second);
});

it('keeps a known baseline when native history changes during hydration', async () => {
  let revision = 'before';
  const h = await setup({ retainedDetachedSessions: 1, readNativeHistoryRevision: async () => revision });
  const entered = deferred<void>();
  const finish = deferred<void>();
  const readHistory = vi.mocked(h.plugin.getConversationById).getMockImplementation()!;
  vi.mocked(h.plugin.getConversationById).mockImplementationOnce(async id => {
    const snapshot = await readHistory(id);
    entered.resolve();
    await finish.promise;
    return snapshot;
  });
  const opening = h.attach();
  await entered.promise;
  revision = 'external';
  h.setNativeHistory([{ id: 'external', role: 'assistant', content: 'Arrived during hydration', timestamp: testDate().getTime() }]);
  finish.resolve();
  const first = await opening;
  expect(first.dom.messagesEl.textContent).not.toContain('Arrived during hydration');
  await destroyTab(first);
  const second = await h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Arrived during hydration');
  await destroyTab(second);
});

it.each(['token read', 'history eviction', 'provider release'] as const)(
  'concurrent openers wait for the same revalidation during %s', async phase => {
    const entered = deferred<void>();
    const finish = deferred<void>();
    let held = false;
    let revision = 'before';
    const barrier = async () => { entered.resolve(); await finish.promise; };
    const s = await setupRevisionedSession({
      readNativeHistoryRevision: async () => {
        if (held && phase === 'token read') { held = false; await barrier(); }
        return revision;
      },
      releaseHistory: async (_id, canRelease) => {
        if (held && phase === 'history eviction') { held = false; await barrier(); }
        return canRelease();
      },
    });
    await s.detach();
    s.continueElsewhere();
    revision = 'external';
    if (phase === 'provider release') {
      // A new snapshot forces release to await the persistence boundary.
      s.provider.establishChild('native');
      vi.spyOn(s.h.plugin.executionPersistence, 'persistExecutionSnapshot').mockImplementation(async () => {
        if (held) { held = false; await barrier(); }
        return true;
      });
    }
    held = true;
    const opening = s.h.attach().then(tab => ({ tab }), error => ({ error }));
    await entered.promise;
    const joined = s.h.pool.revalidate('conversation');
    const competing = s.h.attach().then(tab => ({ tab }), error => ({ error }));
    await new Promise<void>(resolve => setImmediate(resolve));
    const attachedBeforeRelease = s.h.pool.getAttachment('conversation') !== null;
    const disposedBeforeRelease = s.provider.disposeCalls;
    finish.resolve();
    const [first, other] = await Promise.all([opening, competing]);
    await joined;
    const shown = 'tab' in first ? first.tab : 'tab' in other ? other.tab : null;
    const transcript = shown?.dom.messagesEl.textContent;
    if ('tab' in first) await destroyTab(first.tab);
    if ('tab' in other) await destroyTab(other.tab);
    expect(attachedBeforeRelease).toBe(false);
    expect(joined !== null).toBe(true);
    // The stale provider session is released before the history is.
    expect(disposedBeforeRelease).toBe(phase === 'history eviction' ? 1 : 0);
    expect('tab' in first).toBe(true);
    expect('error' in other).toBe(true);
    expect(transcript).toContain('Reply from the CLI');
    expect(s.provider.disposeCalls).toBe(1);
  },
);

/** A revision read that the test holds once, after the fixture's own reads. */
function holdableRead(native: { revision: string }) {
  let hold: ReturnType<typeof deferred<void>> | null = null;
  const held = deferred<void>();
  return {
    held: held.promise,
    holdNext: () => { const release = deferred<void>(); hold = release; return release; },
    read: async () => {
      const revision = native.revision;
      const current = hold;
      if (current) { hold = null; held.resolve(); await current.promise; }
      return revision;
    },
  };
}

async function startDuringSettlement(source: 'queued message' | 'composer', outside = false) {
  const native = { revision: 'before' };
  const gate = holdableRead(native);
  const s = await setupRevisionedSession({ readNativeHistoryRevision: gate.read });
  s.provider.liveNativeTask = true;
  const requested = s.h.backend.nextRequest(() => true);
  const first = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'First' });
  await requested;
  const queued = source === 'queued message';
  const status = queued ? await s.h.messaging.sendAsUser('conversation', { text: 'Next' }) : null;
  expect(status).toBe(queued ? 'queued' : null);
  const coordinator = s.runtime.executionCoordinator;
  const execute = coordinator.execute.bind(coordinator);
  const admitted = deferred<void>();
  vi.spyOn(coordinator, 'execute').mockImplementation((...args) => {
    admitted.resolve();
    return execute(...args);
  });
  native.revision = 'after first';
  const finishRead = gate.holdNext();
  s.provider.complete();
  await first;
  await gate.held;
  if (outside) native.revision = 'outside reply';
  const next = s.h.backend.nextRequest(() => true);
  const sending = queued ? undefined : s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Next' });
  await admitted.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  const earlyRequests = s.provider.requests.length;
  finishRead.resolve();
  expect(earlyRequests).toBe(1);
  return { ...s, next, sending, native };
}

it.each(['queued message', 'composer'] as const)('orders the next %s after the preceding settlement read', async source => {
  const s = await startDuringSettlement(source);
  await s.next;
  s.native.revision = 'after second';
  s.provider.complete();
  await s.sending;
  await s.runtime.turns.drain();
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  expect(s.provider.requests).toHaveLength(2);
  await destroyTab(s.first);
});

it('rechecks for an outside write after the preceding settlement sampled the transcript', async () => {
  const s = await startDuringSettlement('composer', true);
  await s.sending;
  expect(Notice).toHaveBeenLastCalledWith(t('chat.changedOutsideWithBackgroundTask'));
  expect(s.provider.requests).toHaveLength(1);
  await destroyTab(s.first);
});

it('invalidates only the binding that predates an outside change, even before the model reloads', async () => {
  const s = await setupRevisionedSession({ releaseHistory: async () => false });
  s.continueElsewhere();
  const send = async (content: string) => {
    const next = s.h.backend.nextRequest(() => true);
    const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content });
    await next;
    s.native.revision = content;
    s.h.backend.latest.complete();
    await sending;
    // Join the declined refresh before sending from the retained model.
    await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  };
  await send('First');
  const replacement = s.h.backend.latest;
  expect(replacement).not.toBe(s.provider);
  await send('Second');
  expect(s.h.backend.latest === replacement).toBe(true);
  await s.runtime.history.drain();
  s.continueElsewhere();
  await send('Third');
  expect(s.h.backend.latest).not.toBe(replacement);
  await destroyTab(s.first);
});

it('retains an already queued delivery when the preflight detects an outside write and a live task', async () => {
  const s = await startDuringSettlement('queued message', true);
  await s.runtime.turns.drain();
  expect(s.runtime.mailbox?.hasPending).toBe(true);
  expect(s.provider.requests).toHaveLength(1);
  s.provider.liveNativeTask = false;
  s.provider.emitSessionEvent({ type: 'background_tasks_changed' });
  expect((await s.next).input).toEqual([{ type: 'text', text: 'Next' }]);
  expect(s.h.backend.latest).not.toBe(s.provider);
  s.h.backend.latest.complete();
  await s.runtime.turns.drain();
  await destroyTab(s.first);
});

async function queueDuringUnreadableHistory() {
  let firstSettled = false;
  let postTurnReads = 0;
  const unavailable = deferred<void>();
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => {
    if (!firstSettled) return 'before';
    if (++postTurnReads === 1) return 'after first';
    if (postTurnReads === 2) {
      unavailable.resolve();
      return null;
    }
    return 'after first';
  } });
  s.provider.liveNativeTask = true;
  const requested = s.h.backend.nextRequest(() => true);
  const first = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'First' });
  await requested;
  for (const text of ['Second', 'Third']) {
    expect(await s.h.messaging.sendAsUser('conversation', { text })).toBe('queued');
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  firstSettled = true;
  s.provider.complete();
  await first;
  await unavailable.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  return s;
}

it('an interrupt gets its own history check without waiting for a lower priority message to retry', async () => {
  const s = await queueDuringUnreadableHistory();
  try {
    await s.runtime.mailbox!.deliver({ message: { sender: { kind: 'user' }, text: 'Priority' }, mode: 'interrupt', signal: new AbortController().signal });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(s.provider.requests[1]?.input).toEqual([{ type: 'text', text: 'Priority' }]);
    s.provider.complete();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(s.provider.requests[2]?.input).toEqual([{ type: 'text', text: 'Second' }]);
  } finally {
    s.runtime.stopForUser();
    vi.useRealTimers();
    await destroyTab(s.first);
  }
});

it.each(['retry', 'stop'] as const)('retains queued messages during an unreadable preflight until %s', async action => {
  const s = await queueDuringUnreadableHistory();
  try {
    expect(s.runtime.mailbox?.hasPending).toBe(true);
    expect(s.provider.requests).toHaveLength(1);
    // Runtime publications while the read is unavailable must not immediately resubmit.
    s.runtime.publish('work');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(s.provider.requests).toHaveLength(1);
    if (action === 'stop') s.runtime.stopForUser();
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (action === 'retry') {
      s.provider.complete();
      await new Promise<void>(resolve => setImmediate(resolve));
      s.provider.complete();
    }
    await s.runtime.turns.drain();
    expect(s.provider.requests.map(request => request.input)).toEqual(
      (action === 'retry' ? ['First', 'Second', 'Third'] : ['First']).map(text => [{ type: 'text', text }]),
    );
    expect(s.runtime.mailbox?.hasPending).toBe(false);
  } finally {
    vi.useRealTimers();
    await destroyTab(s.first);
  }
});

async function attemptSend(s: Awaited<ReturnType<typeof setupRevisionedSession>>, content = 'Continue') {
  const request = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content });
  const started = await Promise.race([request.then(() => true), sending.then(() => false)]);
  if (started) s.h.backend.latest.complete();
  await sending;
  return started;
}

it('checks the entire change asynchronously at settlement and admission while retaining a job', async () => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  s.provider.beginNativeHistoryCheck = () => ({
    classify: async (previous, current) => previous === 'before' && current === 'title' ? 'local' : 'external',
    dispose() {},
  });
  s.native.revision = 'title';
  const next = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Continue' });
  expect(await Promise.race([next.then(() => true), sending.then(() => false)])).toBe(true);
  s.native.revision = 'outside and own reply';
  s.provider.complete();
  await sending;
  await s.runtime.history.drain();
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(true);
  expect(await attemptSend(s)).toBe(false);
  await destroyTab(s.first);
});

it.each(['reject', 'timeout'] as const)('keeps the earlier checkpoint on lookup %s and recovers without replacing a retained task', async failure => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  let recovered = false;
  const signals: AbortSignal[] = [];
  const held = deferred<'external'>();
  s.provider.beginNativeHistoryCheck = () => ({
    classify: (previous, _, _write, signal) => {
      if (recovered) return previous === 'before' ? 'local' : 'external';
      if (failure === 'reject') throw new Error('Page unavailable');
      if (signal) signals.push(signal);
      return held.promise;
    },
    dispose() {},
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    s.native.revision = 'unverified change';
    s.runtime.history.settled({ kind: 'automatic' });
    await vi.advanceTimersByTimeAsync(5_000);
    await s.runtime.history.drain();
    const check = s.runtime.history.beforeWrite();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await check).toBe('unavailable');
    expect(signals.map(signal => signal.aborted)).toEqual(failure === 'timeout' ? [true, true] : []);
    recovered = true;
    expect(await s.runtime.history.beforeWrite()).toBe('current');
    held.resolve('external');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
    expect(s.provider.disposeCalls).toBe(0);
  } finally {
    vi.useRealTimers();
    await destroyTab(s.first);
  }
});

it('replaces an idle session once after a failed range lookup and checks the new binding before sending', async () => {
  const s = await setupRevisionedSession();
  s.provider.beginNativeHistoryCheck = () => ({
    classify: async () => { throw new Error('History page unavailable'); },
    dispose() {},
  });
  s.continueElsewhere();
  expect(await attemptSend(s)).toBe(true);
  expect(s.provider.disposeCalls).toBe(1);
  expect(s.h.backend.latest.requests).toHaveLength(1);
  await destroyTab(s.first);
});

it.each(['automatic turn', 'replacement'] as const)('discards an async decision overtaken by a new %s', async reason => {
  const s = await setupRevisionedSession();
  const started = deferred<void>();
  const decision = deferred<'external'>();
  s.provider.beginNativeHistoryCheck = () => ({
    classify: () => { started.resolve(); return decision.promise; },
    dispose() {},
  });
  s.native.revision = 'during lookup';
  const check = s.runtime.history.beforeWrite();
  await started.promise;
  const coordinator = s.runtime.executionCoordinator;
  if (reason === 'replacement') {
    coordinator.markNativeHistoryChanged();
    await coordinator.releaseForChangedHistory();
    await coordinator.prepare();
  } else {
    s.provider.emitBackgroundEvent({ type: 'background_turn_started' });
  }
  expect(s.h.backend.latest === s.provider).toBe(reason === 'automatic turn');
  decision.resolve('external');
  expect(await check).toBe(reason === 'replacement' ? 'unavailable' : 'current');
  expect(s.runtime.history.needsRefresh).toBe(false);
  if (reason === 'automatic turn') {
    s.provider.beginNativeHistoryCheck = undefined;
    s.provider.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' });
  }
  await destroyTab(s.first);
});

async function settleWithWriterLease() {
  const s = await setupRevisionedSession();
  let writer = Symbol();
  s.provider.beginNativeHistoryCheck = () => ({
    exclusiveWriter: () => writer,
    classify: (_previous, _current, write) => write ? 'unknown' : 'external',
    dispose() {},
  });
  const requested = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Start' });
  await requested;
  s.native.revision = 'acknowledged';
  s.provider.complete();
  await sending;
  await s.runtime.history.drain();
  return { ...s, reacquire: () => { writer = Symbol(); } };
}

it('accepts late revisions only within one exclusive writer lease, including before a task wakes', async () => {
  const s = await settleWithWriterLease();
  s.provider.liveNativeTask = true;
  s.native.revision = 'finalized';
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  s.native.revision = 'task reminder';
  expect(await attemptSend(s)).toBe(true);
  await s.runtime.history.drain();
  s.reacquire();
  s.continueElsewhere();
  expect(await attemptSend(s)).toBe(false);
  expect(s.provider.requests).toHaveLength(2);
  await destroyTab(s.first);
});

it('records late writes before idle release without claiming changes after release', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const s = await settleWithWriterLease();
    s.native.revision = 'finalized';
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(s.provider.disposeCalls).toBe(1);
    const loaded = vi.mocked(s.h.plugin.getConversationById).mock.calls.length;
    await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
    expect(s.h.plugin.getConversationById).toHaveBeenCalledTimes(loaded);
    s.continueElsewhere();
    await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
    expect(s.first.dom.messagesEl.textContent).toContain('Reply from the CLI');
    await destroyTab(s.first);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['rejected', 'authorized'] as const)('preserves outside work that arrives during %s handoff preparation', async result => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  vi.spyOn(s.h.plugin.executionPersistence, 'assertConversationExecutionAuthority').mockImplementationOnce(async () => {
    s.continueElsewhere();
    if (result === 'rejected') throw new Error('Authority revoked');
  });
  expect(await attemptSend(s)).toBe(false);
  expect(s.provider.requests).toHaveLength(0);
  await s.detach();
  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  await destroyTab(second);
});

it('refreshes the attached transcript after a send replaces an outdated native process', async () => {
  const s = await setupRevisionedSession();
  s.continueElsewhere();
  expect(await attemptSend(s)).toBe(true);
  expect(s.provider.disposeCalls).toBe(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(s.first.dom.messagesEl.textContent).toContain('Reply from the CLI');
  await destroyTab(s.first);
});

it('does not turn a background interaction into a transcript write', async () => {
  const s = await setupRevisionedSession();
  s.continueElsewhere();
  s.provider.emitBackgroundEvent({ type: 'background_turn_started', interactionOnly: true });
  s.provider.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' });
  await s.h.pool.whenSettled('conversation');
  await s.detach();
  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  await destroyTab(second);
});

it.each(['local', 'mixed'] as const)('uses request identity when a %s turn reaches disk after completion', async kind => {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  s.provider.beginNativeHistoryCheck = () => ({
    classify: (previous, current, write) => previous === 'before' && current === 'local'
      && write?.kind === 'turn' && write.turnId === turnId ? 'local' : 'external',
    dispose: () => undefined,
  });
  const next = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Delayed' });
  await next;
  const turnId = s.provider.activeTurnId;
  s.provider.complete();
  await sending;
  await s.runtime.history.drain();
  s.native.revision = kind;
  expect(await attemptSend(s)).toBe(kind === 'local');
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(kind === 'mixed');
  await destroyTab(s.first);
});

it('does not claim an outside write when an unrelated agent ends without writing the parent transcript', async () => {
  const s = await setupRevisionedSession();
  s.continueElsewhere();
  s.provider.emitSessionEvent({ type: 'subagent_updated', subagent: {
    id: 'unrelated', description: 'Agent', mode: 'async', lifecycleSource: 'session', status: 'cancelled',
    asyncStatus: 'cancelled', toolCalls: [], isExpanded: false,
  } });
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  expect(s.first.dom.messagesEl.textContent).toContain('Reply from the CLI');
  expect(s.provider.disposeCalls).toBe(1);
  await destroyTab(s.first);
});

it('reloads a retained unobservable session when its native revision first becomes available', async () => {
  let revision: string | null = null;
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => revision });
  await s.runtime.history.drain();
  s.continueElsewhere();
  revision = s.native.revision;
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  expect(s.first.dom.messagesEl.textContent).toContain('Reply from the CLI');
  expect(s.provider.disposeCalls).toBe(1);
  await destroyTab(s.first);
});

it('recovers a missed own settlement without accusing a live task of an external change', async () => {
  let missed = false;
  let completed = false;
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => {
    if (!completed) return 'before';
    if (!missed) { missed = true; return null; }
    return 'local';
  } });
  s.provider.liveNativeTask = true;
  const requested = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Local turn' });
  await requested;
  completed = true;
  s.provider.complete();
  await sending;
  expect(await attemptSend(s)).toBe(true);
  expect(missed).toBe(true);
  expect(s.provider.requests).toHaveLength(2);
  await destroyTab(s.first);
});

it('keeps a missed checkpoint unverified until it can prove the append or safely replace the binding', async () => {
  let revision: string | null = 'before';
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => revision });
  s.provider.liveNativeTask = true;
  const next = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Own turn' });
  await next;
  revision = null;
  s.provider.complete();
  await sending;
  await s.runtime.history.drain();
  revision = 'unknown writer';
  expect(await attemptSend(s)).toBe(false);
  expect(s.provider.disposeCalls).toBe(0);
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  expect(Notice).toHaveBeenLastCalledWith(t('chat.executionNotices.unsentFallback'));
  s.provider.liveNativeTask = false;
  expect(await attemptSend(s)).toBe(true);
  expect(s.provider.disposeCalls).toBe(1);
  expect(s.h.backend.latest.requests).toHaveLength(1);
  await destroyTab(s.first);
});

it.each(['rewind', 'branch'] as const)('checks native history before %s and records successful mutations', async operation => {
  const s = await setupRevisionedSession();
  const mutate = vi.fn(() => { s.native.revision = 'edited'; });
  Object.assign(s.provider, {
    previewRewind: async () => ({ canRewind: true }),
    rewind: async () => { mutate(); return { canRewind: true, sessionStrategy: 'preserve-provider-session' }; },
    getConversationBranches: async () => ({}),
    navigateConversationBranch: async () => { mutate(); return { status: 'committed', messages: [] }; },
    reconcileConversationBranch: async () => ({ status: 'cancelled' }),
  });
  const coordinator = s.runtime.executionCoordinator;
  const change = async () => operation === 'rewind'
    ? (await coordinator.rewind('user', undefined, 'conversation')).canRewind
    : (await coordinator.navigateConversationBranch({
      userMessageId: 'user', configuration: { systemInstructions: { kind: 'main-agent', instructions: 'Instructions' } },
    })).status === 'committed';
  expect(await change()).toBe(true);
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  expect(s.provider.disposeCalls).toBe(0);
  s.continueElsewhere();
  expect(await change()).toBe(false);
  expect(mutate).toHaveBeenCalledTimes(1);
  await destroyTab(s.first);
});

it.each(['task', 'lifecycle'] as const)('recognizes an async %s completion without an automatic turn and still checks the next send', async kind => {
  const s = await setupRevisionedSession();
  const send = (content: string) => s.first.controllers.inputController.sendMessage({ destination: 'main', content });
  const requested = s.h.backend.nextRequest(() => true);
  const first = send('Launch two agents');
  await requested;
  const agents = s.model.subagentManager;
  if (kind === 'task') {
    for (const id of ['one', 'two']) agents.handleTaskToolUse(id, { description: id, run_in_background: true }, null);
  }
  s.provider.liveNativeTask = true;
  s.native.revision = 'launch';
  s.provider.complete();
  await first;
  await s.runtime.history.drain();
  // The provider can prove that this particular parent delta came from the task.
  s.provider.beginNativeHistoryCheck = () => ({
    classify: (previous, current, write) => write ? 'unknown'
      : previous === 'launch' && current === 'first agent stopped' ? 'local' : 'external',
    dispose: () => undefined,
  });
  s.native.revision = 'first agent stopped';
  if (kind === 'task') {
    agents.handleAsyncSubagentCompletion({
      type: 'async_subagent_completion', providerSessionId: 'native', taskId: 'agent-1', toolUseId: 'one', status: 'cancelled',
    });
  } else {
    s.provider.emitSessionEvent({ type: 'subagent_updated', subagent: {
      id: 'one', description: 'one', mode: 'async', lifecycleSource: 'session', status: 'cancelled',
      asyncStatus: 'cancelled', toolCalls: [], isExpanded: false,
    } });
  }
  s.provider.emitSessionEvent({ type: 'background_tasks_changed' });
  const next = s.h.backend.nextRequest(() => true);
  const sending = send('Continue');
  const outcome = await Promise.race([next.then(() => 'started'), sending.then(() => 'unsent')]);
  expect(outcome).toBe('started');
  expect(s.provider.requests).toHaveLength(2);
  s.native.revision = 'local reply';
  s.provider.complete();
  await sending;
  await s.runtime.history.drain();
  s.continueElsewhere();
  await send('After an outside reply');
  expect(s.provider.requests).toHaveLength(2);
  expect(Notice).toHaveBeenLastCalledWith(t('chat.changedOutsideWithBackgroundTask'));
  await destroyTab(s.first);
});

async function setupTaskNotification(evidence: 'pending' | 'local') {
  const s = await setupRevisionedSession();
  s.provider.liveNativeTask = true;
  s.provider.beginNativeHistoryCheck = () => ({
    classify: (previous, current, write) => write ? 'unknown' : previous === 'before' && current === 'notification' ? evidence : 'external',
    dispose: () => undefined,
  });
  s.native.revision = 'notification';
  return s;
}

it.each(['pending', 'local'] as const)('reconciles a %s notification when the provider observes its turn', async evidence => {
  const s = await setupTaskNotification(evidence);
  const check = () => s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  await check();
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  s.provider.emitBackgroundEvent({ type: 'background_turn_started' });
  s.native.revision = 'automatic reply';
  s.provider.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' });
  await s.h.pool.whenSettled('conversation');
  await check();
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  s.continueElsewhere();
  await check();
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(true);
  await destroyTab(s.first);
});

it('rechecks a pending notification against the earlier revision when ownership is lost', async () => {
  const s = await setupTaskNotification('pending');
  const check = () => s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  await check();
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  s.provider.beginNativeHistoryCheck = undefined;
  await check();
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(true);
  await destroyTab(s.first);
});

it.each(['pending', 'local'] as const)('admits a send after a %s notification before the automatic turn opens', async evidence => {
  const s = await setupTaskNotification(evidence);
  const requested = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Continue' });
  await requested;
  expect(s.provider.requests).toHaveLength(1);
  s.native.revision = 'reply';
  s.provider.complete();
  await sending;
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  await destroyTab(s.first);
});

it('opens the provider check before a foreground read and releases it after an automatic turn overtakes the read', async () => {
  const native = { revision: 'before' };
  const gate = holdableRead(native);
  const s = await setupRevisionedSession({ readNativeHistoryRevision: gate.read });
  s.provider.liveNativeTask = true;
  let pending = true;
  let checks = 0;
  s.provider.beginNativeHistoryCheck = () => {
    const sawCompletion = pending;
    checks++;
    return {
      classify: (_, current, write) => write ? 'unknown' : sawCompletion && current === 'notification' ? 'local' : 'external',
      dispose: () => { checks--; },
    };
  };
  native.revision = 'notification';
  const release = gate.holdNext();
  const requested = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'While automatic' });
  await gate.held;
  s.provider.emitBackgroundEvent({ type: 'background_turn_started' });
  pending = false;
  release.resolve();
  const outcome = await Promise.race([requested.then(() => 'started'), sending.then(() => 'unsent')]);
  expect(outcome).toBe('started');
  expect(checks).toBe(0);
  native.revision = 'both replies';
  s.provider.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' });
  s.provider.complete();
  await sending;
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  expect(checks).toBe(0);
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  await destroyTab(s.first);
});

it('holds a foreground write until the preflight read finishes, even without a previous turn', async () => {
  const gate = holdableRead({ revision: 'before' });
  const s = await setupRevisionedSession({ readNativeHistoryRevision: gate.read });
  const finishRead = gate.holdNext();
  const request = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Local prompt' });
  await gate.held;
  await new Promise<void>(resolve => setImmediate(resolve));
  const earlyRequests = s.provider.requests.length;
  finishRead.resolve();
  await request;
  s.provider.complete();
  await sending;
  expect(earlyRequests).toBe(0);
  await destroyTab(s.first);
});

it('can restart a stopped native host on send when it cannot report a revision until started', async () => {
  let running = true;
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => running ? 'before' : null });
  running = false;
  const requested = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Restart' });
  const outcome = await Promise.race([requested.then(() => 'started'), sending.then(() => 'unsent')]);
  expect(outcome).toBe('started');
  expect(s.provider.disposeCalls).toBe(1);
  expect(s.h.backend.latest).not.toBe(s.provider);
  running = true;
  s.h.backend.latest.complete();
  await sending;
  await destroyTab(s.first);
});

it('keeps an unverified draft and retries the original baseline when a live task prevents replacement', async () => {
  let revision: string | null = 'before';
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => revision });
  s.provider.liveNativeTask = true;
  revision = null;
  s.first.controllers.drafts.restore('main', { content: 'Retry me' });
  await s.first.controllers.inputController.sendMessage();
  expect(s.provider.requests).toHaveLength(0);
  expect(Notice).toHaveBeenLastCalledWith(t('chat.executionNotices.unsentFallback'));
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  revision = 'before';
  const requested = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage();
  expect((await requested).input).toEqual([{ type: 'text', text: 'Retry me' }]);
  s.provider.complete();
  await sending;
  await destroyTab(s.first);
});

it('retries an unreadable revision without permanently invalidating a live task', async () => {
  let revision: string | null = 'before';
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => revision });
  s.provider.liveNativeTask = true;
  revision = null;
  await s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  revision = 'before';
  expect(s.runtime.executionCoordinator.blocksSessionMessage).toBe(false);
  const request = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Continue' });
  await request;
  s.provider.complete();
  await sending;
  await destroyTab(s.first);
});

it('leaves a check that a provider-started background turn overtakes to that turn, so a send during its live task still reaches the session', async () => {
  const native = { revision: 'before' };
  const gate = holdableRead(native);
  const s = await setupRevisionedSession({ readNativeHistoryRevision: gate.read });
  s.provider.liveNativeTask = true;
  // The task notification is written before Claudian observes its turn, while a check is reading.
  native.revision = 'task notification written';
  const finishRead = gate.holdNext();
  const checking = s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  await gate.held;
  s.provider.emitBackgroundEvent({ type: 'background_turn_started' });
  expect(s.runtime.isMainWorking).toBe(true);
  finishRead.resolve();
  await checking;
  native.revision = 'background turn written';
  s.provider.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed', nativeAssistantId: 'background-checkpoint' });
  expect(await s.h.pool.whenSettled('conversation')).toBe(true);
  await s.detach();

  const second = await s.h.attach();
  second.controllers.drafts.restore('main', { content: 'Continue after the task notification' });
  const sending = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.provider.requests).toHaveLength(1));
  expect(s.h.backend.sessions).toHaveLength(1);
  s.provider.complete();
  await sending;
  await destroyTab(second);
});

it('replaces the provider session on reopen when a busy session skipped its release during the check', async () => {
  const native = { revision: 'before' };
  const gate = holdableRead(native);
  const s = await setupRevisionedSession({ readNativeHistoryRevision: gate.read });
  s.first.state.messages = [
    { id: 'user', role: 'user', content: 'Parent task', timestamp: testDate().getTime() },
    { id: 'answer', role: 'assistant', content: 'Parent answer', assistantMessageId: 'checkpoint', timestamp: testDate().getTime() },
  ];
  vi.spyOn(ProviderRegistry.getConversationHistoryService('claude'), 'buildForkProviderState').mockResolvedValue({});
  s.continueElsewhere();
  native.revision = 'after external turn';
  const finishRead = gate.holdNext();
  const checking = s.h.pool.revalidate('conversation', s.h.pool.getAttachment('conversation')!);
  await gate.held;
  const requested = s.h.backend.nextRequest(() => true);
  const sideSending = s.first.controllers.sideChatController.handleCommandSubmission('Explore the answer', []);
  await requested;
  expect(s.runtime.isWorking).toBe(true);
  finishRead.resolve();
  await checking;
  s.h.backend.latest.complete();
  await sideSending;
  await s.detach();

  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  second.controllers.drafts.restore('main', { content: 'Continue from the CLI turn' });
  const mainRequested = s.h.backend.nextRequest(() => true);
  const sending = second.controllers.inputController.sendMessage();
  await mainRequested;
  expect(s.provider.requests).toHaveLength(0);
  expect(s.provider.disposeCalls).toBe(1);
  s.h.backend.latest.complete();
  await sending;
  await destroyTab(second);
});


async function startSideReply(ended: (id: string) => void) {
  const s = await setupRevisionedSession({ onTurnEnded: ended });
  s.first.state.messages = [
    { id: 'user', role: 'user', content: 'Parent task', timestamp: testDate().getTime() },
    { id: 'answer', role: 'assistant', content: 'Parent answer', assistantMessageId: 'checkpoint', timestamp: testDate().getTime() },
  ];
  vi.spyOn(ProviderRegistry.getConversationHistoryService('claude'), 'buildForkProviderState').mockResolvedValue({});
  const requested = s.h.backend.nextRequest(() => true);
  const sending = s.first.controllers.sideChatController.handleCommandSubmission('Explore the answer', []);
  await requested;
  expect(s.runtime.isWorking).toBe(true);
  return { s, sending };
}

it('ends a main turn while a side reply is still running', async () => {
  const ended = vi.fn();
  const { s, sending } = await startSideReply(ended);
  const mainRequest = s.h.backend.nextRequest(() => true);
  const main = s.first.controllers.inputController.sendMessage({ destination: 'main', content: 'Continue' });
  await mainRequest;
  s.provider.complete();
  await main;
  const whileSideActive = ended.mock.calls.slice();
  s.h.backend.latest.complete();
  await sending;
  await destroyTab(s.first);
  expect(whileSideActive).toEqual([['conversation']]);
  expect(ended.mock.calls).toEqual(whileSideActive);
});

it('does not absorb external main history changes when only a side chat settles', async () => {
  const ended = vi.fn();
  const { s, sending } = await startSideReply(ended);
  s.continueElsewhere();
  s.h.backend.latest.complete();
  await sending;
  expect(ended).not.toHaveBeenCalled();
  await s.detach();

  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  expect(s.provider.disposeCalls).toBe(1);
  await destroyTab(second);
});

it.each(['user API', 'session tool'] as const)('revalidates a retained headless recipient before delivery from %s', async entry => {
  const s = await setupRevisionedSession();
  await s.detach();
  s.continueElsewhere();
  const recipient = s.h.plugin.getConversationList()[0];
  vi.spyOn(s.h.plugin, 'getConversationList').mockReturnValue([
    recipient, { ...recipient, id: 'sender', title: 'Sender' },
  ]);
  const requested = s.h.backend.nextRequest(() => true);
  if (entry === 'user API') await s.h.messaging.sendAsUser('conversation', { text: 'Continue after CLI' });
  else await s.h.messaging.bindSessionTools('sender').port.send({ sessionId: 'conversation', text: 'Continue after CLI' }, new AbortController().signal);
  await requested;
  const provider = s.h.backend.latest;
  const messages = s.runtime.model.state.messages;
  provider.complete();
  await s.runtime.turns.drain();
  expect(s.provider.disposeCalls).toBe(1);
  expect(provider).not.toBe(s.provider);
  expect(messages.some(message => message.content === 'Reply from the CLI')).toBe(true);
  expect(provider.requests).toHaveLength(1);
});


it('keeps an external change unabsorbed when a send fails before reaching the provider', async () => {
  const s = await setupRevisionedSession();
  s.continueElsewhere();
  s.first.controllers.drafts.restore('main', { content: 'Compare with @[Missing](claudian-session:conv-1-missing)' });
  await s.first.controllers.inputController.sendMessage();
  expect(s.provider.requests).toHaveLength(0);
  await s.detach();

  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  await destroyTab(second);
});

it('keeps an external change unabsorbed when the last check before handoff cannot read the revision', async () => {
  const native = { revision: 'before', unreadable: false };
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => native.unreadable ? null : native.revision });
  s.provider.liveNativeTask = true;
  s.continueElsewhere();
  native.revision = s.native.revision;
  native.unreadable = true;
  expect(await attemptSend(s)).toBe(false);
  expect(s.reads).toContain(null);
  expect(s.provider.requests).toHaveLength(0);
  native.unreadable = false;
  await s.detach();

  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  await destroyTab(second);
});

it('keeps the known baseline when the read after its own turn cannot answer', async () => {
  const native = { revision: 'before', unreadable: false };
  const s = await setupRevisionedSession({ readNativeHistoryRevision: async () => native.unreadable ? null : native.revision });
  s.first.controllers.drafts.restore('main', { content: 'Local turn' });
  const sending = s.first.controllers.inputController.sendMessage();
  await waitFor(() => expect(s.provider.requests).toHaveLength(1));
  native.unreadable = true;
  s.provider.complete();
  await sending;
  await waitFor(() => expect(s.reads.at(-1)).toBeNull());
  native.unreadable = false;
  s.continueElsewhere();
  native.revision = 'after external turn';
  await s.detach();

  const second = await s.h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Reply from the CLI');
  await destroyTab(second);
});


it('keeps session messages in order when a later one arrives while the first waits for the reload', async () => {
  const s = await setupRevisionedSession();
  s.continueElsewhere();
  const readConversation = vi.mocked(s.h.plugin.getConversationById).getMockImplementation()!;
  const loadStarted = deferred<void>();
  const finishLoad = deferred<void>();
  vi.mocked(s.h.plugin.getConversationById).mockImplementationOnce(async id => {
    loadStarted.resolve();
    await finishLoad.promise;
    return readConversation(id);
  });
  const first = s.h.messaging.sendAsUser('conversation', { text: 'FIRST message' });
  await loadStarted.promise;
  const second = s.h.messaging.sendAsUser('conversation', { text: 'SECOND message' });

  const requested = s.h.backend.nextRequest(() => true);
  finishLoad.resolve();
  const request = await requested;
  expect(JSON.stringify(request.input)).toContain('FIRST message');
  await Promise.all([first, second]);
  s.h.backend.latest.complete();
  await waitFor(() => expect(s.h.backend.latest.requests).toHaveLength(2));
  expect(JSON.stringify(s.h.backend.latest.requests[1].input)).toContain('SECOND message');
  s.h.backend.latest.complete();
  await s.runtime.turns.drain();
  await destroyTab(s.first);
});

it('delivers session messages whose recipient reload failed once the history loads on retry', async () => {
  const s = await setupRevisionedSession();
  s.continueElsewhere();
  vi.mocked(s.h.plugin.getConversationById).mockRejectedValueOnce(new Error('History unavailable'));
  const requested = s.h.backend.nextRequest(() => true);
  await s.h.messaging.sendAsUser('conversation', { text: 'FIRST message' });
  await s.h.messaging.sendAsUser('conversation', { text: 'SECOND message' });

  const request = await requested;
  expect(JSON.stringify(request.input)).toContain('FIRST message');
  // Delivery waited for the reload: the stale native session never ran, and the tab shows the reloaded history.
  expect(s.h.backend.latest).not.toBe(s.provider);
  expect(s.provider.requests).toHaveLength(0);
  expect(s.first.dom.messagesEl.textContent).toContain('Reply from the CLI');
  s.h.backend.latest.complete();
  await waitFor(() => expect(s.h.backend.latest.requests).toHaveLength(2));
  expect(JSON.stringify(s.h.backend.latest.requests[1].input)).toContain('SECOND message');
  s.h.backend.latest.complete();
  await s.runtime.turns.drain();
  await destroyTab(s.first);
});

it('revalidates a recipient open in a tab before delivery and reloads it there', async () => {
  const s = await setupRevisionedSession();
  s.continueElsewhere();
  const requested = s.h.backend.nextRequest(() => true);
  await s.h.messaging.sendAsUser('conversation', { text: 'Continue after CLI' });
  await requested;
  const provider = s.h.backend.latest;
  expect(provider).not.toBe(s.provider);
  expect(s.provider.disposeCalls).toBe(1);
  expect(s.provider.requests).toHaveLength(0);
  expect(s.first.dom.messagesEl.textContent).toContain('Reply from the CLI');
  provider.complete();
  await s.runtime.turns.drain();
  await destroyTab(s.first);
});

it.each(['unviewed', 'attached'] as const)('does not retry failed history cleanup on an unrelated %s session change', async kind => {
  const failure = new Error('History storage unavailable');
  const onError = vi.fn();
  const h = await setup({ retainedDetachedSessions: 1, onError, releaseHistory: async () => { throw failure; } });
  const identity = { conversationId: 'other', providerId: 'claude', draftModel: null } as const;
  let other;
  if (kind === 'attached') {
    const first = h.pool.acquire(identity, { reveal() {} });
    h.pool.release(first.attachment);
    await new Promise<void>(resolve => setImmediate(resolve));
    other = h.pool.acquire(identity, { reveal() {} }).attachment.runtime;
  } else {
    other = h.pool.ensure(identity);
  }
  const runtime = h.pool.ensure({ conversationId: 'conversation', providerId: 'claude', draftModel: null });
  const model = await runtime.ensureModel();
  runtime.notifyChanged();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(failure);

  other.attention.setActionRequired(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(onError).toHaveBeenCalledTimes(1);
  expect(runtime.peekModel === model).toBe(true);
});

it.each(['detach', 'reattach'] as const)('keeps history cleanup ownership across another presentation: %s', async action => {
  const entered = deferred<void>();
  const finish = deferred<void>();
  let attempts = 0;
  const h = await setup({ retainedDetachedSessions: 1, releaseHistory: async (_id, canRelease) => {
    const released = canRelease();
    if (++attempts === 1) { entered.resolve(); await finish.promise; }
    return released;
  } });
  const runtime = h.pool.ensure({ conversationId: 'conversation', providerId: 'claude', draftModel: null });
  const model = await runtime.ensureModel();
  let shutdown: Promise<void> | undefined;
  let drained = false;
  try {
    runtime.notifyChanged();
    await entered.promise;
    const other = h.pool.acquire({ conversationId: action === 'reattach' ? 'conversation' : 'other', providerId: 'claude', draftModel: null }, { reveal() {} });
    // A reserved attachment owns its model even if history released before it was acquired.
    if (action === 'reattach') finish.resolve();
    else h.pool.release(other.attachment);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runtime.peekModel === model).toBe(true);
    if (action === 'reattach') h.pool.release(other.attachment);
    shutdown = h.pool.dispose().then(() => { drained = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(drained).toBe(action === 'reattach');
  } finally {
    finish.resolve();
    await shutdown;
  }
  expect(runtime.isDisposed).toBe(true);
});

it('reports a retirement failure to its caller once when retirement interrupts history cleanup', async () => {
  const entered = deferred<void>();
  const finish = deferred<void>();
  const onError = vi.fn();
  const h = await setup({ onError, releaseHistory: async (_id, canRelease) => {
    entered.resolve();
    await finish.promise;
    return canRelease();
  } });
  const first = await h.attach();
  await destroyTab(first);
  await entered.promise;
  // A provider session bound while the history release is in flight.
  await first.session.runtime.model.ensureExecutionInitialized();
  const native = h.backend.latest;
  const failure = new Error('Native disposal failed');
  const dispose = native.dispose.bind(native);
  vi.spyOn(native, 'dispose').mockImplementation(async () => { await dispose(); throw failure; });
  const retirement = h.pool.retire('conversation').then(() => null, (error: unknown) => error);
  finish.resolve();
  expect(await retirement).toBeInstanceOf(AggregateError);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(onError).not.toHaveBeenCalled();
  expect(native.disposeCalls).toBe(1);
  expect(first.session.runtime.isDisposed).toBe(true);
  await expect(h.pool.dispose()).resolves.toBeUndefined();
});

it.each([
  { fails: false, finishBeforeShutdown: false },
  { fails: true, finishBeforeShutdown: false },
  { fails: true, finishBeforeShutdown: true },
])('joins retired provider cleanup and drains other sessions ($fails, cleanup already finished: $finishBeforeShutdown)', async ({ fails, finishBeforeShutdown }) => {
  const onError = vi.fn<(error: unknown) => void>();
  const h = await setup({ onError });
  const first = await h.attach();
  await first.session.runtime.model.ensureExecutionInitialized();
  const native = h.backend.latest;
  const enteredCleanup = deferred<void>();
  const releaseCleanup = deferred<void>();
  const failure = new Error('Native cleanup failed');
  const dispose = native.dispose.bind(native);
  vi.spyOn(native, 'dispose').mockImplementation(async () => {
    enteredCleanup.resolve();
    await releaseCleanup.promise;
    await dispose();
    if (fails) throw failure;
  });
  await h.pool.retire('conversation');
  await destroyTab(first);
  await enteredCleanup.promise;
  expect(h.pool.get('conversation')).toBeNull();
  expect(h.pool.getAll()).not.toContain(first.session.runtime);
  const other = h.pool.ensure({ conversationId: 'other', providerId: 'claude', draftModel: null });
  const otherCancelled = deferred<void>();
  const finishOther = deferred<void>();
  const work = other.turns.run(async signal => {
    signal.addEventListener('abort', () => otherCancelled.resolve(), { once: true });
    await finishOther.promise;
  });
  if (finishBeforeShutdown) {
    releaseCleanup.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(onError).toHaveBeenCalledTimes(Number(finishBeforeShutdown));
  let shutdownFinished = false;
  const shutdown = h.pool.dispose();
  const result = shutdown.then(
    () => { shutdownFinished = true; return { error: null }; },
    (error: unknown) => { shutdownFinished = true; return { error }; },
  );
  try {
    await otherCancelled.promise;
    finishOther.resolve();
    await work;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(shutdownFinished).toBe(finishBeforeShutdown);
  } finally {
    finishOther.resolve();
    releaseCleanup.resolve();
    await work;
  }
  const { error } = await result;
  expect(native.disposeCalls).toBe(1);
  expect(other.isDisposed).toBe(true);
  expect(h.pool.getAll()).toEqual([]);
  const causes = (value: unknown): unknown[] => value instanceof AggregateError
    ? value.errors.flatMap(causes) : value === null ? [] : [value];
  expect(error instanceof AggregateError).toBe(fails && !finishBeforeShutdown);
  expect(causes(error)).toEqual(fails && !finishBeforeShutdown ? [failure] : []);
  expect(onError).toHaveBeenCalledTimes(Number(fails));
  expect(onError.mock.calls.flatMap(([value]) => causes(value))).toEqual(fails ? [failure] : []);
});

it('opens a reattached conversation at its latest message after rendering it in a hidden presentation', async () => {
  // Browser geometry: a transcript inside a hidden tab has no box and ignores scroll writes.
  const scrollTops = new WeakMap<Element, number>();
  const isLaidOut = (el: Element) => !el.closest('.claudian-hidden');
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return isLaidOut(this) ? 400 : 0;
  });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return isLaidOut(this) ? 2000 : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return scrollTops.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
    if (isLaidOut(this)) scrollTops.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)));
  });
  const h = (await setup());
  h.setNativeHistory([{ id: 'native-history', role: 'assistant', content: 'Latest answer', timestamp: testDate().getTime() }]);
  const first = await h.attach();
  await destroyTab(first);

  // Rebinding renders the pooled transcript before activation reveals its tab.
  const second = await h.attach();
  expect(second.session.runtime).toBe(first.session.runtime);
  expect(second.dom.messagesEl.textContent).toContain('Latest answer');
  const visibleSize = { inlineSize: 800, blockSize: 400 };
  triggerResize(second.dom.messagesEl, {
    contentRect: new DOMRectReadOnly(0, 0, visibleSize.inlineSize, visibleSize.blockSize),
    contentBoxSize: [visibleSize], borderBoxSize: [visibleSize], devicePixelContentBoxSize: [visibleSize],
  });

  const { scrollTop, scrollHeight, clientHeight } = second.dom.messagesEl;
  expect(scrollTop).toBe(scrollHeight - clientHeight);
  await destroyTab(second);
});

it('lists every prompt of a long transcript in the directory, including prompts not rendered yet', async () => {
  const h = (await setup());
  const start = testDate().getTime();
  h.setNativeHistory(Array.from({ length: 30 }, (_, index) => [
    { id: `u${index}`, role: 'user' as const, content: `Prompt ${index}`, timestamp: start + index },
    { id: `a${index}`, role: 'assistant' as const, content: `Answer ${index}`, timestamp: start + index, durationSeconds: 1 },
  ]).flat());
  const tab = await h.attach();
  const view = within(tab.dom.messagesWrapperEl);
  expect(view.getByRole('button', { name: 'Show earlier messages' })).toBeTruthy();

  fireEvent.click(view.getByRole('button', { name: 'Conversation directory' }));
  const entries = view.getAllByRole('button').filter(button => button.classList.contains('claudian-nav-toc-item'));
  expect(entries.map(entry => entry.textContent)).toEqual(Array.from({ length: 30 }, (_, index) => `${index + 1}. Prompt ${index}`));
  expect(view.getByRole('button', { name: 'Show earlier messages' })).toBeTruthy();
  expect(within(tab.dom.messagesEl).queryByText('Prompt 0')).toBeNull();
  tab.dom.messagesEl.scrollTo = vi.fn();
  fireEvent.click(entries[0]);
  expect(within(tab.dom.messagesEl).getByText('Prompt 0')).toBeTruthy();
  expect(view.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  await destroyTab(tab);
});

it.each(['idle deadline', 'provider transition'] as const)('shows what a detached session reports once, even when native history already records it, and releases the history after the provider session ends (%s)', async end => {
  const h = (await setup());
  const earlier: Conversation['messages'][number] = { id: 'earlier', role: 'assistant', content: 'Earlier reply', timestamp: testDate().getTime() };
  h.setNativeHistory([earlier]);
  const first = await h.attach();
  const { runtime } = first.session;
  await runtime.model.ensureExecutionInitialized();
  const native = h.backend.latest;
  await destroyTab(first);
  await new Promise<void>(resolve => setImmediate(resolve));

  // Providers can append a turn to their own transcript before reporting it.
  h.setNativeHistory([earlier, {
    id: 'native-wake', role: 'assistant', isAutomaticResponse: true, content: 'Build passed', timestamp: testDate().getTime(),
    contentBlocks: [{ type: 'task_notification', content: 'Command finished' }, { type: 'text', content: 'Build passed' }],
  }]);
  native.emitSessionEvent({ type: 'task_notification', content: 'Command finished' });
  native.emitBackgroundEvent({ type: 'background_turn_started' });
  native.emitBackgroundEvent({ type: 'text_delta', text: 'Build passed' });

  // Opened while the turn still runs; once it ends, a reload from native history would hide a duplicate.
  const second = await h.attach();
  native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' });
  await waitFor(() => expect(runtime.isWorking).toBe(false));
  const occurrences = (text: string) => second.dom.messagesEl.textContent.split(text).length - 1;
  expect(occurrences('Earlier reply')).toBe(1);
  expect(occurrences('Command finished')).toBe(1);
  expect(occurrences('Build passed')).toBe(1);

  await destroyTab(second);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runtime.peekModel).not.toBeNull();
  if (end === 'idle deadline') await releaseProvider(runtime);
  else await h.plugin.providerHost.executionLifecycleRegistry.runTransition(['claude'], async () => undefined);
  await waitFor(() => expect(runtime.peekModel).toBeNull());
});

it('shows one notice when several background events wait on the same failed history load', async () => {
  const h = (await setup());
  const tab = await h.attach({ hydrate: false });
  const { model } = tab.session.runtime;
  await model.ensureExecutionInitialized();
  const native = h.backend.latest;
  const load = deferred<Conversation | null>();
  const loadConversation = vi.spyOn(h.plugin, 'loadConversationForSession').mockReturnValueOnce(load.promise);
  const notices = () => vi.mocked(Notice).mock.calls.filter(([message]) => message === 'History is unreadable');
  for (const content of ['First', 'Second', 'Third']) native.emitSessionEvent({ type: 'task_notification', content });
  load.reject(new Error('History is unreadable'));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(model.hydrationState).toBe('failed');
  expect(loadConversation).toHaveBeenCalledTimes(1);
  expect(notices()).toHaveLength(1);

  // A later load that fails the same way is a new failure.
  loadConversation.mockRejectedValueOnce(new Error('History is unreadable'));
  native.emitSessionEvent({ type: 'task_notification', content: 'Fourth' });
  await waitFor(() => expect(notices()).toHaveLength(2));
});

it('keeps a detached parent while its side chat is still resolving the source', async () => {
  const h = (await setup());
  const first = await h.attach();
  first.state.messages = [
    { id: 'user', role: 'user', content: 'Parent task', timestamp: testDate().getTime() },
    { id: 'answer', role: 'assistant', content: 'Parent answer', assistantMessageId: 'checkpoint', timestamp: testDate().getTime() },
  ];
  const history = ProviderRegistry.getConversationHistoryService('claude');
  const resolving = deferred<void>();
  const coordinator = first.executionCoordinator;
  const resolve = coordinator.resolveForkSource.bind(coordinator);
  const resolveSource = vi.spyOn(coordinator, 'resolveForkSource').mockImplementation(async (...args) => {
    const source = await resolve(...args);
    await resolving.promise;
    return source;
  });
  vi.spyOn(history, 'buildForkProviderState').mockResolvedValue({});
  const starting = first.controllers.sideChatController.handleCommandSubmission('Explain the answer', []);
  await waitFor(() => expect(resolveSource).toHaveBeenCalled());
  await destroyTab(first);
  try {
    expect(h.pool.isRunning('conversation')).toBe(true);
    expect(first.session.runtime.peekModel).not.toBeNull();
  } finally { resolving.resolve(); }
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  h.backend.latest.emitText('Child output after detach');
  h.backend.latest.complete();
  await expect(starting).resolves.toBe(true);
  await waitFor(() => expect(first.session.runtime.peekModel).toBeNull());
  const second = await h.attach();
  await waitFor(() => expect(second.dom.contentEl.textContent).toContain('Child output after detach'));
  expect(second.controllers.sideChatController.runtime).toBe(first.controllers.sideChatController.runtime);
  const resumed = second.controllers.sideChatController.runtime!.submit({ content: 'Continue the child' });
  await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
  h.backend.latest.emitText('Child resumed after parent eviction');
  h.backend.latest.complete();
  await resumed;
  await waitFor(() => expect(second.dom.contentEl.textContent).toContain('Child resumed after parent eviction'));
  await destroyTab(second);
});

it('lists Linked content choices from the attached view\'s cached vault index', async () => {
  const h = (await setup());
  const vault = h.plugin.app.vault as unknown as Record<string, unknown>;
  const note = Object.assign(new TFile(), { path: 'Notes/Plan.md', name: 'Plan.md', basename: 'Plan', extension: 'md' });
  const folder = Object.assign(new TFolder(), { path: 'Notes', name: 'Notes' });
  const getFiles = vi.fn(() => [note]);
  const getAllLoadedFiles = vi.fn(() => [folder, note]);
  Object.assign(vault, { getFiles, getAllLoadedFiles });
  const tab = await h.attach({ blank: true });
  const selector = within(tab.dom.messagesEl).getByRole('button', { name: 'None' });
  for (const query of ['plan', 'notes']) {
    fireEvent.click(selector);
    const search = within(tab.dom.messagesEl).getByRole('combobox', { name: 'Linked content:' });
    expect(search.getAttribute('aria-expanded')).toBe('false');
    fireEvent.input(search, { target: { value: query } });
    expect(search.getAttribute('aria-expanded')).toBe('true');
    expect(within(tab.dom.messagesEl).getByRole('option', { name: query === 'plan' ? /^Plan\./ : /^Notes\./ })).toBeTruthy();
    fireEvent.click(selector);
  }
  // Repeated picker openings reuse the view's index until a vault change invalidates it.
  expect(getFiles).toHaveBeenCalledTimes(1);
  expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);
  await destroyTab(tab);
});

it('retains failed queued reference preparation as session recovery after its tab closes', async () => {
  const h = (await setup());
  const first = await h.attach();
  first.controllers.drafts.restore('main', { content: 'First request' });
  const sending = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const reference = deferred<void>();
  vi.mocked(h.plugin.ensureConversationMetadataLoaded).mockImplementationOnce(() => reference.promise);
  const original = '@[Reference](claudian-session:conv-1-source)';
  first.controllers.drafts.restore('main', { content: original });
  const preparing = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.plugin.ensureConversationMetadataLoaded).toHaveBeenCalledWith(['conv-1-source']));
  await destroyTab(first);
  h.backend.latest.complete();
  await sending;
  expect(first.session.runtime.peekModel).not.toBeNull();
  try { expect(h.pool.isRunning('conversation')).toBe(true); }
  finally { reference.resolve(); }
  await preparing;
  expect(first.session.runtime.drafts.capture('main').content).toBe(original);
  expect(h.pool.isRunning('conversation')).toBe(false);
  expect(h.backend.latest.requests).toHaveLength(1);
  const second = await h.attach();
  expect(second.controllers.drafts.capture('main').content).toBe(original);
  expect(h.backend.latest.cancelCalls).toBe(0);
  await destroyTab(second);
});

it('preserves raw drafts when multiple reference preparations recover after detachment', async () => {
  const h = (await setup());
  const first = await h.attach();
  first.controllers.drafts.restore('main', { content: 'First request' });
  const sending = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const reference = deferred<void>();
  vi.mocked(h.plugin.ensureConversationMetadataLoaded).mockImplementationOnce(() => reference.promise);
  const firstDraft = '    keepIndented()\n\n@[First](claudian-session:conv-1-source)  \n';
  first.controllers.drafts.restore('main', { content: firstDraft });
  const preparingFirst = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.plugin.ensureConversationMetadataLoaded).toHaveBeenCalledWith(['conv-1-source']));
  const secondDraft = '@[Second](claudian-session:conv-2-source)';
  first.controllers.drafts.restore('main', { content: secondDraft });
  const preparingSecond = first.controllers.inputController.sendMessage();
  await destroyTab(first);
  h.backend.latest.complete();
  await sending;
  reference.resolve();
  await Promise.all([preparingFirst, preparingSecond]);

  const second = await h.attach();
  expect(second.controllers.drafts.capture('main').content).toBe(`${secondDraft}\n\n${firstDraft}`);
  expect(h.backend.latest.requests).toHaveLength(1);
  await destroyTab(second);
});

it('fences a detached side queue synchronously before the plugin shutdown drain', async () => {
  const h = (await setup());
  const first = await h.attach();
  first.state.messages = [
    { id: 'user', role: 'user', content: 'Parent task', timestamp: testDate().getTime() },
    { id: 'answer', role: 'assistant', content: 'Parent answer', assistantMessageId: 'checkpoint', timestamp: testDate().getTime() },
  ];
  vi.spyOn(ProviderRegistry.getConversationHistoryService('claude'), 'buildForkProviderState').mockResolvedValue({});
  const sending = first.controllers.sideChatController.handleCommandSubmission('First child request', []);
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const child = first.controllers.sideChatController.runtime!;
  expect(child.enqueue({ content: 'Queued child request' })).toBe(true);
  await destroyTab(first);
  h.pool.beginShutdown();
  const native = h.backend.latest;
  native.complete();
  try {
    await waitFor(() => expect(child.isWorking && native.requests.length === 1).toBe(false));
    expect(native.requests).toHaveLength(1);
    expect(child.enqueue({ content: 'Too late' })).toBe(false);
  } finally {
    native.complete();
    await sending;
    await h.pool.dispose();
  }
});

it('does not save a deleted conversation still attached when the plugin shuts down', async () => {
  const h = (await setup());
  const tab = await h.attach();
  tab.state.messages = [{ id: 'unsaved', role: 'user', content: 'Unsaved message', timestamp: testDate().getTime() }];
  const finish = deferred<void>();
  const running = tab.session.runtime.turns.run(() => finish.promise);
  await h.pool.retire('conversation');
  finish.resolve();
  await running;
  expect(h.pool.get('conversation') === tab.session.runtime).toBe(true);
  expect(tab.session.runtime.isDisposed).toBe(false);
  expect(tab.session.runtime.peekModel).not.toBeNull();

  await h.pool.dispose();

  expect(h.saves).toEqual([]);
  expect(h.pool.get('conversation')).toBeNull();
  await destroyTab(tab);
});

it('does not republish a draft that finishes conversation creation during shutdown', async () => {
  const h = await setup();
  const creating = deferred<Conversation>();
  const creationStarted = deferred<void>();
  vi.spyOn(h.plugin, 'createConversation').mockImplementation(() => {
    creationStarted.resolve();
    return creating.promise;
  });
  const tab = await h.attach({ blank: true });
  tab.controllers.drafts.restore('main', { content: 'Create before shutdown' });
  const sending = tab.controllers.inputController.sendMessage();
  await creationStarted.promise;
  const shutdown = h.pool.dispose();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(h.pool.getAll()).toEqual([]);
  } finally {
    creating.resolve({ id: 'created-during-shutdown', providerId: 'claude', sessionId: null, title: 'Created', messages: [], createdAt: testDate().getTime(), lastActivityAt: testDate().getTime() });
    await Promise.all([sending, shutdown]);
  }
  expect(tab.session.runtime.conversationId).toBe('created-during-shutdown');
  expect(tab.session.runtime.isDisposed).toBe(true);
  expect(h.pool.get('created-during-shutdown')).toBeNull();
  expect(h.pool.getAll()).toEqual([]);
  await destroyTab(tab);
});

it('joins a first-turn title request admitted while the plugin shutdown drain begins', async () => {
  const h = (await setup());
  Object.assign(h.plugin.settings, { enableAutoTitleGeneration: true, titleGenerationModel: 'claude-sonnet-4-5' });
  const fallbackTitleWritten = deferred<void>();
  const rename = vi.spyOn(h.plugin, 'renameConversation').mockImplementation(() => fallbackTitleWritten.promise);
  const tab = await h.attach();
  tab.controllers.drafts.restore('main', { content: 'First turn' });
  const sending = tab.controllers.inputController.sendMessage();
  await waitFor(() => expect(rename).toHaveBeenCalled());
  const disposing = h.pool.dispose();
  fallbackTitleWritten.resolve();
  try {
    await disposing;
    const titleSession = h.backend.sessions.find(session => session.config.lifecycle === 'ephemeral');
    expect(titleSession).toBeDefined();
    expect(titleSession?.getSnapshot().status).not.toBe('executing');
  } finally {
    await sending;
    await h.plugin.providerHost.executionLifecycleRegistry.dispose();
  }
});

it('keeps a detached queued continuation running between provider requests', async () => {
  const h = (await setup());
  const first = await h.attach();
  first.controllers.drafts.restore('main', { content: 'First request' });
  const sending = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  first.controllers.drafts.restore('main', { content: 'Follow-up' });
  await first.controllers.inputController.sendMessage();
  await destroyTab(first);
  h.backend.latest.complete();
  await sending;
  expect(h.backend.latest.requests).toHaveLength(1);
  expect(h.pool.isRunning('conversation')).toBe(true);
  await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
  h.backend.latest.complete();
  await first.session.runtime.turns.drain();
  await waitFor(() => expect(h.pool.isRunning('conversation')).toBe(false));
});

it('follows native read visibility into a pop-out and skips a branch preview', async () => {
  vi.stubGlobal('IntersectionObserver', ControlledIntersectionObserver);
  onTestFinished(() => { resetIntersectionObservers(); vi.unstubAllGlobals(); });
  const h = await setup();
  const markReplyRead = vi.fn(async () => undefined);
  h.workspace.markReplyRead = markReplyRead;
  const messages = branchHistory();
  messages.at(-1)!.completedAt = messages.at(-1)!.timestamp;
  h.setNativeHistory(messages);
  const tab = await h.attach();
  const { messagesEl } = tab.dom;
  vi.spyOn(messagesEl, 'getClientRects').mockReturnValue(Object.assign([new DOMRect(0, 0, 100, 100)], { item: () => null }));
  const popout = createPopoutDocument();
  const win = popout.defaultView!;
  Object.assign(win, { IntersectionObserver: ControlledIntersectionObserver });
  const frames = holdAnimationFrames(win);
  popout.body.append(messagesEl);
  startNodeInsertAnimations(messagesEl);
  document.dispatchEvent(new Event('visibilitychange'));
  triggerIntersection(messagesEl, false);
  frames.release();
  expect(markReplyRead).not.toHaveBeenCalled();

  triggerIntersection(messagesEl, true);
  frames.release();
  expect(markReplyRead).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'native-a2');
  markReplyRead.mockClear();
  await tab.controllers.conversationController.navigateBranch('u2');
  expect(messagesEl.textContent).not.toContain('Second answer');
  popout.dispatchEvent(new win.Event('visibilitychange'));
  frames.release();
  expect(markReplyRead).not.toHaveBeenCalled();

  tab.controllers.conversationController.cancelBranchDraft();
  popout.dispatchEvent(new win.Event('visibilitychange'));
  triggerIntersection(messagesEl, true);
  frames.release();
  expect(markReplyRead).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'native-a2');
  await destroyTab(tab);
});

it('reports a live completion only when visible and leaves local attention independent of native failures', async () => {
  const h = await setup();
  const markReplyRead = vi.fn(async () => { throw new Error('Unavailable'); });
  h.workspace.markReplyRead = markReplyRead;
  const tab = await h.attach();
  const send = async (id: string, count: number) => {
    tab.controllers.drafts.restore('main', { content: id });
    const sending = tab.controllers.inputController.sendMessage();
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(count));
    h.backend.latest.emitText('Done');
    h.backend.latest.complete(id);
    await sending;
  };
  vi.spyOn(tab.dom.messagesEl, 'getClientRects').mockReturnValue(Object.assign([new DOMRect(0, 0, 100, 100)], { item: () => null }));
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await send('first', 1);
  await nextAnimationFrame();
  expect(markReplyRead).not.toHaveBeenCalled();
  expect(tab.state.attention?.kind).toBe('review');
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await nextAnimationFrame();
  expect(markReplyRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'native' }), 'first');
  expect(tab.state.attention).toBeNull();
  await send('second', 2);
  await nextAnimationFrame();
  expect(markReplyRead).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'native' }), 'second');
  expect(tab.state.attention).toBeNull();
  await destroyTab(tab);
});

it.each([false, true])('keeps completed detached work unread until its transcript is visibly attached (reference: %s)', async hasReference => {
  const h = (await setup());
  const first = await h.attach();
  if (hasReference) h.mentionable.set('conv-1-source', { ...h.plugin.getConversationMetadata('conversation')!, id: 'conv-1-source' });
  first.controllers.drafts.restore('main', { content: hasReference ? 'Read @[Reference](claudian-session:conv-1-source)' : 'Read later' });
  const sending = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const runtime = first.session.runtime;
  await destroyTab(first);
  h.backend.latest.emitText('Completed while detached');
  h.backend.latest.complete();
  await sending;
  await releaseProvider(runtime);
  await waitFor(() => expect(runtime.peekModel).toBeNull());
  expect(runtime.statusAttention).toMatchObject({ kind: 'review', outcome: 'completed' });
  const second = await h.attach();
  runtime.model.acknowledgeReviewIfVisible();
  expect(runtime.statusAttention?.kind).toBe('review');
  vi.spyOn(second.dom.messagesEl, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  runtime.model.acknowledgeReviewIfVisible();
  expect(runtime.statusAttention?.kind).toBe('review');
  visibility.mockReturnValue('visible');
  runtime.model.acknowledgeReviewIfVisible();
  expect(runtime.statusAttention).toBeNull();
  await destroyTab(second);
});

const hasBlock = (patch: ConversationMutablePatch | undefined, content: string) => !!patch?.messages?.some(message => message.contentBlocks?.some(block => 'content' in block && block.content === content));

it('persists a detached transcript whose background save failed before releasing it', async () => {
  const h = (await setup());
  const first = await h.attach();
  await first.session.runtime.model.ensureExecutionInitialized();
  const runtime = first.session.runtime;
  const update = vi.spyOn(h.plugin, 'updateConversation').mockRejectedValueOnce(new Error('Disk full'));
  h.backend.latest.emitSessionEvent({ type: 'task_notification', content: 'Unsaved result' });
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(h.saves).toEqual([]);
  await destroyTab(first);
  await releaseProvider(runtime);
  await waitFor(() => expect(runtime.peekModel).toBeNull());
  expect(hasBlock(h.saves.at(-1), 'Unsaved result')).toBe(true);
});

it('publishes session status only when its work or attention changes', async () => {
  const h = (await setup());
  const tab = await h.attach();
  expect(tab.session.runtime.statusAttention).toBeNull();
  h.statusChanges.mockClear();
  const requested = h.backend.nextRequest(() => true);
  tab.controllers.drafts.restore('main', { content: 'Stream a reply' });
  const sending = tab.controllers.inputController.sendMessage();
  await requested;
  expect(h.pool.isRunning('conversation')).toBe(true);
  expect(tab.session.runtime.statusAttention).toBeNull();
  expect(h.statusChanges).toHaveBeenCalled();
  const native = h.backend.latest;
  native.emitText('First chunk.');
  await waitFor(() => expect(tab.state.currentTextContent).toBe('First chunk.'));
  h.statusChanges.mockClear();
  native.emitText(' Second chunk.');
  native.emitOutput({ type: 'usage', usage: { inputTokens: 10, contextWindow: 1000, contextTokens: 10, percentage: 1 } } as never);
  await waitFor(() => expect(tab.state.currentTextContent).toBe('First chunk. Second chunk.'));
  expect(h.statusChanges).not.toHaveBeenCalled();
  native.complete();
  await sending;
  expect(h.pool.isRunning('conversation')).toBe(false);
  expect(h.statusChanges).toHaveBeenCalled();
  await destroyTab(tab);
});

it('keeps a newer composer draft when first conversation creation fails', async () => {
  const h = (await setup());
  const creating = deferred<Conversation>();
  Object.assign(h.plugin, { createConversation: vi.fn(() => creating.promise) });
  const tab = await h.attach({ blank: true });
  tab.controllers.drafts.restore('main', { content: 'First request' });
  const sending = tab.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.plugin.createConversation).toHaveBeenCalled());
  const newerDraft = '    followUp()\n';
  const newerImage = { id: 'new-image', name: 'next.png', mediaType: 'image/png' as const,
    data: 'bmV4dA==', size: 4, source: 'paste' as const };
  tab.controllers.drafts.restore('main', { content: newerDraft, images: [newerImage] });
  creating.reject(new Error('Disk full'));
  await Promise.allSettled([sending]);

  expect(tab.controllers.drafts.capture('main')).toEqual({
    content: `First request\n\n${newerDraft}`, images: [newerImage],
  });
  expect(tab.state.messages).toEqual([]);
  expect(tab.state.currentConversationId).toBeNull();
  expect(h.backend.sessions.flatMap(session => session.requests)).toEqual([]);
  await destroyTab(tab);
});

it('releases a closed blank tab whose conversation creation failed with no presentation to recover into', async () => {
  const h = (await setup());
  const creating = deferred<Conversation>();
  Object.assign(h.plugin, { createConversation: vi.fn(() => creating.promise) });
  const tab = await h.attach({ blank: true });
  const runtime = tab.session.runtime;
  tab.controllers.drafts.restore('main', { content: 'First draft' });
  const sending = tab.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.plugin.createConversation).toHaveBeenCalled());
  const closing = destroyTab(tab);
  creating.reject(new Error('Disk full'));
  await Promise.allSettled([sending, closing]);
  await waitFor(() => expect(runtime.isDisposed).toBe(true));
  expect(h.pool.getAll()).not.toContain(runtime);
  expect(h.backend.sessions.flatMap(session => session.requests)).toEqual([]);
});

describe('composer project chip', () => {
  const launch = projectRecord({ id: 'launch', name: 'Launch' });
  const chipName = 'Project: Launch';

  async function projectSetup() {
    const h = (await setup());
    const projects = createProjectsFake([launch]);
    const created = h.plugin.getConversationSummary('conversation') as Conversation;
    // The record keeps whatever project the first-turn creation asked for.
    const createConversation = vi.fn(async (options: { projectId?: string } = {}) => {
      Object.assign(created, { messages: [] }, options.projectId ? { projectId: options.projectId } : {});
      return created;
    });
    Object.assign(h.plugin, { projects, createConversation });
    return { h, projects, created, createConversation };
  }

  async function sendFirst(tab: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['attach']>>, h: Awaited<ReturnType<typeof setup>>) {
    tab.controllers.drafts.restore('main', { content: 'First prompt' });
    const sending = tab.controllers.inputController.sendMessage();
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    h.backend.latest.complete();
    await sending;
  }

  it('follows the draft seed, then membership, until the project is deleted', async () => {
    const { h, projects, created } = (await projectSetup());
    const tab = await h.attach({ blank: true });
    const row = within(tab.dom.infoRowEl);
    expect(row.queryByRole('button', { name: chipName })).toBeNull();

    tab.controllers.conversationController.seedDraftProject(launch.id);
    expect(row.getByRole('button', { name: chipName }).getAttribute('type')).toBe('button');
    expect((await axe(tab.dom.infoRowEl)).violations).toEqual([]);

    await sendFirst(tab, h);
    expect(created.projectId).toBe(launch.id);
    // Once the session starts, the chip is a fixed label rather than a selector.
    const fixedChip = row.getByRole('button', { name: chipName }) as HTMLButtonElement;
    expect([fixedChip.disabled, fixedChip.hasAttribute('aria-haspopup')]).toEqual([true, false]);

    // Project deletion reaches each composer through the view's list-change fan-out.
    projects.remove(launch.id);
    tab.composer.refreshProject();
    expect(row.queryByRole('button', { name: chipName })).toBeNull();
    await destroyTab(tab);
  });

  type MenuEntry = { title: string; checked: boolean | null; clickHandler: (() => void) | null };
  type MockMenu = { items: MenuEntry[]; showAtPosition: Mock };
  const menus = () => (Menu as unknown as { instances: MockMenu[] }).instances;
  afterEach(() => { menus().length = 0; });

  function openChipMenu(row: ReturnType<typeof within>, name = chipName): MockMenu {
    const before = menus().length;
    const chip = row.getByRole('button', { name });
    expect(chip.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(chip);
    expect(menus()).toHaveLength(before + 1);
    const menu = menus().at(-1)!;
    expect(menu.showAtPosition).toHaveBeenCalledTimes(1);
    return menu;
  }

  function choose(menu: MockMenu, title: string): void {
    menu.items.find(item => item.title === title)!.clickHandler!();
  }

  it('shows no chip for a draft outside any project, including after choosing No project', async () => {
    const { h } = (await projectSetup());
    const tab = await h.attach({ blank: true });
    const row = within(tab.dom.infoRowEl);
    expect(tab.dom.infoRowEl.isConnected).toBe(true);
    expect(row.queryByRole('button', { name: /^Project:/ })).toBeNull();

    tab.controllers.conversationController.seedDraftProject(launch.id);
    choose(openChipMenu(row), t('chat.projects.noProject'));
    expect(row.queryByRole('button', { name: /^Project:/ })).toBeNull();
    await destroyTab(tab);
  });

  it('lists live projects pinned first with the current one checked, then No project', async () => {
    const { h, projects } = (await projectSetup());
    projects.put(projectRecord({ id: 'ops', name: 'Ops', isPinned: true }));
    projects.put(projectRecord({ id: 'alpha', name: 'Alpha' }));
    const tab = await h.attach({ blank: true });
    tab.controllers.conversationController.seedDraftProject(launch.id);
    const row = within(tab.dom.infoRowEl);

    const menu = openChipMenu(row);
    expect(menu.items.map(item => [item.title, item.checked === true])).toEqual([
      ['Ops', false], ['Alpha', false], ['Launch', true], [t('chat.projects.noProject'), false],
    ]);
    expect(row.queryByRole('button', { name: `Remove ${chipName}` })).toBeNull();
    expect((await axe(tab.dom.infoRowEl)).violations).toEqual([]);
    await destroyTab(tab);
  });

  it.each([
    ['switches', 'ops'],
    ['drops', undefined],
  ])('%s the draft seed from the chip menu for the first input\'s creation', async (_case, projectId) => {
    const { h, projects, created, createConversation } = (await projectSetup());
    projects.put(projectRecord({ id: 'ops', name: 'Ops' }));
    const tab = await h.attach({ blank: true });
    tab.controllers.conversationController.seedDraftProject(launch.id);
    const row = within(tab.dom.infoRowEl);

    choose(openChipMenu(row), projectId ? 'Ops' : t('chat.projects.noProject'));
    expect(tab.controllers.conversationController.context).toEqual({ projectId, isDraft: true, changeable: true });
    expect(row.queryByRole('button', { name: /^Project:/ })?.getAttribute('aria-label')).toBe(
      projectId ? 'Project: Ops' : undefined,
    );

    await sendFirst(tab, h);
    expect(createConversation.mock.calls[0]?.[0]?.projectId).toBe(projectId);
    expect(created.projectId).toBe(projectId);
    await destroyTab(tab);
  });

  it('shows a started session\'s project as a fixed chip, and none outside a project', async () => {
    const { h, created } = (await projectSetup());
    Object.assign(created, { projectId: launch.id });
    const tab = await h.attach();
    const row = within(tab.dom.infoRowEl);

    // Membership is the conversation's: the draft seed cannot be written once a conversation is bound.
    expect(() => tab.controllers.conversationController.seedDraftProject(null)).toThrow();
    const chip = row.getByRole('button', { name: chipName }) as HTMLButtonElement;
    expect([chip.disabled, chip.hasAttribute('aria-haspopup')]).toEqual([true, false]);
    const menuCount = menus().length;
    fireEvent.click(chip);
    expect(menus()).toHaveLength(menuCount);

    Object.assign(created, { projectId: undefined });
    tab.composer.refreshProject();
    expect(row.queryByRole('button', { name: /^Project:/ })).toBeNull();
    await destroyTab(tab);
  });

  it('freezes the seed while first-turn creation is pending and releases it when creation fails', async () => {
    const { h, createConversation } = (await projectSetup());
    const creating = deferred<Conversation>();
    createConversation.mockImplementationOnce(() => creating.promise);
    const tab = await h.attach({ blank: true });
    const { conversationController } = tab.controllers;
    conversationController.seedDraftProject(launch.id);
    const row = within(tab.dom.infoRowEl);
    expect((row.getByRole('button', { name: chipName }) as HTMLButtonElement).disabled).toBe(false);
    // A menu opened before the first input resolves its choice when chosen, after the freeze.
    const staleMenu = openChipMenu(row);

    tab.controllers.drafts.restore('main', { content: 'First prompt' });
    const sending = tab.controllers.inputController.sendMessage();
    await waitFor(() => expect(createConversation).toHaveBeenCalledWith(expect.objectContaining({ projectId: launch.id })));

    // The captured seed is what creation uses, so the chip offers no menu to change it.
    const frozenChip = row.getByRole('button', { name: chipName }) as HTMLButtonElement;
    expect(frozenChip.disabled).toBe(true);
    const menuCount = menus().length;
    fireEvent.click(frozenChip);
    expect(menus()).toHaveLength(menuCount);
    expect(() => conversationController.seedDraftProject(null)).toThrow();
    choose(staleMenu, t('chat.projects.noProject'));
    expect(conversationController.context).toEqual({ projectId: launch.id, isDraft: true, changeable: false });

    creating.reject(new Error('Disk full'));
    await sending.catch(() => undefined);

    choose(openChipMenu(row), t('chat.projects.noProject'));
    expect(row.queryByRole('button', { name: chipName })).toBeNull();
    expect(conversationController.context).toEqual({ projectId: undefined, isDraft: true, changeable: true });
    await destroyTab(tab);
  });

  it('shows a held seeded draft\'s project as soon as the next presentation attaches', async () => {
    const { h } = (await projectSetup());
    const first = await h.attach({ blank: true });
    first.controllers.conversationController.seedDraftProject(launch.id);
    const hold = h.pool.holdDraft(first.session.runtime);
    await destroyTab(first);

    const second = await createTabRuntime({
      plugin: h.plugin, component: new Component(), containerEl: document.body.createDiv(),
      mentionDataProvider: new VaultMentionDataProvider(h.plugin.app), getProviderCatalogConfig: () => null,
      isRuntimeLive: () => true, openConversation: async () => undefined, startNewConversation: async () => undefined,
      draftSessionKey: hold.key,
    });
    hold.release();

    expect(second.session.runtime).toBe(first.session.runtime);
    expect(within(second.dom.infoRowEl).getByRole('button', { name: chipName })).toBeTruthy();
    await destroyTab(second);
  });
});

function branchHistory(): Conversation['messages'] {
  const now = testDate().getTime();
  return [
    { id: 'u1', role: 'user', content: 'First prompt', userMessageId: 'native-u1', timestamp: now },
    { id: 'a1', role: 'assistant', content: 'First answer', assistantMessageId: 'native-a1', timestamp: now },
    { id: 'u2', role: 'user', content: 'Second prompt', userMessageId: 'native-u2', timestamp: now },
    { id: 'a2', role: 'assistant', content: 'Second answer', assistantMessageId: 'native-a2', timestamp: now },
  ];
}

it('leaves a branch preview when its presentation detaches from a retained model', async () => {
  const h = (await setup());
  h.setNativeHistory(branchHistory());
  const first = await h.attach();
  await first.controllers.conversationController.navigateBranch('u2');
  expect(first.controllers.drafts.capture('main').content).toBe('Second prompt');
  expect(first.dom.messagesEl.textContent).not.toContain('Second answer');
  // A save in flight retains the detached model across the rebind.
  const held = deferred<void>();
  vi.spyOn(h.plugin, 'updateConversation').mockImplementationOnce(() => held.promise);
  const saving = first.controllers.conversationController.save();
  const model = first.session.runtime.model;
  await destroyTab(first);
  // The departing presentation is not rendered again; reattachment renders the full transcript.
  expect(first.dom.messagesEl.textContent).not.toContain('Second answer');
  const second = await h.attach();
  expect(second.session.runtime.peekModel).toBe(model);
  held.resolve();
  await saving;
  expect(second.dom.messagesEl.textContent).toContain('Second answer');
  second.controllers.drafts.restore('main', { content: 'Continue normally' });
  const sending = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.latest?.requests).toHaveLength(1));
  h.backend.latest.complete();
  await sending;
  expect(second.state.messages.filter(message => message.role === 'user').map(message => message.content))
    .toEqual(['First prompt', 'Second prompt', 'Continue normally']);
  await destroyTab(second);
});

it('keeps an edited prompt apart from text typed while its branch fails', async () => {
  const h = (await setup());
  h.setNativeHistory(branchHistory());
  const tab = await h.attach();
  const branch = deferred<ConversationBranchResult>();
  const navigate = vi.spyOn(tab.executionCoordinator, 'navigateConversationBranch').mockReturnValueOnce(branch.promise);
  const { conversationController, inputController } = tab.controllers;
  await conversationController.navigateBranch('u2');
  tab.dom.inputEl.value = 'Edited prompt';
  const sending = inputController.sendMessage();
  await waitFor(() => expect(navigate).toHaveBeenCalled());
  tab.dom.inputEl.value = 'Typed meanwhile';
  branch.resolve({ status: 'failed', error: 'Branch refused' });
  await sending;

  expect(tab.dom.inputEl.value).toBe('Edited prompt');
  expect(conversationController.hasBranchDraft).toBe(true);
  conversationController.cancelBranchDraft();
  expect(tab.dom.inputEl.value).toBe('Typed meanwhile');
  await destroyTab(tab);
});

it('keeps an edited prompt as ordinary text when its branch fails after the tab closes', async () => {
  const h = (await setup());
  h.setNativeHistory(branchHistory());
  const first = await h.attach();
  const branch = deferred<ConversationBranchResult>();
  const navigate = vi.spyOn(first.executionCoordinator, 'navigateConversationBranch').mockReturnValueOnce(branch.promise);
  await first.controllers.conversationController.navigateBranch('u2');
  first.dom.inputEl.value = 'Edited prompt';
  const sending = first.controllers.inputController.sendMessage();
  await waitFor(() => expect(navigate).toHaveBeenCalled());
  await destroyTab(first);
  branch.resolve({ status: 'failed', error: 'Branch refused' });
  await sending;

  const second = await h.attach();
  expect(second.dom.messagesEl.textContent).toContain('Second answer');
  second.controllers.conversationController.cancelBranchDraft();
  expect(second.dom.inputEl.value).toBe('Edited prompt');
  await destroyTab(second);
});

it.each([false, true])('keeps an edited prompt an edit when its reference is missing (typed meanwhile: %s)', async typesMeanwhile => {
  const h = (await setup());
  h.setNativeHistory(branchHistory());
  const tab = await h.attach();
  const { conversationController, inputController } = tab.controllers;
  await conversationController.navigateBranch('u2');
  const edited = '@[Gone](claudian-session:conv-9-gone) edited';
  tab.dom.inputEl.value = edited;
  const sending = inputController.sendMessage();
  if (typesMeanwhile) tab.dom.inputEl.value = 'Typed meanwhile';
  await sending;

  expect(tab.dom.inputEl.value).toBe(edited);
  expect(conversationController.hasBranchDraft).toBe(true);
  conversationController.cancelBranchDraft();
  expect(tab.dom.inputEl.value).toBe(typesMeanwhile ? 'Typed meanwhile' : '');
  await destroyTab(tab);
});

it('refuses a restored draft until the reopened conversation has loaded its history', async () => {
  const h = (await setup());
  h.setNativeHistory(branchHistory());
  const first = await h.attach();
  first.dom.inputEl.value = 'Follow-up';
  const { runtime } = first.session;
  await destroyTab(first);
  await waitFor(() => expect(runtime.peekModel).toBeNull());

  const rename = vi.spyOn(h.plugin, 'renameConversation');
  const history = deferred<void>();
  const load = h.plugin.getConversationById;
  h.plugin.getConversationById = async id => { await history.promise; return load(id); };
  const second = await h.attach({ hydrate: false });
  const hydrating = runtime.model.hydrate();
  expect(second.dom.inputEl.value).toBe('Follow-up');
  const early = second.controllers.inputController.sendMessage();
  await Promise.race([early, waitFor(() => expect(h.backend.latest?.requests).toHaveLength(1))]);
  expect(second.dom.inputEl.value).toBe('Follow-up');
  expect(h.backend.sessions.flatMap(session => session.requests)).toHaveLength(0);

  history.resolve();
  await hydrating;
  const sending = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.latest?.requests).toHaveLength(1));
  h.backend.latest.complete();
  await sending;
  expect(second.state.messages.filter(message => message.role === 'user').map(message => message.content))
    .toEqual(['First prompt', 'Second prompt', 'Follow-up']);
  expect(rename).not.toHaveBeenCalled();
  await destroyTab(second);
});

it('retains a detached model until its uncertain branch navigation is reconciled', async () => {
  const h = (await setup());
  h.setNativeHistory(branchHistory());
  const first = await h.attach();
  const coordinator = first.executionCoordinator;
  const uncertain = { status: 'recovery-required' as const, error: 'Branch state is uncertain' };
  vi.spyOn(coordinator, 'navigateConversationBranch').mockResolvedValue(uncertain);
  const reconcile = vi.spyOn(coordinator, 'reconcileConversationBranch').mockResolvedValue(uncertain);
  await first.controllers.conversationController.navigateBranch('u2', 'native-sibling');
  expect(reconcile).toHaveBeenCalledTimes(1);
  await destroyTab(first);
  // Give a premature eviction every chance to run before the session is reattached.
  for (let tick = 0; tick < 10; tick++) await new Promise(resolve => setTimeout(resolve, 0));
  const second = await h.attach();
  reconcile.mockImplementation(async () => ({ status: 'committed', messages: second.state.messages }));
  second.controllers.drafts.restore('main', { content: 'After recovery' });
  const sending = second.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.latest?.requests).toHaveLength(1));
  expect(reconcile).toHaveBeenCalledTimes(2);
  h.backend.latest.complete();
  await sending;
  await destroyTab(second);
});

it('holds mailbox delivery behind a branch preview and wakes when the full transcript returns', async () => {
  const h = (await setup());
  h.setNativeHistory(branchHistory());
  const tab = await h.attach();
  await tab.controllers.conversationController.navigateBranch('u2');
  expect(tab.controllers.conversationController.hasBranchDraft).toBe(true);
  expect(tab.dom.messagesEl.textContent).not.toContain('Second answer');
  const runtime = tab.session.runtime;
  expect(await runtime.mailbox!.deliver({ message: sessionMail({ from: 'Sender', sessionId: 'sender', text: 'New incoming task' }), signal: new AbortController().signal })).toBe('queued');
  expect(h.backend.sessions.flatMap(session => session.requests)).toHaveLength(0);
  expect(tab.controllers.drafts.capture('main').content).toBe('Second prompt');
  tab.controllers.conversationController.cancelBranchDraft();
  expect(tab.dom.messagesEl.textContent).toContain('Second answer');
  await waitFor(() => expect(h.backend.latest?.requests).toHaveLength(1));
  // The delivered turn continues the full transcript, not the discarded branch preview.
  expect(tab.state.messages.slice(0, 4).map(message => message.content))
    .toEqual(['First prompt', 'First answer', 'Second prompt', 'Second answer']);
  h.backend.latest.complete();
  await runtime.turns.drain();
  await destroyTab(tab);
});

it('rematches an open mention after editing queued input back into the composer', async () => {
  const h = (await setup());
  const at = testDate().getTime();
  const note = Object.assign(new TFile(), {
    path: 'Notes/Plan.md', name: 'Plan.md', basename: 'Plan', extension: 'md',
    stat: { ctime: at, mtime: at, size: 1 },
  });
  Object.assign(h.plugin.app.vault, { getFiles: () => [note], getAllLoadedFiles: () => [note] });
  const tab = await h.attach();
  tab.controllers.drafts.restore('main', { content: 'First request' });
  const sending = tab.controllers.inputController.sendMessage();
  try {
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    tab.controllers.drafts.restore('main', { content: 'Queued request' });
    await tab.controllers.inputController.sendMessage();
    tab.dom.inputEl.value = '@Plan';
    fireEvent.input(tab.dom.inputEl);
    await waitFor(() => expect(tab.ui.composerDropdown.isVisible()).toBe(true));
    expect(within(tab.dom.inputContainerEl).getByRole('option', { name: /Plan/ })).toBeDefined();

    fireEvent.click(within(tab.dom.inputComposerEl).getByRole('button', { name: 'Edit queued message' }));
    expect(tab.dom.inputEl.value).toBe('Queued request\n\n@Plan');
    expect(tab.controllers.inputController.queue.message).toBeNull();
    fireEvent.click(within(tab.dom.inputContainerEl).getByRole('option', { name: /Plan/ }));

    await waitFor(() => expect(tab.dom.inputEl.value).toBe('Queued request\n\n[[Notes/Plan.md|Plan]] '));
    expect(h.backend.latest.requests).toHaveLength(1);
    const textbox = within(tab.dom.inputEl).getByRole('textbox', { name: 'Message' });
    expect(tab.dom.inputEl.contains(document.activeElement)).toBe(true);
    expect(await axe(textbox, { runOnly: ['label', 'aria-valid-attr-value'] })).toHaveNoViolations();
  } finally {
    h.backend.latest.complete();
    await sending;
    await destroyTab(tab);
    await h.pool.dispose();
  }
});

it('copies the parent session selections into a new side chat after another session changes preferences', async () => {
  const h = (await setup());
  const tab = await h.attach();
  const runtime = tab.session.runtime;
  tab.state.messages = [
    { id: 'parent-user', role: 'user', content: 'Parent task', timestamp: testDate().getTime() },
    { id: 'parent-answer', role: 'assistant', content: 'Parent answer', assistantMessageId: 'checkpoint', timestamp: testDate().getTime() },
  ];
  await updateSessionProviderSettings(runtime, h.plugin, { selectedPermissionMode: 'manual', selectedServiceTier: 'fast' });
  await updateSessionReasoning(runtime, h.plugin, 'low');
  h.mentionable.set('other-conversation', { ...h.plugin.getConversationMetadata('conversation')!, id: 'other-conversation' });
  const other = h.pool.ensure({ conversationId: 'other-conversation', providerId: 'claude', draftModel: null });
  await updateSessionProviderSettings(other, h.plugin, { selectedPermissionMode: 'yolo', selectedServiceTier: 'default' });
  await updateSessionReasoning(other, h.plugin, 'high');
  expect(getSessionSettingsSnapshot(runtime, h.plugin)).toMatchObject({
    permissionMode: 'manual', reasoning: 'low', serviceTier: 'fast',
  });
  vi.spyOn(ProviderRegistry.getConversationHistoryService('claude'), 'buildForkProviderState').mockResolvedValue({});
  const sending = tab.controllers.sideChatController.handleCommandSubmission('Explore independently', []);
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const configuration = h.backend.latest.requests[0].configuration;
  h.backend.latest.complete();
  await sending;
  expect(configuration).toMatchObject({ permissionMode: 'manual', reasoning: 'low', serviceTier: 'fast' });
  expect(getChatSettingsSnapshot(h.plugin.settings, 'claude', 'claude-sonnet-4-5')).toMatchObject({
    permissionMode: 'yolo', reasoning: 'high', serviceTier: 'default',
  });
  await updateSessionProviderSettings(runtime, h.plugin, { selectedPermissionMode: 'normal', selectedServiceTier: 'default' });
  await updateSessionReasoning(runtime, h.plugin, 'high');
  const followUp = tab.controllers.sideChatController.submitToSide('Continue the child', []);
  await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
  h.backend.latest.complete();
  await followUp;
  expect(h.backend.latest.requests[1].configuration).toMatchObject({
    permissionMode: 'manual', reasoning: 'low', serviceTier: 'fast',
  });
  expect(getSessionSettingsSnapshot(other, h.plugin)).toMatchObject({
    permissionMode: 'yolo', reasoning: 'high', serviceTier: 'default',
  });
  await destroyTab(tab);
});

it('keeps archived sessions out of the composer resume picker', async () => {
  const h = (await setup());
  const current = h.plugin.getConversationSummary('conversation') as Conversation;
  const active = { ...current, id: 'active-session', title: 'Active task' };
  const archived = { ...current, id: 'archived-session', title: 'Archived task', isArchived: true,
    lastActivityAt: testDate({ minutes: 1 }).getTime() };
  Object.assign(h.plugin, { getConversationList: () => [archived, active] });
  const openConversation = vi.fn(async () => undefined);
  const tab = await h.attach({ openConversation });
  tab.dom.inputEl.value = '/sessions';
  await tab.controllers.inputController.sendMessage();
  const list = within(tab.dom.inputContainerEl).getByRole('listbox', { name: 'Resume conversation' });
  expect(within(list).getByRole('option', { name: /Active task/ })).toBeDefined();
  expect(within(list).queryByRole('option', { name: /Archived task/ })).toBeNull();
  fireEvent.keyDown(tab.dom.inputEl, { key: 'Enter' });
  expect(openConversation).toHaveBeenCalledWith('active-session');
  expect(h.backend.sessions).toHaveLength(0);
  expect(within(tab.dom.inputContainerEl).queryByRole('listbox', { name: 'Resume conversation' })).toBeNull();
  await destroyTab(tab);
});

it('does not open an empty resume picker when only archived sessions exist', async () => {
  const h = (await setup());
  const archived = { ...h.plugin.getConversationSummary('conversation')!, isArchived: true };
  Object.assign(h.plugin, { getConversationList: () => [archived] });
  const tab = await h.attach({ blank: true });
  tab.dom.inputEl.value = '/sessions';
  await tab.controllers.inputController.sendMessage();
  expect(within(tab.dom.inputContainerEl).queryByRole('listbox', { name: 'Resume conversation' })).toBeNull();
  expect(h.backend.sessions).toHaveLength(0);
  await destroyTab(tab);
});

it.each(['main', 'side'] as const)('keeps native requested permission changes for the %s destination', async destination => {
  const h = (await setup());
  await h.plugin.mutateSettings(settings => { settings.permissionMode = 'manual'; });
  const tab = await h.attach();
  let sending: Promise<unknown>;
  if (destination === 'side') {
    tab.state.messages = [
      { id: 'parent-user', role: 'user', content: 'Parent task', timestamp: testDate().getTime() },
      { id: 'parent-answer', role: 'assistant', content: 'Parent answer', assistantMessageId: 'checkpoint', timestamp: testDate().getTime() },
    ];
    vi.spyOn(ProviderRegistry.getConversationHistoryService('claude'), 'buildForkProviderState').mockResolvedValue({});
    sending = tab.controllers.sideChatController.handleCommandSubmission('Explore independently', []);
  } else {
    tab.controllers.drafts.restore('main', { content: 'First request' });
    sending = tab.controllers.inputController.sendMessage();
  }
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  h.backend.latest.emitOutput({ type: 'permission_mode_changed', permissionMode: 'yolo',
    snapshot: { providerId: 'claude', revision: 1, status: 'executing' } });
  await waitFor(() => expect(within(tab.dom.inputComposerEl).getByRole('button', { name: 'Permission mode: YOLO' })).toBeDefined());
  h.backend.latest.complete();
  await sending;
  tab.dom.inputEl.value = 'Continue with the native permission';
  const followUp = tab.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.latest.requests).toHaveLength(2));
  expect(h.backend.latest.requests[1].configuration.permissionMode).toBe('yolo');
  h.backend.latest.complete();
  await followUp;
  tab.controllers.sideChatController.collapse();
  const parentMode = within(tab.dom.inputComposerEl).getByRole('button', {
    name: destination === 'side' ? 'Permission mode: Manual' : 'Permission mode: YOLO',
  });
  expect(parentMode).toBeDefined();
  expect(await axe(parentMode)).toHaveNoViolations();
  await destroyTab(tab);
});

it('returns unsent queued input when a completed response cannot be saved', async () => {
  const h = (await setup());
  const tab = await h.attach();
  tab.controllers.drafts.restore('main', { content: 'First request' });
  const sending = tab.controllers.inputController.sendMessage();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  tab.controllers.drafts.restore('main', { content: 'Queued follow-up' });
  await tab.controllers.inputController.sendMessage();
  const newerDraft = '    keepThisDraft()\n';
  tab.controllers.drafts.restore('main', { content: newerDraft });
  const saveError = new Error('Disk full');
  vi.spyOn(h.plugin, 'updateConversation').mockRejectedValueOnce(saveError);
  h.backend.latest.emitText('Completed response');
  h.backend.latest.complete();
  await expect(sending).rejects.toBe(saveError);

  expect(tab.controllers.drafts.capture('main').content).toBe(`Queued follow-up\n\n${newerDraft}`);
  expect(tab.controllers.inputController.queue.message).toBeNull();
  expect(h.backend.latest.requests).toHaveLength(1);
  expect(tab.state.hasPendingConversationSave).toBe(true);
  expect(h.pool.isRunning('conversation')).toBe(false);
  expect(tab.state.messages.some(message => message.contentBlocks?.some(block => block.type === 'text' && block.content === 'Completed response'))).toBe(true);
  await destroyTab(tab);
});

it('saves a session on shutdown only when it has unsaved changes', async () => {
  const h = await setup();
  h.setNativeHistory([{ id: 'loaded', role: 'assistant', content: 'Loaded reply', timestamp: testDate().getTime() }]);
  const first = await h.attach();
  const savesBefore = h.saves.length;
  // A clean session holds nothing storage lacks; saving it could only replace stored state with an incomplete copy.
  await h.pool.dispose();
  expect(h.saves).toHaveLength(savesBefore);
  expect(first.session.runtime.peekModel).toBeNull();
});
