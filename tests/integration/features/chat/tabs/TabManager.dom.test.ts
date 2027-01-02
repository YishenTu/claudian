/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createProjectsFake } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { modelCatalogCases } from '@test/helpers/providerModelCatalogs';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { App, Component } from 'obsidian';

import { decodeTabWorkspaceViewState, TAB_WORKSPACE_VIEW_STATE_VERSION } from '@/core/bootstrap/tabManagerState';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ClaudianSettings, Conversation } from '@/core/types';
import type { ChatViewHost } from '@/features/chat/ChatFeatureHost';
import { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import { SessionManagerSurface } from '@/features/chat/session-manager/SessionManagerSurface';
import { SessionNavigation } from '@/features/chat/session-manager/SessionNavigation';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { getSessionSettingsSnapshot, updateSessionProviderSettings } from '@/features/chat/sessions/sessionSettings';
import { TabManager } from '@/features/chat/tabs/TabManager';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

afterEach(() => {
  ProviderWorkspaceRegistry.clear();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function setup() {
  const app = new App();
  Object.assign(app.vault.adapter, { basePath: '/vault' });
  Object.assign(app.vault, { on: () => ({}), offref() {}, getAbstractFileByPath: () => null });
  Object.assign(app.workspace, { getActiveFile: () => null });
  const backend = new FakeSideBackend();
  vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockReturnValue(backend);
  vi.spyOn(ProviderRegistry.getConversationHistoryService('claude'), 'buildForkProviderState').mockResolvedValue({});
  ProviderWorkspaceRegistry.register('claude', { initialize: async () => ({}) });
  const settings: Partial<ClaudianSettings> = {
    model: 'claude-sonnet-4-5', permissionMode: 'normal', effortLevel: 'high', excludedTags: [],
    providerConfigs: { claude: claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'high']) },
  };
  const conversation: Conversation = {
    id: 'conversation', providerId: 'claude', selectedModel: 'claude-sonnet-4-5', sessionId: 'native',
    title: 'Conversation', messages: [], createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
  };
  const conversations = new Map(['conversation', 'second', 'third'].map(id => [id, { ...conversation, id, title: id === 'conversation' ? 'Conversation' : id }]));
  const findConversation = (id: string) => conversations.get(id) ?? null;
  const messaging = new SessionMessagingService({
    getHost: () => plugin,
    getActiveConversationId: () => manager.getActiveTab()?.conversationId ?? null,
    refreshModelControls: () => undefined,
  });
  onTestFinished(() => messaging.dispose());
  const pool = createSessionRuntimePool(() => plugin);
  const plugin = await createChatFeatureHost({
    sessionRuntimes: pool,
    bindSessionTools: id => messaging.bindSessionTools(id),
    app, settings,
    getConversationSummary: findConversation, getConversationMetadata: findConversation,
    projects: createProjectsFake(),
    getConversationById: async (id: string) => structuredClone(findConversation(id)),
    getConversationList: () => [...conversations.values()].map(value => ({ ...value, messageCount: value.messages.length, preview: '' })),
    findConversationAcrossViews: () => null,
    updateConversation: async () => undefined,
    renameConversation: async () => undefined,
    executionPersistence: {
      registerExecutionBinding() {}, releaseExecutionBinding() {},
      assertConversationExecutionAuthority: async () => undefined,
      persistExecutionSnapshot: async () => true, recordConversationActivity: async () => undefined,
    },
  });
  const view = Object.assign(new Component(), { leaf: {}, getTabManager: () => manager });
  const onTabAttentionChanged = vi.fn();
  const onActiveTabChanged = vi.fn();
  const root = document.body.createDiv();
  const manager: TabManager = new TabManager(
    plugin, root, view as never, { onTabAttentionChanged, onActiveTabChanged }, new VaultMentionDataProvider(app),
  );
  return { backend, manager, onTabAttentionChanged, onActiveTabChanged, plugin, pool, root, conversations, view };
}

it('holds a pending approval when its retained tab becomes visible', async () => {
  const { manager } = await setup();
  try {
    const tab = (await manager.createTab('conversation'))!;
    await manager.createTab('second');
    const hold = vi.fn(async () => true);
    const prompts = tab.controllers.inlinePrompts;
    const response = prompts.requestApproval({
      interactionId: 'background', toolName: 'Read', description: 'Read note', decisionOptions: approvalDecisionOptions(),
      timeout: { watch(update) { update(30000); return () => {}; }, hold },
    });
    expect(hold).not.toHaveBeenCalled();
    await manager.switchToTab(tab.id);
    expect(manager.getActiveTab()).toBe(tab);
    expect(hold).toHaveBeenCalledOnce();
    expect(prompts.pendingCount).toBe(1);
    prompts.dismiss('background');
    await expect(response).resolves.toBeNull();
  } finally { await manager.destroy(); }
});

async function startSideChat(tab: AssembledTabRuntime, backend: FakeSideBackend) {
  tab.state.messages = [
    { id: 'user', role: 'user', content: 'Parent task', timestamp: testDate().getTime() },
    { id: 'answer', role: 'assistant', content: 'Parent answer', assistantMessageId: 'checkpoint', timestamp: testDate().getTime() },
  ];
  const request = backend.nextRequest(() => true);
  const starting = tab.controllers.sideChatController.handleCommandSubmission('Explain the answer', []);
  await request;
  return { starting, native: backend.latest };
}

it.each(['enter', 'release'] as const)('leaves side chat focus and selection out of the main draft on wide %s', async direction => {
  const { backend, manager, root } = await setup();
  try {
    await manager.createTab('conversation');
    if (direction === 'release') await manager.viewerSlot.enter();
    const source = manager.getActiveTab()!;
    const { native, starting } = await startSideChat(source, backend);
    native.complete();
    await starting;
    source.controllers.drafts.restore('main', { content: 'main draft' });
    source.controllers.drafts.restore('side', { content: 'side draft' });
    within(root).getByRole('textbox', { name: 'Side chat message' }).focus();
    const side = source.dom.inputEl;
    side.selectionStart = 1;
    side.selectionEnd = 6;
    expect(side.value).toBe('side draft');
    expect(source.composer.isFocused()).toBe(true);

    await manager.viewerSlot[direction]();

    const target = manager.getActiveTab()!;
    const main = within(root).getByRole('textbox', { name: 'Message' });
    expect(target.dom.inputEl.value).toBe('main draft');
    expect(target.controllers.drafts.capture('side').content).toBe('side draft');
    expect(target.composer.isFocused()).toBe(false);
    expect(target.dom.inputEl.selectionStart).toBe(target.dom.inputEl.selectionEnd);
    expect(await axe(main)).toHaveNoViolations();
  } finally { await manager.destroy(); }
});

it('badges the tab and holds only the visible side chat approval when switching back', async () => {
  const { backend, manager, onTabAttentionChanged } = await setup();
  try {
    const tab = (await manager.createTab('conversation'))!;
    await waitFor(() => expect(tab.hydrationState).toBe('ready'));
    const { starting, native } = await startSideChat(tab, backend);
    expect(manager.getTabBarItems()[0].attention).toBeNull();

    const second = (await manager.createTab('second'))!;
    const hold = vi.fn(async () => true);
    const approval = native.config.interactionPort.requestApproval({
      timeout: { watch(update) { update(30000); return () => {}; }, hold },
      decisionOptions: approvalDecisionOptions(),
      interactionId: 'side-approval', sessionInstanceId: native.sessionInstanceId, turnId: native.activeTurnId,
      kind: 'approval', toolName: 'Read', input: {}, description: 'Read note',
    }, new AbortController().signal);
    void approval.catch(() => undefined);

    await waitFor(() => expect(tab.controllers.sideChatController.runtime?.state.requiresAction).toBe(true));
    expect(tab.state.attention).toBeNull();
    expect(manager.getTabBarItems()[0].attention).toMatchObject({ kind: 'action-required' });
    expect(onTabAttentionChanged).toHaveBeenLastCalledWith(tab.id, expect.objectContaining({ kind: 'action-required' }));

    const mainHold = vi.fn(async () => true);
    const prompts = tab.controllers.inlinePrompts;
    void prompts.requestApproval({
      interactionId: 'hidden-main', toolName: 'Read', description: 'Main', decisionOptions: approvalDecisionOptions(),
      timeout: { watch(update) { update(30000); return () => {}; }, hold: mainHold },
    });
    expect(manager.getActiveTab()).toBe(second);
    expect(hold).not.toHaveBeenCalled();
    await manager.switchToTab(tab.id);
    expect(hold).toHaveBeenCalledOnce();
    expect(mainHold).not.toHaveBeenCalled();
    prompts.dismiss('hidden-main');
    native.config.interactionPort.dismissInteraction('side-approval', 'superseded');
    native.complete();
    await starting;
    await waitFor(() => expect(manager.getTabBarItems()[0].attention).toBeNull());
    expect(onTabAttentionChanged).toHaveBeenLastCalledWith(tab.id, null);
  } finally {
    await manager.destroy();
  }
});


it('keeps execution alive across tab rebind and close, restoring the owner and unsent composer draft', async () => {
  const { backend, manager, pool } = await setup();
  const first = (await manager.createTab('conversation'))!;
  await waitFor(() => expect(first.hydrationState).toBe('ready'));
  manager.setTabLabel(first.id, 'Research');
  first.controllers.drafts.restore('main', { content: 'Read the note' });
  const request = backend.nextRequest(() => true);
  const sending = first.controllers.inputController.sendMessage();
  await request;
  const native = backend.latest;
  first.controllers.drafts.restore('main', { content: 'Unsent draft' });
  try {
    expect(manager.getTabBarItems()).toEqual([expect.objectContaining({ id: first.id, isWorking: true })]);
    await manager.openConversation('second');
    const current = manager.getActiveTab()!;
    expect([current.id, current.conversationId, current.label]).toEqual([first.id, 'second', 'Research']);
    expect(current).not.toBe(first);
    expect(first.conversationId).toBe('conversation');
    expect(current.lifecycleState).toBe('open');
    expect(current.controllers.drafts.capture('main').content).toBe('');
    expect(manager.getTabCount()).toBe(1);
    expect(pool.get('conversation')).toBe(first.session.runtime);
    expect(pool.isRunning('conversation')).toBe(true);
    expect(native.cancelCalls).toBe(0);

    await manager.openConversation('conversation');
    expect(manager.getActiveTab()!.session.runtime).toBe(first.session.runtime);
    expect(manager.getActiveTab()!.controllers.drafts.capture('main').content).toBe('Unsent draft');
    expect(await manager.closeTab(first.id)).toBe(true);
    expect(pool.isRunning('conversation')).toBe(true);
    const reattached = (await manager.createTab('conversation'))!;
    expect(reattached.session.runtime).toBe(first.session.runtime);
    expect(reattached.state).toBe(first.state);
    expect(native.cancelCalls).toBe(0);
    native.emitText('Completed after reattachment');
    native.complete();
    await sending;
    expect(reattached.state.messages.at(-1)?.content).toBe('Completed after reattachment');
  } finally {
    native.complete();
    await sending;
    await manager.destroy();
  }
});

it('initializes provider services for the preferred profile on a fresh tab', async () => {
  const { manager, plugin } = await setup();
  try {
    const entry = modelCatalogCases.find(candidate => candidate.id === 'opencode')!;
    await plugin.mutateSettings(settings => entry.populate(settings));
    const profile = await plugin.profiles.save({
      name: 'Review', description: '', prompt: '', providerId: entry.id, model: entry.selected,
      reasoning: null, permissionMode: null,
    });
    await plugin.profiles.setPreference('newChatProfileId', profile.id);
    const interpreter = vi.spyOn(ProviderRegistry, 'getTaskResultInterpreter');
    const tab = (await manager.createTab(null))!;
    expect(tab.providerId).toBe(entry.id);
    expect(interpreter).toHaveBeenCalledWith(entry.id);
  } finally { await manager.destroy(); }
});

it('restores the unsent profile and local settings from the workspace without copying its prompt', async () => {
  const { manager, plugin } = await setup();
  const profile = await plugin.profiles.save({
    name: 'Review', description: '', prompt: 'Private instructions', providerId: 'claude',
    model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'manual',
  });
  await plugin.profiles.setPreference('newChatProfileId', profile.id);
  try {
    const tab = (await manager.createTab(null))!;
    tab.session.runtime.draftSelections!.merge('claude', { selectedReasoning: 'low', selectedPermissionMode: 'yolo' });
    const state = manager.getPersistedState();
    expect(JSON.stringify(state)).not.toContain(profile.prompt);
    const saved = decodeTabWorkspaceViewState({ version: TAB_WORKSPACE_VIEW_STATE_VERSION, ...state })!;
    expect(saved.openTabs[0]).toMatchObject({ draftProfile: { id: profile.id, reasoning: 'low', permissionMode: 'yolo' } });
    await manager.createTab('conversation');
    await manager.closeTab(tab.id);
    expect(manager.getTab(tab.id)).toBeFalsy();
    await manager.restoreState(saved);
    const restored = manager.getActiveTab()!;
    expect(restored.controllers.conversationController.context.profileId).toBe(profile.id);
    expect(restored.session.runtime.draftSelections!.get('claude')).toMatchObject({
      selectedReasoning: 'low', selectedPermissionMode: 'yolo',
    });
  } finally { await manager.destroy(); }
});

it('restores cold identities with only the active runtime and hydrates another only when selected', async () => {
  const { backend, manager, onActiveTabChanged, plugin, pool, root } = await setup();
  const createTitle = vi.spyOn(ProviderRegistry, 'createTitleGenerationService');
  const saved = {
    openTabs: Array.from({ length: 20 }, (_, index) => ({
      tabId: `saved-${index}`, conversationId: null, draftModel: 'claude-sonnet-4-5',
    })),
    activeTabId: 'saved-0',
  };
  try {
    await manager.restoreState(saved);
    expect(manager.getTabCount()).toBe(20);
    expect(manager.getAllTabs()).toHaveLength(1);
    expect(root.querySelectorAll('.claudian-tab-content')).toHaveLength(1);
    expect(pool.getAll()).toHaveLength(1);
    expect(createTitle).toHaveBeenCalledTimes(1);
    expect(onActiveTabChanged).toHaveBeenCalledTimes(1);
    expect(manager.getPersistedState().openTabs.map(tab => tab.tabId)).toEqual(saved.openTabs.map(tab => tab.tabId));
    await manager.closeTab('saved-19');
    expect(pool.getAll()).toHaveLength(1);
    await plugin.mutateSettings(settings => { settings.lastSelectedChatModel = { model: 'changed-model', providerId: 'codex' }; });
    await manager.switchToTab('saved-1');
    expect(manager.getActiveTab()?.draftModel).toBe('claude-sonnet-4-5');
    expect(pool.getAll()).toHaveLength(2);
    expect(createTitle).toHaveBeenCalledTimes(2);
    expect(root.querySelectorAll('.claudian-tab-content')).toHaveLength(2);
    expect(backend.sessions).toHaveLength(0);
    const disposed = pool.getAll().map(runtime => vi.spyOn(runtime.executionCoordinator, 'dispose'));
    await manager.destroy();
    await pool.dispose();
    expect(disposed.every(spy => spy.mock.calls.length === 1)).toBe(true);
  } finally {
    await manager.destroy();
  }
});

it('parks each narrow tab draft while wide and restores its identity and text when narrowing', async () => {
  const { backend, manager } = await setup();
  const first = (await manager.createTab('conversation'))!;
  const second = (await manager.createTab('second', undefined, { activate: false }))!;
  first.controllers.drafts.restore('main', { content: 'first note' });
  second.controllers.drafts.restore('main', { content: 'second note' });
  const shownText = () => manager.getActiveTab()!.controllers.drafts.capture('main').content;
  try {
    await manager.viewerSlot.enter();
    const preview = manager.getActiveTab()!;
    expect(manager.getAllTabs()).toEqual([preview]);
    expect([preview.conversationId, preview.lifecycleState]).toEqual(['conversation', 'provisional']);
    expect(shownText()).toBe('first note');
    expect(first.dom.contentEl.isConnected).toBe(false);
    expect(second.dom.contentEl.isConnected).toBe(false);
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([first.id, second.id, preview.id]);
    await manager.viewerSlot.show('second');
    expect(manager.getTab(second.id)).toBeNull();
    expect(manager.getActiveTab()?.lifecycleState).toBe('provisional');
    expect(shownText()).toBe('second note');
    await manager.viewerSlot.release();
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([first.id, second.id]);
    expect(manager.getActiveTabId()).toBe(second.id);
    expect(shownText()).toBe('second note');
    await manager.switchToTab(first.id);
    expect(shownText()).toBe('first note');
    expect(backend.sessions).toHaveLength(0);
  } finally {
    await manager.destroy();
  }
});

it('keeps a held blank draft, linked content and unsent text through wide and narrow presentation', async () => {
  const { backend, manager } = await setup();
  const blank = (await manager.createTab())!;
  const session = blank.session.runtime;
  blank.linkedContent.selectExplicit('chosen.md');
  blank.controllers.drafts.restore('main', { content: 'new idea' });
  try {
    await manager.viewerSlot.enter();
    const preview = manager.getActiveTab()!;
    expect(manager.getAllTabs()).toEqual([preview]);
    expect(manager.getTab(blank.id)).toBeNull();
    expect(preview.lifecycleState).toBe('provisional');
    expect(preview.session.runtime).toBe(session);
    expect([preview.controllers.drafts.capture('main').content, preview.session.runtime.model.linkedContentController.getSnapshot().path])
      .toEqual(['new idea', 'chosen.md']);
    expect(session.isDisposed).toBe(false);
    await manager.viewerSlot.release();
    const restored = manager.getActiveTab()!;
    expect(restored.id).toBe(blank.id);
    expect(restored.session.runtime).toBe(session);
    expect([restored.controllers.drafts.capture('main').content, restored.session.runtime.model.linkedContentController.getSnapshot().path])
      .toEqual(['new idea', 'chosen.md']);
    expect(backend.sessions).toHaveLength(0);
  } finally {
    await manager.destroy();
  }
});

it('reuses a provisional preview while parking typed text by conversation', async () => {
  const { backend, manager } = await setup();
  const text = () => manager.getActiveTab()!.controllers.drafts.capture('main').content;
  const type = (value: string) => {
    const tab = manager.getActiveTab()!;
    tab.dom.inputEl.value = value;
    fireEvent.input(tab.dom.inputEl);
  };
  try {
    await manager.viewerSlot.show('conversation');
    const first = manager.getActiveTab()!;
    expect(first.lifecycleState).toBe('provisional');
    type('first session note');
    await manager.viewerSlot.show('second');
    const second = manager.getActiveTab()!;
    expect([second.id, second.conversationId, second.lifecycleState]).toEqual([first.id, 'second', 'provisional']);
    expect(manager.getTabCount()).toBe(1);
    expect(text()).toBe('');
    type('second session note');
    await manager.viewerSlot.show('conversation');
    expect(text()).toBe('first session note');
    await manager.viewerSlot.show('second');
    expect(text()).toBe('second session note');
    expect(manager.getAllTabs()).toHaveLength(1);
    expect(manager.getActiveTab()?.lifecycleState).toBe('provisional');
    expect(backend.sessions).toHaveLength(0);
  } finally {
    await manager.destroy();
  }
});


it('keeps an unread result during background work and acknowledges it only when its tab becomes active', async () => {
  const { backend, manager } = await setup();
  const first = (await manager.createTab('conversation'))!;
  await waitFor(() => expect(first.hydrationState).toBe('ready'));
  first.controllers.drafts.restore('main', { content: 'Read the note' });
  const request = backend.nextRequest(() => true);
  const sending = first.controllers.inputController.sendMessage();
  await request;
  const native = backend.latest;
  vi.spyOn(first.dom.messagesEl, 'getClientRects').mockImplementation(() => {
    const rects = first.dom.contentEl.classList.contains('claudian-hidden') ? [] : [new DOMRect(0, 0, 100, 100)];
    return Object.assign(rects, { item: (index: number) => rects[index] ?? null });
  });
  try {
    await manager.createTab('second');
    native.emitText('Ready for review');
    native.complete();
    await sending;
    const item = () => manager.getTabBarItems().find(tab => tab.id === first.id)!;
    expect(item().attention).toMatchObject({ kind: 'review', outcome: 'completed' });
    const attention = item().attention;
    native.emitBackgroundEvent({ type: 'background_turn_started' });
    await waitFor(() => expect(item().isWorking).toBe(true));
    expect(item().attention).toEqual(attention);
    await manager.switchToTab(first.id);
    expect(item().attention).toBeNull();
    expect(item().isWorking).toBe(true);
    native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' });
    await waitFor(() => expect(item().isWorking).toBe(false));
  } finally {
    native.complete();
    await sending;
    await manager.destroy();
  }
});


it.each(['running', 'idle'] as const)('uses the target session runtime to guard %s deletion from history', async target => {
  const { backend, manager, plugin, pool, conversations, view } = await setup();
  const deletedIds: string[] = [];
  const lifecycle = new ConversationLifecycle({
    sessions: pool,
    conversations: {
      deleteConversation: async () => undefined,
      deleteConversationsIf: async (ids, shouldDelete) => {
        deletedIds.push(...[...conversations.values()].filter(item => ids.includes(item.id) && shouldDelete(item)).map(item => item.id));
      },
      ensureAllConversationMetadataLoaded: async () => undefined,
      getConversationList: () => [...conversations.values()],
      restoreConversation: async () => undefined,
      setConversationsPlacement: async () => undefined,
      restoreConversations: async () => undefined,
      restoreConversationsIf: async () => undefined,
      archiveProjectIfEmpty: async () => undefined,
      archiveConversationsIf: async () => 0,
    },
    projects: plugin.projects,
    views: { getAllViews: () => [view as unknown as ChatViewHost] },
  });
  Object.defineProperty(plugin, 'conversationLifecycle', { value: lifecycle, configurable: true });
  const navigation = new SessionNavigation({ plugin, view: view as unknown as ChatViewHost, getTabManager: () => manager });
  let wide = true;
  const surface = new SessionManagerSurface({
    plugin,
    navigation: {
      getConversationStatus: id => navigation.getConversationStatus(id),
      contentExists: path => navigation.contentExists(path),
      openConversation: id => manager.openConversation(id),
      startDraft: seed => manager.createNewConversation({ kind: 'replace', seed }),
    },
    getActiveTab: () => manager.getActiveTab(), isWide: () => wide, isSidebarShown: () => wide, onRefreshed: () => undefined,
    canCreateTab: () => manager.canCreateTab(), requestNew: () => { void manager.createTab(); },
    requestQuickChat: () => { throw new Error('Quick Chat is not modeled by this surface'); },
    notifyOtherViews: () => undefined,
  });
  const first = (await manager.createTab('conversation'))!;
  await waitFor(() => expect(first.hydrationState).toBe('ready'));
  first.controllers.drafts.restore('main', { content: 'Read the note' });
  const request = backend.nextRequest(() => true);
  const sending = first.controllers.inputController.sendMessage();
  await request;
  const native = backend.latest;
  const host = document.body.createDiv();
  surface.mountHistoryControl(host);
  const ui = within(host);
  try {
    // The active-mode archive action consumes real session status, not a supplied running flag.
    // Archive controls belong to the persistent sidebar; history's default action is Delete.
    const sidebar = document.body.createDiv();
    surface.mountSidebar(sidebar);
    surface.renderSidebar();
    const archive = within(sidebar).getByRole('button', { name: 'Cannot archive a running session' }) as HTMLButtonElement;
    expect(archive.disabled).toBe(true);
    expect(await axe(archive)).toHaveNoViolations();
    wide = false;
    surface.leaveWide();
    fireEvent.click(ui.getByRole('button', { name: 'Chat history' }));

    if (target === 'running') await manager.createTab('second');
    conversations.get('conversation')!.isArchived = true;
    conversations.get('third')!.isArchived = true;
    surface.invalidate();
    fireEvent.click(ui.getByRole('button', { name: t('chat.sessions.showArchive') }));
    const rowTitle = target === 'running' ? 'Conversation' : 'third';
    const row = ui.getByText(rowTitle, { exact: true }).closest<HTMLElement>('.claudian-history-item')!;
    const deleting = vi.spyOn(lifecycle, 'deleteArchived');
    fireEvent.click(within(row).getByRole('button', { name: 'Delete' }));
    expect(deleting.mock.calls.map(([ids]) => ids)).toEqual([[target === 'running' ? 'conversation' : 'third']]);
    await deleting.mock.results[0].value;
    expect(deletedIds).toEqual(target === 'idle' ? ['third'] : []);
    expect(native.cancelCalls).toBe(0);
  } finally {
    surface.dispose();
    native.complete();
    await sending;
    await manager.destroy();
  }
});

const reviewProfile = {
  name: 'Review', description: '', prompt: 'Review only', providerId: 'claude',
  model: 'claude-code/claude-sonnet-4-5', reasoning: 'low', permissionMode: 'manual',
};

async function captureCreation(plugin: Awaited<ReturnType<typeof setup>>['plugin'], tab: AssembledTabRuntime) {
  const create = vi.spyOn(plugin, 'createConversation').mockRejectedValueOnce(new Error('Stop before provider handoff'));
  tab.controllers.drafts.restore('main', { content: 'Start' });
  await expect(tab.controllers.inputController.sendMessage()).rejects.toThrow('Stop before provider handoff');
  expect(create).toHaveBeenCalledOnce();
  return create.mock.calls[0][0];
}

it.each(['claude', 'codex'])('repairs a retired %s profile using the selected Claude model and provider-scoped choices', async providerId => {
  const { manager, plugin } = await setup();
  try {
    plugin.settings.permissionMode = 'yolo';
    const profile = await plugin.profiles.save({ ...reviewProfile, providerId, model: 'retired' });
    await plugin.profiles.setPreference('newChatProfileId', profile.id);
    const tab = (await manager.createTab())!;
    const ui = within(tab.dom.inputComposerEl);
    fireEvent.click(ui.getByRole('button', { name: 'Model unavailable' }));
    const change = ui.queryByRole('button', { name: /^Change model/ });
    if (change) fireEvent.click(change);
    fireEvent.click(ui.getByRole('option', { name: /sonnet/i }));
    await waitFor(() => expect(tab.providerId).toBe('claude'));
    const [permissionMode, reasoning] = providerId === 'claude' ? ['manual', 'low'] : ['yolo', 'high'];
    const displayed = getSessionSettingsSnapshot(tab.session.runtime, plugin);
    const created = await captureCreation(plugin, tab);
    expect(created).toMatchObject({ profileId: profile.id, selectedPermissionMode: permissionMode, selectedReasoning: reasoning });
    expect(displayed).toMatchObject({ permissionMode, reasoning });
  } finally { await manager.destroy(); }
});

it('preserves a retired profile’s effort while its replacement discovers available levels', async () => {
  const { manager, plugin } = await setup();
  const entry = modelCatalogCases.find(candidate => candidate.id === 'opencode')!;
  const metadata = deferred();
  try {
    ProviderWorkspaceRegistry.register(entry.id, { initialize: async () => ({}) });
    await plugin.mutateSettings(settings => {
      entry.populate(settings);
      settings.providerConfigs.opencode!.preferredThinkingByModel = { 'anthropic/selected': 'high' };
    });
    const profile = await plugin.profiles.save({ ...reviewProfile, providerId: entry.id, model: 'retired', permissionMode: 'normal' });
    await plugin.profiles.setPreference('newChatProfileId', profile.id);
    const tab = (await manager.createTab())!;
    const prepare = vi.spyOn(ProviderRegistry.getChatUIConfig(entry.id), 'prepareModelMetadata').mockReturnValue(metadata.promise);
    const ui = within(tab.dom.inputComposerEl);
    fireEvent.click(ui.getByRole('button', { name: 'Model unavailable' }));
    fireEvent.click(ui.getByRole('button', { name: /^Change model/ }));
    fireEvent.click(ui.getByRole('tab', { name: /OpenCode/i }));
    fireEvent.click(ui.getByRole('option', { name: /Selected label/ }));
    await waitFor(() => expect(prepare).toHaveBeenCalled());
    await plugin.mutateSettings(settings => {
      settings.providerConfigs.opencode!.thinkingOptionsByModel = {
        'anthropic/selected': [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
      };
    });
    metadata.resolve();
    await ui.findByRole('button', { name: /Model:.*effort/i });
    expect(await captureCreation(plugin, tab)).toMatchObject({
      profileId: profile.id, selectedModel: entry.selected, selectedPermissionMode: 'normal', selectedReasoning: 'low',
    });
  } finally {
    metadata.resolve();
    await manager.destroy();
  }
});

it('restores local permissions and effort for a legacy blank tab without assigning a profile', async () => {
  const { manager, plugin } = await setup();
  try {
    plugin.settings.permissionMode = 'yolo';
    const profile = await plugin.profiles.save(reviewProfile);
    await plugin.profiles.setPreference('newChatProfileId', profile.id);
    await manager.restoreState({ activeTabId: 'old', openTabs: [
      { tabId: 'old', conversationId: null, providerId: 'claude', draftModel: reviewProfile.model },
    ] });
    const tab = manager.getActiveTab()!;
    await updateSessionProviderSettings(tab.session.runtime, plugin, { selectedReasoning: 'low', selectedPermissionMode: 'manual' });
    const saved = decodeTabWorkspaceViewState({ version: TAB_WORKSPACE_VIEW_STATE_VERSION, ...manager.getPersistedState() })!;
    await manager.createTab('conversation');
    await manager.closeTab(tab.id);
    await manager.restoreState(saved);
    const created = await captureCreation(plugin, manager.getActiveTab()!);
    expect(created).toMatchObject({ selectedReasoning: 'low', selectedPermissionMode: 'manual' });
    expect(created?.profileId).toBeUndefined();
    expect(plugin.settings).toMatchObject({ permissionMode: 'yolo', effortLevel: 'high' });
  } finally { await manager.destroy(); }
});

it('persists the whole wide draft under its retained narrow tab', async () => {
  const { manager, plugin } = await setup();
  try {
    const original = await plugin.profiles.save(reviewProfile);
    await plugin.profiles.setPreference('newChatProfileId', original.id);
    const tab = (await manager.createTab())!;
    await manager.viewerSlot.enter();
    const other = await plugin.profiles.save({
      ...reviewProfile, name: 'Writer', providerId: 'codex', model: 'openai-codex/gpt-5.5', permissionMode: 'normal',
    });
    const wide = manager.getActiveTab()!;
    expect(wide.session.runtime).toBe(tab.session.runtime);
    wide.session.runtime.selectDraftProfile(other);
    const saved = decodeTabWorkspaceViewState({ version: TAB_WORKSPACE_VIEW_STATE_VERSION, ...manager.getPersistedState() })!;
    expect(saved.openTabs.find(entry => entry.tabId === tab.id)).toMatchObject({
      providerId: other.providerId, draftModel: other.model,
      draftProfile: { id: other.id, reasoning: other.reasoning, permissionMode: other.permissionMode },
    });
    manager.beginShutdown();
    const snapshot = manager.getPersistedState();
    manager.sealShutdownSnapshot();
    wide.state.currentConversationId = 'created-after-seal';
    expect(wide.session.runtime.conversationId).toBe('created-after-seal');
    expect(manager.getPersistedState()).toEqual(snapshot);
  } finally { await manager.destroy(); }
});

it('keeps the draft unresolved while its profile has not synced', async () => {
  const { manager, plugin } = await setup();
  try {
    await plugin.mutateSettings(settings => { settings.newChatProfileId = 'pending'; });
    const tab = (await manager.createTab(null))!;
    manager.reconcileProviderAvailability();
    expect(tab.providerId).toBeNull();
    expect(tab.draftModel).toBeFalsy();
    const saved = decodeTabWorkspaceViewState({ version: TAB_WORKSPACE_VIEW_STATE_VERSION, ...manager.getPersistedState() })!;
    expect(saved.openTabs[0].draftProfile?.id).toBe('pending');
    await manager.createTab('conversation');
    await manager.closeTab(tab.id);
    await manager.restoreState(saved);
    expect(manager.getActiveTab()?.providerId).toBeNull();
    expect(manager.getActiveTab()?.draftModel).toBeFalsy();
    expect(manager.getActiveTab()?.controllers.conversationController.context.profileId).toBe('pending');
  } finally { await manager.destroy(); }
});

it('recovers the original profile of an unresolved draft after sync and restart', async () => {
  const { manager, plugin } = await setup();
  try {
    const profile = await plugin.profiles.save({ ...reviewProfile, model: 'offline' });
    await plugin.profiles.setPreference('newChatProfileId', profile.id);
    const tab = (await manager.createTab(null))!;
    expect(tab.providerId).toBeNull();
    manager.reconcileProviderAvailability();
    const saved = decodeTabWorkspaceViewState({ version: TAB_WORKSPACE_VIEW_STATE_VERSION, ...manager.getPersistedState() })!;
    expect(saved.openTabs[0].draftProfile?.id).toBe(profile.id);
    expect(saved.openTabs[0].providerId).toBeNull();
    await manager.createTab('conversation');
    await manager.closeTab(tab.id);
    expect(manager.getTab(tab.id)).toBeFalsy();
    await plugin.profiles.save({ ...reviewProfile, id: profile.id });
    const other = await plugin.profiles.save({ ...reviewProfile, name: 'Other' });
    await plugin.profiles.setPreference('newChatProfileId', other.id);
    expect(plugin.profiles.get(profile.id)?.model).toBe(reviewProfile.model);
    await manager.restoreState(saved);
    expect(manager.getActiveTab()?.id).toBe(tab.id);
    expect(manager.getActiveTab()?.controllers.conversationController.context.profileId).toBe(profile.id);
    expect(manager.getActiveTab()?.draftModel).toBe(reviewProfile.model);
    expect(manager.getActiveTab()?.providerId).toBe('claude');
  } finally { await manager.destroy(); }
});

it('keeps a profiled draft on its chosen model when the catalog changes', async () => {
  const { manager, plugin } = await setup();
  try {
    const profile = await plugin.profiles.save(reviewProfile);
    await plugin.profiles.setPreference('newChatProfileId', profile.id);
    const tab = (await manager.createTab(null))!;
    await plugin.mutateSettings(settings => {
      settings.providerConfigs.claude = claudeCatalogFixture(['claude-haiku-4-5']);
    });
    manager.reconcileProviderAvailability();
    expect(tab.draftModel).toBe(reviewProfile.model);
  } finally { await manager.destroy(); }
});

it('seeds the replacement for a deleted inactive chat with the new-chat profile', async () => {
  const { manager, plugin } = await setup();
  try {
    const profile = await plugin.profiles.save(reviewProfile);
    await plugin.profiles.setPreference('newChatProfileId', profile.id);
    await manager.restoreState({ activeTabId: 'a', openTabs: [
      { tabId: 'a', conversationId: 'conversation' }, { tabId: 'b', conversationId: 'second' },
    ] });
    expect(manager.getTab('b')).toBeFalsy();
    await manager.resetConversationTabs('second');
    await manager.switchToTab('b');
    expect(manager.getActiveTab()?.controllers.conversationController.context.profileId).toBe(profile.id);
  } finally { await manager.destroy(); }
});
