/** @vitest-environment jsdom */

import { EditorView } from '@codemirror/view';
import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { createHarness as createExecutionHarness } from '@test/helpers/ChatExecutionHarness';
import { holdResponse } from '@test/helpers/ConversationPorts';
import { holdAnimationFrames, nextAnimationFrame, useNextTaskAnimationFrames } from '@test/helpers/dom/animationFrames';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { registerChatTestProvider } from '@test/helpers/features/chat/ChatProviderFixture';
import { createClaudianView } from '@test/helpers/features/chat/ClaudianViewHarness';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { holdHistory } from '@test/helpers/features/chat/TabManagerIntegrationHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Menu, Notice, Platform, Scope, TFile, Vault } from 'obsidian';

import { ChatModelSelectionCoordinator } from '@/app/settings/ChatModelSelectionCoordinator';
import { ClaudianViews } from '@/composition/ClaudianViews';
import { BUILT_IN_COMMANDS } from '@/core/commands/builtInCommands';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { createClaudianAPI } from '@/features/chat/session-messaging/ClaudianAPI';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { TabManager } from '@/features/chat/tabs/TabManager';
import { ViewerSlot } from '@/features/chat/tabs/ViewerSlot';
import { createChatTabCommands } from '@/features/chat/workspace/ChatTabCommands';
import { SUPPORTED_LOCALES } from '@/i18n/constants';
import { setLocale, t } from '@/i18n/i18n';

beforeEach(() => {
  useNextTaskAnimationFrames();
  registerChatTestProvider('claude');
});

const { Scope: HostScope } = await vi.importActual<typeof import('@test/__mocks__/obsidian')>('obsidian');

const openedViews: Awaited<ReturnType<typeof createClaudianView>>[] = [];

async function createView(options: {
  width?: number;
  fixture?: Awaited<ReturnType<typeof createFeatureHostFixture>>;
  host?: Omit<NonNullable<NonNullable<Parameters<typeof createSessionBrowserHost>[0]>['host']>, 'fixture' | 'app'>;
} = {}) {
  const records = ['one', 'two'].map(id => conversationRecord(id));
  const { settings, ...overrides } = options.host ?? {};
  const fixture = options.fixture ?? await createFeatureHostFixture({ settings: { restoreTabsOnStartup: true, enableAutoTitleGeneration: false, ...settings } });
  // Composition publishes pooled session status to the view, as main.ts does.
  let publishStatus = (): void => undefined;
  const { plugin, pool } = await createSessionBrowserHost({ onSessionStatusChanged: () => publishStatus(), conversations: records.map(record => ({ ...record, messageCount: 0, preview: '' })), host: {
    fixture,
    chatModelSelection: new ChatModelSelectionCoordinator(fixture.coordinator),
    executionPersistence: createExecutionHarness().repository,
    getConversationById: async id => records.find(record => record.id === id) ?? null,
    getConversationMetadata: id => records.find(record => record.id === id) ?? null,
    getConversationSummary: id => records.find(record => record.id === id) ?? null,
    ensureConversationMetadataLoaded: async () => undefined,
    updateConversation: async (id, updates) => { Object.assign(records.find(record => record.id === id)!, updates); },
    registerZenModeSource: vi.fn(() => vi.fn()),
    ...overrides,
  } });
  const messaging = new SessionMessagingService({ getHost: () => plugin, getActiveConversationId: () => null, refreshModelControls: () => undefined });
  plugin.bindSessionTools = id => messaging.bindSessionTools(id);
  onTestFinished(() => messaging.dispose());
  const contentEl = document.body.createDiv();
  const resize = (width: number) => {
    const contentRect = new DOMRect(0, 0, width, 0);
    contentEl.getBoundingClientRect = () => contentRect;
    triggerResize(contentEl, { contentRect, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] });
  };
  contentEl.getBoundingClientRect = () => new DOMRect(0, 0, options.width ?? 400, 0);
  const view = await createClaudianView({ host: plugin, contentEl });
  publishStatus = () => view.notifySessionStatusChanged();
  view.load();
  openedViews.push(view);
  const saved: unknown[] = [];
  const { App: HostApp } = await vi.importActual<typeof import('../../../__mocks__/obsidian')>('obsidian');
  const app = plugin.app;
  if (!(app instanceof HostApp)) throw new Error('Expected the shared Obsidian App');
  const saveLayout = vi.spyOn(app.workspace, 'saveLayout');
  saveLayout.mockImplementation(async () => { saved.push(structuredClone(view.getState())); });
  await view.onOpen();
  const manager = view.getTabManager() as TabManager;
  expect(manager).toBeInstanceOf(TabManager);
  return { view, manager, plugin, pool, messaging, contentEl, resize, saveLayout, saved, records };
}

async function openView(options: Parameters<typeof createView>[0] = {}, state: unknown = {}) {
  const fixture = await createView(options);
  await fixture.view.setState(state, { history: false });
  return fixture;
}

function workspaceState(ids = ['restored-1', 'restored-2']) {
  return { tabWorkspace: { version: 1, activeTabId: ids.at(-1), openTabs: ids.map(tabId => ({ tabId, conversationId: null })) } };
}

/** Bounds a queued reopen that must not happen: it would start within this task's microtasks. */
const nextTask = () => new Promise<void>(resolve => { setTimeout(resolve, 0); });

/** Reopens queue behind earlier ones, so their navigation starts after the click or command returns. */
async function settledCall(spy: { mock: { results: { value: unknown }[] } }, index: number) {
  await waitFor(() => expect(spy.mock.results.length).toBeGreaterThan(index));
  await spy.mock.results[index].value;
}

afterEach(async () => {
  for (const view of openedViews.splice(0)) { await view.onClose(); view.unload(); }
  document.body.replaceChildren();
  vi.restoreAllMocks();
  setLocale('en');
});

describe('ClaudianView real tab lifecycle', () => {
  it('waits for Obsidian state delivery, then restores all identities before publishing the active composer', async () => {
    const { view, manager, contentEl } = await createView();
    expect(manager.getTabCount()).toBe(0);
    await view.setState(workspaceState(), { history: false });
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual(['restored-1', 'restored-2']);
    expect(manager.getActiveTab()?.id).toBe('restored-2');
    expect(view.getState()).toMatchObject(workspaceState());
    expect(contentEl.contains(manager.getActiveTab()!.dom.inputEl)).toBe(true);
    // Later host deliveries cannot replace already-admitted membership.
    await view.setState(workspaceState(['stale']), { history: false });
    expect(manager.getTabCount()).toBe(2);
  });

  it('restores the final working set and selection only once in a fresh leaf', async () => {
    const fixture = await createFeatureHostFixture({ settings: { restoreTabsOnStartup: true } });
    const original = await openView({ fixture }, {
      tabWorkspace: {
        version: 1,
        openTabs: [{ tabId: 'first', conversationId: 'one' }, { tabId: 'second', conversationId: 'two' }],
        activeTabId: 'second',
        expandedTitleTabIds: ['first'],
      },
    });
    await original.manager.switchToTab('first');
    await original.view.onClose();

    const ensureConversationMetadataLoaded = vi.fn(async () => undefined);
    const reopened = await createView({ fixture, host: { ensureConversationMetadataLoaded } });
    const leaves = [reopened.view.leaf];
    vi.mocked(fixture.host.app.workspace.getLeavesOfType).mockImplementation(type => type === 'claudian-view' ? leaves : []);
    await reopened.view.setState({}, { history: false });
    expect(reopened.manager.getTabIdentities().map(tab => tab.id)).toEqual(['first', 'second']);
    expect(reopened.manager.getActiveTab()?.conversationId).toBe('one');
    expect(reopened.view.getState()).toMatchObject({ tabWorkspace: { expandedTitleTabIds: ['first'] } });
    expect(ensureConversationMetadataLoaded).toHaveBeenCalledWith(['one', 'two']);

    // A leaf lost without a close callback must not resurrect an already restored snapshot.
    leaves.length = 0;
    const fresh = await openView({ fixture });
    expect(fresh.manager.getTabCount()).toBe(1);
    expect(fresh.manager.getActiveTab()?.conversationId).toBeNull();
  });

  it('skips the closed workspace while another Claudian leaf is open', async () => {
    const fixture = await createFeatureHostFixture({ settings: { restoreTabsOnStartup: true } });
    const existing = await openView({ fixture });
    const closed = await openView({ fixture }, workspaceState());
    await closed.view.onClose();

    const other = await createView({ fixture });
    vi.mocked(fixture.host.app.workspace.getLeavesOfType).mockImplementation(type =>
      type === 'claudian-view' ? [existing.view.leaf, other.view.leaf] : []);
    await other.view.setState({}, { history: false });
    expect(other.manager.getTabCount()).toBe(1);
  });

  async function closeWorkspace() {
    const fixture = await createFeatureHostFixture({ settings: { restoreTabsOnStartup: true } });
    const { view } = await openView({ fixture }, workspaceState());
    await view.onClose();
    return fixture;
  }

  it('prefers a delivered workspace over the closed workspace', async () => {
    const fixture = await closeWorkspace();
    const { manager } = await openView({ fixture }, workspaceState(['delivered']));
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual(['delivered']);
  });

  it('ignores and clears the closed workspace when restoration is disabled', async () => {
    const fixture = await closeWorkspace();
    await fixture.coordinator.mutate(settings => { settings.restoreTabsOnStartup = false; });
    const disabled = await openView({ fixture });
    expect(disabled.manager.getTabCount()).toBe(1);
    await disabled.view.startNewConversation();
    await disabled.view.onClose();

    await fixture.coordinator.mutate(settings => { settings.restoreTabsOnStartup = true; });
    const enabled = await openView({ fixture });
    expect(enabled.manager.getTabCount()).toBe(1);
  });

  it('keeps restored tab displays and shows titles only on tabs opened while titles are on by default', async () => {
    const fixture = await createFeatureHostFixture({ settings: { restoreTabsOnStartup: true, enableAutoTitleGeneration: false, showTabTitlesByDefault: true } });
    const { view, manager, contentEl } = await openView({ fixture }, {
      tabWorkspace: { ...workspaceState(['a', 'b', 'c']).tabWorkspace, expandedTitleTabIds: ['a', 'b'] },
    });
    const badges = () => within(contentEl.querySelector<HTMLElement>('.claudian-tab-badges')!).getAllByRole('button').map(badge => badge.textContent);
    await waitFor(() => expect(badges()).toEqual(['New Chat', 'New Chat', '3']));

    await view.startNewConversation();
    const createdId = manager.getActiveTabId()!;
    await waitFor(() => expect(badges()).toEqual(['New Chat', 'New Chat', '3', 'New Chat']));
    expect(view.getState()).toMatchObject({ tabWorkspace: { expandedTitleTabIds: ['a', 'b', createdId] } });

    await fixture.coordinator.mutate(draft => { draft.showTabTitlesByDefault = false; });
    await view.startNewConversation();
    await waitFor(() => expect(badges()).toEqual(['New Chat', 'New Chat', '3', 'New Chat', '5']));
    expect(manager.getTabCount()).toBe(5);
  });

  it('shows the title on the first tab of an empty workspace when titles are on by default', async () => {
    const fixture = await createFeatureHostFixture({ settings: { restoreTabsOnStartup: true, enableAutoTitleGeneration: false, showTabTitlesByDefault: true } });
    const { view, contentEl } = await openView({ fixture });
    await view.startNewConversation();
    const badges = () => within(contentEl.querySelector<HTMLElement>('.claudian-tab-badges')!).getAllByRole('button').map(badge => badge.textContent);
    await waitFor(() => expect(badges()).toEqual(['New Chat', 'New Chat']));
  });

  it('abandons deferred metadata restoration when the view closes', async () => {
    const metadata = deferred<void>();
    const entered = deferred<void>();
    const unregister = vi.fn();
    const { view, manager, plugin } = await createView({ host: {
      ensureConversationMetadataLoaded: () => { entered.resolve(); return metadata.promise; },
      registerZenModeSource: () => unregister,
    } });
    const restoring = view.setState({ tabWorkspace: { version: 1, activeTabId: 'bound', openTabs: [{ tabId: 'bound', conversationId: 'one' }] } }, { history: false });
    await entered.promise;
    const draft = view.openDraft({ text: 'cancelled' });
    const closing = view.onClose();
    await expect(draft).rejects.toThrow('Chat tabs are unavailable');
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(manager.canCreateTab()).toBe(false);
    expect(vi.mocked(plugin.app.vault.offref).mock.calls.map(([ref]) => (ref as unknown as { name: string }).name)).toEqual(expect.arrayContaining(['create', 'delete', 'rename']));
    metadata.resolve();
    await Promise.all([restoring, closing]);
    expect(manager.getTabCount()).toBe(0);
    expect(view.getTabManager()).toBeNull();
    expect(view.getZenPresentation()).toBeNull();
  });

  it('shares one shutdown drain and snapshots an identity created by admitted work before flushing', async () => {
    const { view, manager, saved, saveLayout } = await openView();
    const tab = manager.getActiveTab()!;
    const started = deferred<void>();
    const release = deferred<void>();
    const turn = tab.session.runtime.turns.run(async () => {
      started.resolve();
      await release.promise;
      tab.session.runtime.setConversationId('one');
    });
    await started.promise;
    const first = view.prepareForPluginUnload();
    const second = view.prepareForPluginUnload();
    expect(manager.canCreateTab()).toBe(false);
    expect(saved).toEqual([]);
    release.resolve();
    await Promise.all([turn, first, second]);
    expect(saved).toEqual([{ tabWorkspace: expect.objectContaining({ openTabs: [expect.objectContaining({ tabId: tab.id, conversationId: 'one' })] }) }]);
    expect(saveLayout).toHaveBeenCalledTimes(1);
  });

  it('keeps the final identity visible while the host save blocks teardown', async () => {
    const { view, manager, saveLayout } = await openView({}, workspaceState());
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const entered = deferred<void>();
    const save = deferred<void>();
    saveLayout.mockImplementation(() => { entered.resolve(); return save.promise; });
    const final = view.getState();
    const duringRemoval: unknown[] = [];
    const tabRoot = manager.getActiveTab()!.dom.contentEl;
    const remove = tabRoot.remove.bind(tabRoot);
    vi.spyOn(tabRoot, 'remove').mockImplementation(() => { duringRemoval.push(view.getState()); remove(); });
    let prepared = false;
    const preparing = view.prepareForPluginUnload().then(() => { prepared = true; });
    let closed = false;
    const closing = view.onClose().then(() => { closed = true; });
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(prepared).toBe(false);
      expect(closed).toBe(false);
      expect(view.getState()).toEqual(final);
      expect(manager.canCreateTab()).toBe(false);
      expect(manager.getTabCount()).toBe(2);
    } finally {
      save.resolve();
      await Promise.all([preparing, closing]);
    }
    expect(manager.getTabCount()).toBe(0);
    expect(view.getTabManager()).toBeNull();
    expect(view.scope).toBeNull();
    expect(view.getState()).toEqual(final);
    expect(duringRemoval).toEqual([final]);
  });

  it('reopens wide only after the closing snapshot and keeps the new lifecycle after old cleanup', async () => {
    const { view, manager, saveLayout, resize } = await openView({}, workspaceState());
    const entered = deferred<void>();
    const save = deferred<void>();
    saveLayout.mockImplementationOnce(() => { entered.resolve(); return save.promise; });
    const persistence = view['tabWorkspace'].currentPersistence;
    const closing = view.onClose();
    await entered.promise;
    resize(640);
    const opening = view.onOpen();
    expect(view.getTabManager()).toBe(manager);
    save.resolve();
    await Promise.all([closing, opening]);
    const reopened = view.getTabManager() as TabManager;
    expect(reopened).not.toBe(manager);
    expect(reopened.getTabIdentities().map(tab => tab.id)).toEqual(expect.arrayContaining(['restored-1', 'restored-2']));
    expect(reopened.getTabCount()).toBe(3);
    expect(reopened.getActiveTab()!.conversationId).toBeNull();
    expect(view['tabWorkspace'].currentPersistence).toBe(persistence);
    expect(view.scope).toBeInstanceOf(Scope);
    expect(view['tabBar']).not.toBeNull();
    expect(view['releaseMentionCacheEvents']).toEqual(expect.any(Function));
    expect(view.getState()).toMatchObject({ tabWorkspace: { openTabs: expect.arrayContaining(workspaceState().tabWorkspace.openTabs) } });
    // Reused persistence must remain writable after the old close finalizer runs.
    await reopened.createTab();
    await view.prepareForPluginUnload();
    expect(saveLayout).toHaveBeenCalledTimes(2);
  });

  it('waits for admitted identity settlement before reopening, even with startup restoration disabled', async () => {
    const { view, manager } = await openView({ host: { settings: { restoreTabsOnStartup: false } } });
    const tab = manager.getActiveTab()!;
    const started = deferred<void>();
    const release = deferred<void>();
    const turning = tab.session.runtime.turns.run(async () => {
      started.resolve();
      await release.promise;
      tab.session.runtime.setConversationId('one');
    });
    await started.promise;
    const closing = view.onClose();
    const opening = view.onOpen();
    expect(view.getTabManager()).toBe(manager);
    expect(manager.canCreateTab()).toBe(false);
    release.resolve();
    await Promise.all([turning, closing, opening]);
    const restored = view.getTabManager() as TabManager;
    expect(restored).not.toBe(manager);
    expect(restored.getTabIdentities()).toEqual(expect.arrayContaining([expect.objectContaining({ id: tab.id, conversationId: 'one' })]));
    expect(view.getState()).toMatchObject({ tabWorkspace: { openTabs: expect.arrayContaining([expect.objectContaining({ tabId: tab.id, conversationId: 'one' })]) } });
  });

  it('still releases view and manager resources when the layout save fails', async () => {
    const { view, manager, saveLayout, plugin } = await openView();
    saveLayout.mockRejectedValue(new Error('disk full'));
    await expect(view.onClose()).resolves.toBeUndefined();
    expect(manager.getTabCount()).toBe(0);
    expect(view.getTabManager()).toBeNull();
    expect(view.scope).toBeNull();
    expect(vi.mocked(plugin.app.vault.offref).mock.calls.map(([ref]) => (ref as unknown as { name: string }).name)).toEqual(expect.arrayContaining(['create', 'delete', 'rename']));
  });
});

describe('ClaudianView provider and presentation wiring', () => {
  it('refreshes changed-provider controls and every blank tab, then refreshes all providers on a global change', async () => {
    registerChatTestProvider('codex');
    registerChatTestProvider('grok');
    const { view, manager, records } = await openView({ host: { settings: { providerConfigs: { codex: { enabled: true }, grok: { enabled: true } } } } });
    records[0].providerId = 'codex';
    records[1].providerId = 'grok';
    const codex = (await manager.createTab('one'))!;
    const grok = (await manager.createTab('two'))!;
    const blank = (await manager.createTab(null, undefined, { providerId: 'grok' }))!;
    const refreshCodex = vi.spyOn(codex, 'refreshProviderControls');
    const refreshGrok = vi.spyOn(grok, 'refreshProviderControls');
    const refreshBlank = vi.spyOn(blank, 'refreshProviderControls');
    view.refreshModelSelector('codex');
    expect(refreshCodex).toHaveBeenCalledTimes(1);
    expect(refreshGrok).not.toHaveBeenCalled();
    expect(refreshBlank).toHaveBeenCalledTimes(1);
    view.refreshModelSelector();
    expect(refreshGrok).toHaveBeenCalledTimes(1);
  });

  it('moves the composer and chip placement with the real compact/wide transition and keeps the sidebar after the chat panel', async () => {
    const { view, manager, contentEl, resize } = await openView();
    const tab = manager.getActiveTab()!;
    const chip = vi.spyOn(tab.controllers.sideChatController, 'setCollapsedHost');
    view['presentation'].update();
    const slot = contentEl.querySelector('.claudian-side-chat-chip-slot');
    expect(chip).toHaveBeenLastCalledWith(slot);
    expect(contentEl.querySelector('.claudian-active-input-slot')?.contains(tab.dom.inputComposerEl)).toBe(true);
    const panels = [...contentEl.children];
    expect(panels.map(element => element.className)).toEqual(['claudian-chat-panel', 'claudian-session-resizer', 'claudian-session-edge', 'claudian-session-sidebar']);
    expect(panels[1].getAttribute('role')).toBe('separator');
    expect(panels[3].querySelectorAll('.claudian-session-surface')).toHaveLength(1);
    const enter = vi.spyOn(manager.viewerSlot, 'enter');
    resize(640);
    await enter.mock.results[0].value;
    expect(chip).toHaveBeenLastCalledWith(null);
    const release = vi.spyOn(manager.viewerSlot, 'release');
    resize(400);
    await release.mock.results[0].value;
    await Promise.resolve();
    const active = manager.getActiveTab()!;
    expect(contentEl.querySelector('.claudian-active-input-slot')?.contains(active.dom.inputComposerEl)).toBe(true);
  });

  it('leaves the note focused when a blank chat widens and returns to compact', async () => {
    const { manager, resize } = await openView();
    const editor = document.body.createEl('textarea');
    editor.focus();
    const enter = vi.spyOn(manager.viewerSlot, 'enter');
    const release = vi.spyOn(manager.viewerSlot, 'release');
    resize(640);
    await enter.mock.results[0].value;
    expect(manager.getActiveTab()?.lifecycleState).toBe('provisional');
    expect(document.activeElement === editor).toBe(true);
    resize(400);
    await release.mock.results[0].value;
    expect(manager.getActiveTab()?.lifecycleState).toBe('open');
    expect(document.activeElement === editor).toBe(true);
  });

  it.each([
    { id: null, anchor: 1, head: 3 },
    { id: 'one', anchor: 3, head: 1 },
  ])('keeps focus and selection direction when replacing the composer for $id on resize', async ({ id, anchor, head }) => {
    const { view, manager, contentEl, resize } = await openView();
    if (id) await view.openSession(id);
    const textbox = () => within(contentEl).getByRole('textbox', { name: 'Message' });
    const tab = manager.getActiveTab()!;
    tab.controllers.drafts.restore('main', { content: 'hello' });
    textbox().focus();
    EditorView.findFromDOM(textbox())!.dispatch({ selection: { anchor, head } });
    const enter = vi.spyOn(manager.viewerSlot, 'enter');
    const release = vi.spyOn(manager.viewerSlot, 'release');
    for (const [width, transition] of [[640, enter], [400, release]] as const) {
      resize(width);
      await transition.mock.results[0].value;
      const current = manager.getActiveTab()!;
      expect(current.conversationId).toBe(id);
      expect(current.lifecycleState).toBe(width === 640 ? 'provisional' : 'open');
      expect(document.activeElement).toBe(textbox());
      expect(current.dom.inputEl.value).toBe('hello');
      expect(EditorView.findFromDOM(textbox())!.state.selection.main).toMatchObject({ anchor, head });
    }
    expect(manager.getActiveTabId()).toBe(tab.id);
  });

  it.each(['New', 'New session in Work'])('keeps focus moved to another sidebar row before %s refreshes', async action => {
    const projects = createProjectsFake([projectRecord({ id: 'work', name: 'Work' })]);
    const { view, manager, contentEl } = await openView({ width: 640, host: { projects } });
    if (action !== 'New') await view.openSession('one');
    await nextAnimationFrame();
    const frames = holdAnimationFrames();
    const controls = within(contentEl);
    const start = controls.getByRole('button', { name: action });
    const create = vi.spyOn(manager, 'createNewConversation');
    start.focus();
    fireEvent.click(start);
    await settledCall(create, 0);
    expect(manager.getActiveTab()?.composer.isFocused()).toBe(true);

    const other = controls.getByRole('button', { name: /^two/ });
    other.focus();
    frames.release();
    expect(document.activeElement === controls.getByRole('button', { name: /^two/ })).toBe(true);
    expect(controls.getByRole('button', { name: /^one/ })).toBeTruthy();
  });

  it('uses the viewer for session picks and New only while wide', async () => {
    const enter = vi.spyOn(ViewerSlot.prototype, 'enter');
    const { manager, view, resize, contentEl } = await openView({ width: 640 });
    // Cold restoration enters the real viewer once; the view must not enter it a second time.
    expect(enter).toHaveBeenCalledTimes(1);
    await view.openSession('two');
    expect(manager.getActiveTab()).toMatchObject({ conversationId: 'two', lifecycleState: 'provisional' });
    const start = within(contentEl).getByRole('button', { name: 'New' });
    start.focus();
    const create = vi.spyOn(manager, 'createNewConversation');
    fireEvent.keyDown(start, { key: 'Enter' });
    await settledCall(create, 0);
    expect(manager.getActiveTab()).toMatchObject({ conversationId: null, lifecycleState: 'provisional' });
    expect(manager.getActiveTab()?.composer.isFocused()).toBe(true);
    const release = vi.spyOn(manager.viewerSlot, 'release');
    resize(400);
    await release.mock.results[0].value;
    await Promise.resolve();
    expect(contentEl.classList.contains('claudian-wide-session-layout')).toBe(false);
    const id = manager.getActiveTabId();
    await view.openSession('one');
    expect(manager.getActiveTab()).toMatchObject({ id, conversationId: 'one', lifecycleState: 'open' });
    resize(640);
    expect(enter).toHaveBeenCalledTimes(2);
    await enter.mock.results[1].value;
  });

  function createZenSlots() {
    return {
      historyEl: document.body.createDiv(), composerEl: document.body.createDiv(),
      sideChatChipEl: document.body.createDiv(), sessionsEl: document.body.createDiv(),
    };
  }

  it.each([400, 640])('keeps the session picked in zen active when the sidebar reopens at width %i', async width => {
    const { manager, contentEl, view } = await openView({ width });
    const tabs = manager.getTabCount();
    const slots = createZenSlots();
    const release = view.attachZenPresentation(slots);
    try {
      const picker = within(slots.sessionsEl);
      const button = picker.getByRole('button', { name: 'Chat history' });
      fireEvent.click(button);
      fireEvent.click(picker.getByText('two'));
      await waitFor(() => expect(button.getAttribute('aria-expanded')).toBe('false'));

      const active = manager.getActiveTab()!;
      expect(active.conversationId).toBe('two');
      expect(slots.composerEl.contains(active.dom.inputComposerEl)).toBe(true);
      expect(slots.historyEl.contains(active.dom.messagesWrapperEl)).toBe(true);
      // The current compact tab or wide preview takes the selection in place.
      expect(active.lifecycleState).toBe(width === 640 ? 'provisional' : 'open');
      expect(manager.getTabCount()).toBe(tabs);
    } finally {
      release();
    }
    const shown = manager.getActiveTab()!;
    expect(shown.conversationId).toBe('two');
    expect(contentEl.querySelector('.claudian-active-input-slot')?.contains(shown.dom.inputComposerEl)).toBe(true);
    expect(shown.dom.contentEl.contains(shown.dom.messagesWrapperEl)).toBe(true);
  });

  it.each([400, 640])('replaces the chat zen shows with a new one in place at width %i', async width => {
    const { manager, view } = await openView({ width });
    await view.openSession('one');
    const tabs = manager.getTabCount();
    const slots = createZenSlots();
    const release = view.attachZenPresentation(slots);
    try {
      view.startZenConversation();
      await waitFor(() => expect(manager.getActiveTab()!.conversationId).toBeNull());

      await waitFor(() => expect(slots.composerEl.contains(document.activeElement)).toBe(true));
      // Zen has no tab bar, so an extra tab would be out of reach. The wide preview it replaces closes last.
      await waitFor(() => expect(manager.getTabCount()).toBe(tabs));
      expect(manager.getActiveTab()!.lifecycleState).toBe(width === 640 ? 'provisional' : 'open');
    } finally {
      release();
    }
  });

  const surfaces = [
    ['sidebar', 400], ['zen', 400],
    ['sidebar', 640], ['zen', 640],
  ] as const;

  it.each(surfaces)('focuses a project draft from the %s at width %i', async (location, width) => {
    const projects = createProjectsFake([projectRecord({ id: 'work', name: 'Work' })]);
    const { manager, view, contentEl } = await openView({ width, host: { projects } });
    await view.openSession('one');
    const slots = location === 'zen' ? createZenSlots() : null;
    const release = slots && view.attachZenPresentation(slots);
    try {
      const controls = within(slots?.sessionsEl ?? contentEl);
      const history = slots || width === 400 ? controls.getByRole('button', { name: 'Chat history' }) : null;
      if (history) fireEvent.click(history);
      const start = await controls.findByRole('button', { name: 'New session in Work' });
      start.focus();
      const navigation = vi.spyOn(manager, 'createNewConversation');
      fireEvent.click(start);
      await settledCall(navigation, 0);
      if (history) await controls.findByRole('button', { name: 'Chat history', expanded: false });
      expect(manager.getActiveTab()?.controllers.conversationController.context.projectId).toBe('work');
      const textbox = within(slots?.composerEl ?? contentEl).getByRole('textbox', { name: 'Message' });
      expect(document.activeElement === textbox).toBe(true);
      expect(await axe(textbox)).toHaveNoViolations();
    } finally {
      release?.();
    }
  });

  async function submitCommand(manager: TabManager, textbox: HTMLElement, command: string) {
    const source = manager.getActiveTab()!;
    textbox.focus();
    source.dom.inputEl.value = command;
    const send = vi.spyOn(source.controllers.inputController, 'sendMessage');
    fireEvent.keyDown(textbox, { key: 'Enter' });
    await send.mock.results[0].value;
  }

  describe.each([['/new', null], ['/sessions', 'one']] as const)('after %s', (command, destination) => {
    it.each(surfaces)('keeps focus in the %s composer at width %i', async (location, width) => {
      const { manager, view, contentEl } = await openView({ width });
      await view.openSession('two');
      const slots = location === 'zen' ? createZenSlots() : null;
      const release = slots && view.attachZenPresentation(slots);
      try {
        const surface = within(slots?.composerEl ?? contentEl);
        const textbox = () => surface.getByRole('textbox', { name: 'Message' });
        expect(manager.getActiveTab()?.conversationId).toBe('two');
        await submitCommand(manager, textbox(), command);
        if (command === '/sessions') {
          surface.getByRole('option', { name: /^one/, selected: true });
          const opened = vi.spyOn(manager, 'openConversation');
          fireEvent.keyDown(textbox(), { key: 'Enter' });
          await settledCall(opened, 0);
        }
        expect(manager.getActiveTab()?.conversationId).toBe(destination);
        expect(document.activeElement).toBe(textbox());
        expect(await axe(textbox())).toHaveNoViolations();
      } finally {
        release?.();
      }
    });
  });

  it.each([400, 640])('respects a move to the note while /sessions loads at width %i', async width => {
    const { manager, view, contentEl, plugin } = await openView({ width });
    await view.openSession('two');
    const history = holdHistory(plugin, 'one');
    const editor = document.body.createEl('textarea');
    const textbox = () => within(contentEl).getByRole('textbox', { name: 'Message' });
    await submitCommand(manager, textbox(), '/sessions');
    const opened = vi.spyOn(manager, 'openConversation');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await history.started;
    editor.focus();
    history.release();
    await settledCall(opened, 0);
    expect(manager.getActiveTab()?.conversationId).toBe('one');
    expect(document.activeElement === editor).toBe(true);
  });

  it('notifies other open views when the real session publishes work or attention changes', async () => {
    const { view, manager, plugin } = await openView();
    const other = await createClaudianView({ host: plugin });
    other.load();
    openedViews.push(other);
    const notify = vi.spyOn(other, 'notifySessionStatusChanged');
    plugin.getAllViews = () => [view, other];
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    expect(notify).toHaveBeenCalled();
    await release();
    notify.mockClear();
    tab.session.runtime.attention.markReviewRequired('completed');
    expect(notify).toHaveBeenCalled();
  });
});

describe('ClaudianView session status in the open history', () => {
  it('marks a session running in place, keeping the other rows', async () => {
    const { manager, contentEl } = await openView();
    await manager.openConversation('one');
    fireEvent.click(within(contentEl).getByRole('button', { name: 'Chat history' }));
    const row = (id: string) => contentEl.querySelector<HTMLElement>(`.claudian-history-menu [data-conversation-id="${id}"]`);
    const other = row('two');
    expect(other).not.toBeNull();
    expect(within(row('one')!).queryByText('Running in tab 1')).toBeNull();

    const release = holdResponse(manager.getActiveTab()!.session.runtime.turns);
    await waitFor(() => expect(within(row('one')!).getByText('Running in tab 1')).toBeDefined());
    expect(row('two')).toBe(other);
    await release();
  });
  it('marks a session running without a tab in the wide sidebar in place, keeping the other rows', async () => {
    const { pool, contentEl } = await openView({ width: 640 });
    const row = (id: string) => contentEl.querySelector<HTMLElement>(`.claudian-session-sidebar [data-conversation-id="${id}"]`);
    await waitFor(() => expect(row('two')).not.toBeNull());
    // Barrier for the sidebar's pending frame, so only the status change can re-present the row.
    await nextAnimationFrame();
    const other = row('one');
    expect(other).not.toBeNull();
    expect(row('two')!.getAttribute('data-running')).toBe('false');

    const { attachment } = pool.acquire({ conversationId: 'two', providerId: 'claude', draftModel: null }, { reveal: vi.fn() });
    const release = holdResponse(attachment.runtime.turns);
    await waitFor(() => expect(row('two')!.getAttribute('data-running')).toBe('true'));
    expect(row('one')).toBe(other);
    await release();
    pool.release(attachment);
  });
});

describe('ClaudianView hidden session sidebar', () => {
  const toggleCommand = (view: Awaited<ReturnType<typeof createClaudianView>>) => createChatTabCommands({
    workspace: { getLeavesOfType: () => [] },
    views: { getView: () => view, activateView: vi.fn() },
  }).find(command => command.id === 'toggle-session-sidebar')!;

  it('hides from the command without touching the draft, saves it with the view and restores it', async () => {
    const { view, manager, contentEl } = await openView({ width: 640 });
    const tab = manager.getActiveTab()!;
    tab.composer.appendText('unsent');
    expect(view.getState()).not.toHaveProperty('sessionSidebarHidden');
    const save = vi.mocked(view.app.workspace.requestSaveLayout);
    save.mockClear();

    toggleCommand(view).checkCallback!(false);

    expect(within(contentEl).getByRole('button', { name: 'Pin sidebar' })).toBeDefined();
    expect(manager.getActiveTab()).toBe(tab);
    expect(tab.dom.inputEl.value).toBe('unsent');
    expect(save).toHaveBeenCalled();
    const saved = structuredClone(view.getState());

    const restored = await openView({ width: 640 }, saved);
    expect(within(restored.contentEl).getByRole('button', { name: 'Pin sidebar' })).toBeDefined();
    fireEvent.click(within(restored.contentEl).getByRole('button', { name: 'Show sessions' }));
    fireEvent.click(within(restored.contentEl).getByRole('button', { name: 'Pin sidebar' }));
    expect(within(restored.contentEl).getByRole('button', { name: 'Hide sidebar' })).toBeDefined();
    expect(restored.view.getState()).not.toHaveProperty('sessionSidebarHidden');
  });

  it('offers the command only where the sidebar can be seen', async () => {
    const { view, resize } = await openView({ width: 640 });
    const isOffered = () => toggleCommand(view).checkCallback!(true);
    expect(isOffered()).toBe(true);

    const slot = () => document.body.createDiv();
    const release = view.attachZenPresentation({
      sessionsEl: slot(), historyEl: slot(), composerEl: slot(), sideChatChipEl: slot(),
    });
    expect(isOffered()).toBe(false);
    release();
    expect(isOffered()).toBe(true);

    resize(400);
    await waitFor(() => expect(isOffered()).toBe(false));
  });

  it('opens Claudian settings from the sidebar footer, without tooltips on the footer buttons', async () => {
    const openSettings = vi.fn();
    const { contentEl } = await openView({ width: 640, host: { openSettings } });
    const buttons = ['Hide sidebar', 'Claudian settings'].map(name => within(contentEl).getByRole('button', { name }));

    fireEvent.click(buttons[1]);

    expect(openSettings).toHaveBeenCalledExactlyOnceWith();
    // Obsidian shows an aria-label as a tooltip.
    expect(buttons.map(button => button.closest('[aria-label]'))).toEqual([null, null]);
    expect(await axe(buttons[0].parentElement!)).toHaveNoViolations();
  });

  it('lists sessions only while shown, and Escape closes the popup before it can stop the turn', async () => {
    const { view, manager, contentEl } = await openView({ width: 640 });
    const row = () => contentEl.querySelector('.claudian-session-sidebar [data-conversation-id="two"]');
    await waitFor(() => expect(row()).not.toBeNull());
    toggleCommand(view).checkCallback!(false);
    const stale = row();
    view.notifyConversationListChanged();
    await nextAnimationFrame();
    expect(row()).toBe(stale);

    fireEvent.click(within(contentEl).getByRole('button', { name: 'Show sessions' }));
    expect(row()).not.toBe(stale);

    const release = holdResponse(manager.getActiveTab()!.session.runtime.turns);
    view.app.keymap.pushScope(view.scope!);
    fireEvent.keyDown(contentEl, { key: 'Escape' });
    view.app.keymap.popScope(view.scope!);
    expect(within(contentEl).getByRole('button', { name: 'Show sessions' }).getAttribute('aria-expanded')).toBe('false');
    expect(manager.getActiveTab()!.session.runtime.turns.cancelRequested).toBe(false);
    await release();
  });

  it('marks the edge when another session needs attention, but not for the one on show', async () => {
    const { view, manager, pool, contentEl } = await openView({ width: 640 });
    await manager.viewerSlot.show('one');
    toggleCommand(view).checkCallback!(false);
    manager.getActiveTab()!.session.runtime.attention.markReviewRequired('error');
    await nextAnimationFrame();
    expect(within(contentEl).getByRole('button', { name: 'Show sessions' })).toBeDefined();

    const { attachment } = pool.acquire({ conversationId: 'two', providerId: 'claude', draftModel: null }, { reveal: vi.fn() });
    attachment.runtime.attention.markReviewRequired('completed');
    await waitFor(() => expect(
      within(contentEl).getByRole('button', { name: 'Show sessions, finished, ready to review' }),
    ).toBeDefined());
    pool.release(attachment);
  });
});

describe('ClaudianView linked sessions in the background-task pill', () => {
  it('follows a created session that has no tab as it is listed, works and ends', async () => {
    const { view, manager, plugin, pool, contentEl } = await openView();
    await manager.openConversation('one');
    const pill = () => contentEl.querySelector('.claudian-background-tasks-pill')?.textContent;
    expect(pill()).toBeUndefined();

    const child = conversationRecord('child', { origin: { kind: 'session-tool', conversationId: 'one' } });
    vi.spyOn(plugin, 'getConversationList').mockReturnValue(
      [conversationRecord('one'), child].map(record => ({ ...record, messageCount: 0, preview: '' })),
    );
    view.notifyConversationListChanged();
    expect(pill()).toBe('Agents (1)');

    const release = holdResponse(pool.ensure({ conversationId: 'child', providerId: 'claude', draftModel: null }).turns);
    expect(pill()).toBe('1 Running');
    await release();
    expect(pill()).toBe('Agents (1)');
  });
});

describe('ClaudianView note history', () => {
  async function setup() {
    const fixture = await openView();
    const { plugin, contentEl, records } = fixture;
    records[0] = conversationRecord('one', { linkedContentPath: 'A/Study.md' });
    records[1] = conversationRecord('two', { linkedContentPath: 'A/Study.md', lastActivityAt: records[0].lastActivityAt + 1 });
    const list = () => records.map(record => ({ ...record, messageCount: 0, preview: '' }));
    vi.spyOn(plugin, 'getConversationList').mockImplementation(list);
    const active = vi.spyOn(plugin.app.workspace, 'getActiveFile');
    function open(path: string) {
      const file = Object.assign(new TFile(), { path, extension: 'md', name: 'Study.md', basename: 'Study' });
      active.mockReturnValue(file);
      plugin.app.workspace.trigger('file-open', file);
    }
    open('A/Study.md');
    const controls = within(contentEl);
    const follow = controls.getByRole('button', { name: 'Follow active note', pressed: false });
    return { ...fixture, open, follow, controls };
  }

  it('resumes the latest conversation, lists closed ones and returns to regular navigation', async () => {
    const { manager, controls, follow, open } = await setup();
    expect(manager.getActiveTab()!.conversationId).toBeNull();
    fireEvent.click(follow);
    const group = await controls.findByRole('group', { name: 'Note conversations' });
    const history = within(group);
    await waitFor(() => expect(manager.getActiveTab()!.conversationId).toBe('two'));
    expect(history.getAllByRole('button').map(button => button.textContent)).toEqual(['two', 'one']);
    expect(manager.getTabCount()).toBe(1);
    expect(await axe(follow)).toHaveNoViolations();
    expect(await axe(group)).toHaveNoViolations();
    fireEvent.click(history.getByRole('button', { name: 'one' }));
    await waitFor(() => expect(manager.getActiveTab()!.conversationId).toBe('one'));
    open('B/Study.md');
    await waitFor(() => expect(manager.getActiveTab()!.conversationId).toBeNull());
    expect(manager.getActiveTab()!.ui.linkedContentController.getSnapshot().path).toBe('B/Study.md');
    expect(manager.getTabCount()).toBe(1);
    open('A/Study.md');
    await waitFor(() => expect(manager.getActiveTab()!.conversationId).toBe('two'));
    fireEvent.click(follow);
    open('B/Study.md');
    await nextTask();
    expect(manager.getActiveTab()!.conversationId).toBe('two');
    expect(controls.queryByRole('group', { name: 'Note conversations' })).toBeNull();
  });

  it('includes archived history without selecting it, and reuses an existing tab', async () => {
    const { manager, controls, follow, records } = await setup();
    records[1].isArchived = true;
    await manager.openConversation('one');
    const original = manager.getActiveTab();
    await manager.createTab();
    fireEvent.click(follow);
    await waitFor(() => expect(manager.getActiveTab()).toBe(original));
    expect(manager.getTabCount()).toBe(2);
    const history = within(controls.getByRole('group', { name: 'Note conversations' }));
    expect(history.getByRole('button', { name: 'Archived · two' })).toBeTruthy();
    expect(await history.findByRole('button', { name: 'one', current: true })).toBeTruthy();
  });

  it('drops a pending history load when the user changes notes', async () => {
    const { plugin, follow, open, manager } = await setup();
    const requests = vi.spyOn(manager, 'followNote');
    const history = holdHistory(plugin, 'two');
    fireEvent.click(follow);
    await history.started;
    open('B/Study.md');
    history.release();
    await settledCall(requests, 1);
    expect(manager.getActiveTab()!.conversationId).toBeNull();
    expect(manager.getActiveTab()!.ui.linkedContentController.getSnapshot().path).toBe('B/Study.md');
  });

  it('keeps a running response in place while browsing another note', async () => {
    const { manager, follow, open } = await setup();
    fireEvent.click(follow);
    await waitFor(() => expect(manager.getActiveTab()!.conversationId).toBe('two'));
    const tab = manager.getActiveTab()!;
    const requests = vi.spyOn(manager, 'followNote');
    const release = holdResponse(tab.session.runtime.turns);
    try {
      open('B/Study.md');
      await settledCall(requests, 0);
      expect(manager.getActiveTab()).toBe(tab);
      expect(tab.state.isStreaming).toBe(true);
      expect(tab.session.runtime.turns.cancelRequested).toBe(false);
    } finally {
      await release();
    }
  });

  it('leaves an unsent draft and its original link intact across note switches', async () => {
    const { manager, follow, open, plugin } = await setup();
    open('B/Study.md');
    fireEvent.click(follow);
    const tab = manager.getActiveTab()!;
    tab.controllers.drafts.restore('main', { content: 'unfinished' });
    const requests = vi.spyOn(manager, 'followNote');
    open('A/Study.md');
    plugin.app.metadataCache.trigger('resolved');
    await settledCall(requests, 0);
    expect(manager.getActiveTab()).toBe(tab);
    expect(tab.controllers.drafts.capture('main').content).toBe('unfinished');
    expect(tab.ui.linkedContentController.getSnapshot().path).toBe('B/Study.md');
  });
});

describe('ClaudianView tab controls and layout', () => {
  it.each(['en', 'zh-CN'] as const)('uses native %s navigation buttons, creates and focuses a real tab, and opens history', async locale => {
    setLocale('en');
    const englishNewTab = t('chat.tabNavigation.newTab');
    setLocale(locale);
    const newTabName = t('chat.tabNavigation.newTab');
    const newConversationName = t('chat.tabNavigation.newConversation');
    expect(newTabName !== englishNewTab).toBe(locale !== 'en');
    const { view, manager, contentEl } = await openView({ host: { settings: { locale } } });
    await manager.openConversation('one');
    const first = manager.getActiveTab()!;
    expect(first.conversationId).toBe('one');
    const controls = within(contentEl);
    const newTab = controls.getByRole('button', { name: newTabName });
    const newConversation = controls.getByRole('button', { name: newConversationName });
    const history = controls.getByRole('button', { name: 'Chat history' });
    for (const button of [newTab, newConversation, history]) expect(button.getAttribute('type')).toBe('button');
    const created = vi.spyOn(manager, 'createTab');
    fireEvent.click(newTab);
    const tab = await created.mock.results[0].value;
    expect(manager.getTabCount()).toBe(2);
    expect(manager.getActiveTab()).toBe(tab);
    expect(tab.dom.inputEl.contains(document.activeElement) || document.activeElement === tab.dom.inputEl).toBe(true);
    expect(manager.getTab(first.id)?.conversationId).toBe('one');
    await manager.openConversation('two');
    expect(manager.getActiveTab()).toMatchObject({ id: tab.id, conversationId: 'two' });
    const replacement = vi.spyOn(manager, 'createNewConversation');
    newConversation.focus();
    fireEvent.click(newConversation);
    await replacement.mock.results[0].value;
    expect(manager.getActiveTab()).toMatchObject({ id: tab.id, conversationId: null });
    expect(manager.getActiveTab()!.composer.isFocused()).toBe(true);
    expect(manager.getTab(first.id)?.conversationId).toBe('one');
    fireEvent.click(history);
    expect(contentEl.querySelector('.claudian-history-menu')?.classList.contains('visible')).toBe(true);
    const navRow = contentEl.querySelector('.claudian-view-input-nav-row');
    expect(navRow?.contains(newTab)).toBe(true);
    expect(view.getSharedSelectionFocusScopeEls!()).toEqual([navRow, history.closest('.claudian-history-container')]);
  });

  it.each(['en', 'zh-CN'] as const)('runs the %s palette commands through the real compact navigation and persists a rename', async locale => {
    setLocale('en');
    const englishCommandNames = [
      t('chat.tabNavigation.commandNew'),
      t('chat.tabNavigation.commandReplace'),
      t('chat.tabNavigation.commandClose'),
      t('chat.tabNavigation.commandRename'),
      t('chat.tabNavigation.commandReopen'),
      t('chat.tabNavigation.commandToggleSidebar'),
    ];
    setLocale(locale);
    const inputName = t('chat.tabNavigation.tabName');
    const commandNames = [
      t('chat.tabNavigation.commandNew'),
      t('chat.tabNavigation.commandReplace'),
      t('chat.tabNavigation.commandClose'),
      t('chat.tabNavigation.commandRename'),
      t('chat.tabNavigation.commandReopen'),
      t('chat.tabNavigation.commandToggleSidebar'),
    ];
    expect(commandNames.some((commandName, index) => commandName !== englishCommandNames[index])).toBe(locale !== 'en');
    const { view, manager, contentEl, records } = await openView({ host: { settings: { locale } } }, workspaceState());
    records[0].title = 'Archive';
    await manager.openConversation('one');
    expect(manager.getTabCount()).toBe(2);
    const active = manager.getActiveTab()!;
    expect(active).toMatchObject({ id: 'restored-2', conversationId: 'one' });
    const commands = () => createChatTabCommands({
      workspace: { getLeavesOfType: () => [] },
      views: { getView: () => view, activateView: vi.fn() },
    });
    const [create, replace, close, rename, reopen, toggleSidebar] = commands();
    expect([create.id, replace.id, close.id, rename.id, reopen.id, toggleSidebar.id]).toEqual([
      'new-tab', 'new-session', 'close-current-tab', 'rename-current-tab', 'reopen-closed-tab', 'toggle-session-sidebar',
    ]);
    expect([create.name, replace.name, close.name, rename.name, reopen.name, toggleSidebar.name]).toEqual(commandNames);
    const before = structuredClone(view.getState());
    const start = vi.spyOn(view, 'startNewConversation');
    const replacement = vi.spyOn(manager, 'createNewConversation');
    const closed = vi.spyOn(manager, 'closeTab');
    const controls = within(contentEl);
    await controls.findByRole('button', { name: /^Archive/ });
    for (const command of [create, replace, close, rename]) expect(command.checkCallback!(true)).toBe(true);
    expect(view.getState()).toEqual(before);
    expect(start).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect(controls.queryByRole('textbox', { name: inputName })).toBeNull();

    expect(rename.checkCallback!(false)).toBe(true);
    const input = controls.getByRole<HTMLInputElement>('textbox', { name: inputName });
    expect(input.placeholder).toBe('Archive');
    expect(input.value).toBe('');
    fireEvent.input(input, { target: { value: '  Archive / 研究  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(controls.queryByRole('textbox', { name: inputName })).toBeNull();
    expect(manager.getTabBarItems().find(tab => tab.id === active.id)).toMatchObject({ title: 'Archive', label: 'Archive / 研究' });
    expect(view.getState()).toMatchObject({ tabWorkspace: {
      activeTabId: active.id,
      openTabs: expect.arrayContaining([{ tabId: active.id, conversationId: 'one', label: 'Archive / 研究' }]),
    } });

    const editor = document.body.createEl('textarea');
    editor.focus();
    expect(replace.checkCallback!(false)).toBe(true);
    await replacement.mock.results[0].value;
    expect(document.activeElement).toBe(editor);
    expect(manager.getActiveTab()).toMatchObject({ id: active.id, conversationId: null });
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual(['restored-1', active.id]);

    await manager.openConversation('two');
    expect(manager.getActiveTab()).toMatchObject({ id: active.id, conversationId: 'two' });
    expect(create.checkCallback!(false)).toBe(true);
    await start.mock.results[0].value;
    const created = manager.getActiveTab()!;
    expect(created.id).not.toBe(active.id);
    expect(created.conversationId).toBeNull();
    expect(manager.getTabCount()).toBe(3);
    expect(manager.getTab(active.id)?.conversationId).toBe('two');
    expect(created.dom.inputEl.contains(document.activeElement) || document.activeElement === created.dom.inputEl).toBe(true);
    expect(close.checkCallback!(false)).toBe(true);
    await closed.mock.results[0].value;
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual(['restored-1', active.id]);
    expect(manager.getActiveTabId()).toBe(active.id);

    await manager.closeTab('restored-1');
    expect(rename.checkCallback!(true)).toBe(false);
    expect(contentEl.querySelector('.claudian-tab-bar-container')?.classList.contains('claudian-hidden')).toBe(true);
    setLocale('en');
    expect(commands().map(command => command.name)).toEqual(englishCommandNames);
  });

  it.each([
    [400, 'en'],
    [640, 'en'],
    [640, 'zh-CN'],
  ] as const)('starts %s px %s New through the correct owner', async (width, locale) => {
    setLocale('en');
    const englishName = t('chat.tabNavigation.commandNew');
    setLocale(locale);
    const name = t('chat.tabNavigation.commandNew');
    expect(name !== englishName).toBe(locale !== 'en');
    const { view, manager, contentEl } = await openView({ width, host: { settings: { locale } } });
    await view.openSession('two');
    expect(manager.getActiveTab()?.conversationId).toBe('two');
    const compactIds = () => manager.getTabIdentities().filter(tab => tab.lifecycleState === 'open').map(tab => tab.id);
    const before = compactIds();
    const draft = vi.spyOn(manager.viewerSlot, 'startDraft');
    const createTab = vi.spyOn(manager, 'createTab');
    const start = vi.spyOn(view, 'startNewConversation');
    const [create, ...otherCommands] = createChatTabCommands({
      workspace: { getLeavesOfType: () => [] },
      views: { getView: () => view, activateView: vi.fn() },
    });
    expect(create.name).toBe(name);
    expect(create.checkCallback!(true)).toBe(true);
    expect(otherCommands.map(command => command.checkCallback!(true))).toEqual(width === 640 ? [false, false, false, false, true] : [true, true, false, false, false]);
    expect(start).not.toHaveBeenCalled();
    expect(create.checkCallback!(false)).toBe(true);
    await start.mock.results[0].value;
    expect(draft).toHaveBeenCalledTimes(width === 640 ? 1 : 0);
    expect(createTab).toHaveBeenCalledTimes(width === 640 ? 0 : 1);
    const active = manager.getActiveTab()!;
    expect(active.conversationId).toBeNull();
    expect(contentEl.contains(active.dom.inputEl)).toBe(true);
    expect(view.getCompactTabManager()).toBe(width === 640 ? null : manager);
    expect(compactIds()).toEqual(width === 640 ? before : [...before, active.id]);
  });

  it.each(SUPPORTED_LOCALES.map(locale => locale.code))('names the %s Undo control with its visible text', locale => {
    setLocale(locale);
    expect(t('chat.tabNavigation.undoCloseName', { title: 'Spec' })).toContain(t('chat.tabNavigation.undoClose'));
  });

  it('offers Undo only for user-closed saved tabs and reveals a reopened conversation instead of duplicating it', async () => {
    const { view, manager, contentEl } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    await view.startNewConversation();
    const blankId = manager.getActiveTabId()!;
    const [first, second] = manager.getTabIdentities();
    manager.setTabLabel(second.id, 'Spec');
    const controls = within(contentEl);
    const undoName = t('chat.tabNavigation.undoCloseName', { title: 'Spec' });
    const middleClick = (name: RegExp) => fireEvent(controls.getByRole('button', { name }), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    const closed = vi.spyOn(manager, 'closeTab');

    // A blank draft has nothing to reopen.
    await controls.findByRole('button', { name: /^New Chat/ });
    middleClick(/^New Chat/);
    await closed.mock.results[0].value;
    expect(manager.getTab(blankId)).toBeNull();
    const anyUndo = (name: string) => name.startsWith(t('chat.tabNavigation.undoCloseName', { title: '' }));
    expect(controls.queryByRole('button', { name: anyUndo })).toBeNull();

    await controls.findByRole('button', { name: /^Spec \(two\)/ });
    middleClick(/^Spec \(two\)/);
    await closed.mock.results[1].value;
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([first.id]);
    const undo = controls.getByRole('button', { name: undoName });
    expect(controls.getByRole('button', { name: anyUndo })).toBe(undo);
    expect(undo.getAttribute('type')).toBe('button');
    expect(undo.textContent).toBe(t('chat.tabNavigation.undoClose'));
    expect(await axe(undo)).toHaveNoViolations();

    await manager.openConversation('two', { preferNewTab: true });
    await manager.openConversation('one');
    const opened = vi.spyOn(manager, 'openConversation');
    await manager.createTab(null, undefined, { activate: true });
    fireEvent.click(undo);
    await settledCall(opened, 0);
    await waitFor(() => expect(controls.queryByRole('button', { name: undoName })).toBeNull());
    // The conversation reopened elsewhere is revealed, not duplicated.
    expect(manager.getTabIdentities().filter(tab => tab.conversationId === 'two')).toHaveLength(1);
    expect(manager.getActiveTab()?.conversationId).toBe('two');
  });

  it('reopens a closed tab at its old index, restores its label, and reuses the blank replacement of a last tab', async () => {
    const { view, manager, contentEl } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    await view.startNewConversation();
    const [first, second, third] = manager.getTabIdentities();
    manager.setTabLabel(second.id, 'Spec');
    await manager.switchToTab(second.id);
    const controls = within(contentEl);
    const undoName = t('chat.tabNavigation.undoCloseName', { title: 'Spec' });
    const [, , close] = createChatTabCommands({
      workspace: { getLeavesOfType: () => [] },
      views: { getView: () => view, activateView: vi.fn() },
    });
    const closed = vi.spyOn(manager, 'closeTab');
    expect(close.checkCallback!(false)).toBe(true);
    await closed.mock.results[0].value;
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([first.id, third.id]);

    const opened = vi.spyOn(manager, 'openConversation');
    fireEvent.click(await controls.findByRole('button', { name: undoName }));
    await settledCall(opened, 0);
    await waitFor(() => expect(controls.queryByRole('button', { name: undoName })).toBeNull());
    const identities = manager.getTabIdentities();
    expect(identities.map(tab => tab.conversationId)).toEqual(['one', 'two', null]);
    expect(identities[1]).toMatchObject({ label: 'Spec' });
    expect(manager.getActiveTab()?.conversationId).toBe('two');

    // Programmatic closes offer nothing, and a blank tab the user already had is kept, not filled.
    const anyUndo = (name: string) => name.startsWith(t('chat.tabNavigation.undoCloseName', { title: '' }));
    await manager.closeTab(identities[0].id);
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual(['two', null]);
    expect(controls.queryByRole('button', { name: anyUndo })).toBeNull();
    await manager.switchToTab(identities[1].id);
    closed.mockClear();
    expect(close.checkCallback!(false)).toBe(true);
    await closed.mock.results[0].value;
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual([null]);
    opened.mockClear();
    fireEvent.click(await controls.findByRole('button', { name: undoName }));
    await settledCall(opened, 0);
    expect(manager.getTabIdentities()).toEqual([
      expect.objectContaining({ conversationId: 'two', label: 'Spec' }),
      expect.objectContaining({ id: identities[2].id, conversationId: null }),
    ]);

    // Closing the last saved tab leaves a blank draft; Undo fills it instead of adding a second tab.
    await manager.closeTab(manager.getTabIdentities()[1].id);
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual(['two']);
    closed.mockClear();
    expect(close.checkCallback!(false)).toBe(true);
    await closed.mock.results[0].value;
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual([null]);
    opened.mockClear();
    fireEvent.click(await controls.findByRole('button', { name: undoName }));
    await settledCall(opened, 0);
    expect(manager.getTabIdentities()).toEqual([expect.objectContaining({ conversationId: 'two', label: 'Spec' })]);

    // A replacement the user has typed in keeps its draft; Undo adds the tab beside it.
    closed.mockClear();
    expect(close.checkCallback!(false)).toBe(true);
    await closed.mock.results[0].value;
    const typed = manager.getActiveTab()!;
    fireEvent.input(typed.dom.inputEl);
    opened.mockClear();
    fireEvent.click(await controls.findByRole('button', { name: undoName }));
    await settledCall(opened, 0);
    expect(manager.getTabIdentities()).toEqual([
      expect.objectContaining({ conversationId: 'two', label: 'Spec' }),
      expect.objectContaining({ id: typed.id, conversationId: null }),
    ]);
  });

  it('creates, names, folds and closes a tab group from the bar, and Undo brings the group back', async () => {
    const { view, manager, contentEl } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    await view.startNewConversation();
    const [first, second] = manager.getTabIdentities();
    const bar = within(contentEl.querySelector<HTMLElement>('.claudian-tab-badges')!);
    const choose = async (control: RegExp, title: string) => {
      fireEvent.contextMenu(await bar.findByRole('button', { name: control }));
      const { items } = (Menu as unknown as { instances: Array<{ items: Array<{ title: string; clickHandler: () => void }> }> }).instances.at(-1)!;
      items.find(entry => entry.title === title)!.clickHandler();
    };

    // The new group opens for naming at once, without waiting for the next bar refresh.
    await choose(/\(two\)|^two/, t('chat.tabNavigation.newGroup'));
    const input = bar.getByRole<HTMLInputElement>('textbox', { name: t('chat.tabNavigation.groupName') });
    expect(document.activeElement).toBe(input);
    fireEvent.input(input, { target: { value: 'Research' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(manager.getTabGroup(second.id)).toMatchObject({ name: 'Research' });

    await manager.switchToTab(second.id);
    fireEvent.click(await bar.findByRole('button', { name: /^Research/ }));
    await waitFor(() => expect(bar.getAllByRole('button')).toHaveLength(3));
    expect(view.getState()).toMatchObject({ tabWorkspace: { tabGroups: [{ name: 'Research', collapsed: true }] } });
    // Renaming the current tab unfolds the group that hides it.
    expect(view.renameActiveTab()).toBe(true);
    fireEvent.keyDown(bar.getByRole('textbox', { name: t('chat.tabNavigation.tabName') }), { key: 'Escape' });

    const closed = vi.spyOn(manager, 'closeTab');
    await choose(/^Research/, t('chat.tabNavigation.closeGroup'));
    await waitFor(() => expect(closed).toHaveBeenCalledOnce());
    await closed.mock.results[0].value;
    await waitFor(() => expect(bar.queryByRole('button', { name: /^Research/ })).toBeNull());
    const opened = vi.spyOn(manager, 'openConversation');
    view.reopenClosedTab();
    await settledCall(opened, 0);
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual(['one', 'two', null]);
    expect(manager.getTabGroup(manager.getTabIdentities()[1].id)).toMatchObject({ name: 'Research' });
    expect(manager.getTabGroup(first.id)).toBeNull();
  });

  it('closes every tab of a group, leaving the last blank draft open outside it', async () => {
    const { view, manager, contentEl } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    await view.startNewConversation();
    const [first, second, blank] = manager.getTabIdentities();
    manager.createTabGroup(first.id);
    for (const { id } of [second, blank]) manager.moveTab(id, null, manager.getTabGroup(first.id));
    const bar = within(contentEl.querySelector<HTMLElement>('.claudian-tab-badges')!);
    const groupName = new RegExp(`^${t('chat.tabNavigation.defaultGroupName')}`);

    fireEvent.contextMenu(await bar.findByRole('button', { name: groupName }));
    const { items } = (Menu as unknown as { instances: Array<{ items: Array<{ title: string; clickHandler: () => void }> }> }).instances.at(-1)!;
    items.find(entry => entry.title === t('chat.tabNavigation.closeGroup'))!.clickHandler();

    await waitFor(() => expect(bar.queryByRole('button', { name: groupName })).toBeNull());
    expect(bar.getAllByRole('button')).toHaveLength(1);
    expect(manager.getTabIdentities().map(tab => tab.id)).toEqual([blank.id]);
  });

  it('shows a tab reopened into a folded group, whether or not the group outlived the close', async () => {
    const { view, manager } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    const [first, second] = manager.getTabIdentities();
    const groupId = manager.createTabGroup(second.id)!;
    const closed = vi.spyOn(manager, 'closeTab');
    const opened = vi.spyOn(manager, 'openConversation');
    const reopenFromFold = async () => {
      manager.updateTabGroup(groupId, { collapsed: true });
      closed.mockClear();
      opened.mockClear();
      view.closeActiveTab();
      await closed.mock.results[0].value;
      await waitFor(() => expect(view.canReopenClosedTab()).toBe(true));
      view.reopenClosedTab();
      await settledCall(opened, 0);
      return manager.getTabBarItems().find(item => item.isActive);
    };

    expect(await reopenFromFold()).toMatchObject({ title: 'two', group: { id: groupId, collapsed: false } });
    // The group now keeps a member while its current tab closes, and is folded again before Undo.
    manager.moveTab(first.id, null, manager.getTabGroup(manager.getActiveTabId()!));
    closed.mockClear();
    opened.mockClear();
    view.closeActiveTab();
    await closed.mock.results[0].value;
    await waitFor(() => expect(view.canReopenClosedTab()).toBe(true));
    manager.updateTabGroup(groupId, { collapsed: true });
    view.reopenClosedTab();
    await settledCall(opened, 0);
    expect(manager.getTabBarItems().find(item => item.isActive)).toMatchObject({ title: 'two', group: { id: groupId, collapsed: false } });

    // As the only tab, it refills the blank draft that replaced it and brings the group back with it.
    await manager.closeTab(first.id);
    expect(await reopenFromFold()).toMatchObject({ title: 'two', group: { id: groupId, collapsed: false } });
    expect(manager.getTabCount()).toBe(1);
  });

  it('puts a reopened tab back before its history loads, so a move made meanwhile stands', async () => {
    const { view, manager, plugin } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    const [first, second] = manager.getTabIdentities();
    const research = manager.createTabGroup(first.id)!;
    const code = manager.createTabGroup(second.id)!;
    manager.moveTabGroup(code, first.id);
    const closed = vi.spyOn(manager, 'closeTab');
    const opened = vi.spyOn(manager, 'openConversation');
    const layout = () => manager.getTabBarItems().map(item => [item.title, item.group?.id]);

    view.closeActiveTab();
    await closed.mock.results[0].value;
    await waitFor(() => expect(view.canReopenClosedTab()).toBe(true));
    const history = holdHistory(plugin, 'two');
    view.reopenClosedTab();
    await history.started;
    expect(layout()).toEqual([['two', code], ['one', research]]);
    manager.moveTab(manager.getActiveTabId()!, null, manager.getTabGroup(first.id));
    history.release();
    await settledCall(opened, 0);
    expect(layout()).toEqual([['one', research], ['two', research]]);
  });

  it('reopens recent closes newest first from the command, sharing the history with the pill', async () => {
    const { view, manager, contentEl, records } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    await view.startNewConversation();
    const controls = within(contentEl);
    const reopen = createChatTabCommands({
      workspace: { getLeavesOfType: () => [] },
      views: { getView: () => view, activateView: vi.fn() },
    }).find(command => command.id === 'reopen-closed-tab')!;
    expect(reopen.name).toBe(t('chat.tabNavigation.commandReopen'));
    expect(reopen.checkCallback!(true)).toBe(false);

    const closed = vi.spyOn(manager, 'closeTab');
    const closeByBadge = async (title: string) => {
      closed.mockClear();
      fireEvent(await controls.findByRole('button', { name: new RegExp(`^${title},`) }), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
      await closed.mock.results[0].value;
    };
    await closeByBadge('two');
    await closeByBadge('one');
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual([null]);
    const undoOne = t('chat.tabNavigation.undoCloseName', { title: 'one' });
    expect(controls.getByRole('button', { name: undoOne })).toBeTruthy();

    const opened = vi.spyOn(manager, 'openConversation');
    expect(reopen.checkCallback!(true)).toBe(true);
    expect(reopen.checkCallback!(false)).toBe(true);
    await settledCall(opened, 0);
    // Reopening the pill's close through the command retires the pill.
    expect(controls.queryByRole('button', { name: undoOne })).toBeNull();
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual(['one', null]);
    expect(reopen.checkCallback!(false)).toBe(true);
    await settledCall(opened, 1);
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual(['one', 'two', null]);
    expect(reopen.checkCallback!(true)).toBe(false);

    // The pill consumes its close too; a deleted conversation is skipped and leaves nothing to reopen.
    await closeByBadge('two');
    await closeByBadge('one');
    fireEvent.click(controls.getByRole('button', { name: undoOne }));
    await settledCall(opened, 2);
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual(['one', null]);
    records.splice(records.findIndex(record => record.id === 'two'), 1);
    expect(reopen.checkCallback!(true)).toBe(false);

    // Undo for a conversation deleted meanwhile does nothing rather than reopening an older close.
    records.push(conversationRecord('two'));
    await closeByBadge('one');
    records.splice(records.findIndex(record => record.id === 'one'), 1);
    opened.mockClear();
    fireEvent.click(controls.getByRole('button', { name: undoOne }));
    expect(controls.queryByRole('button', { name: undoOne })).toBeNull();
    await nextTask();
    expect(opened).not.toHaveBeenCalled();
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual([null]);
    expect(reopen.checkCallback!(true)).toBe(true);

    // An archived conversation needs restoring from History first; neither control reopens it.
    const two = records.find(record => record.id === 'two')!;
    two.isArchived = true;
    expect(reopen.checkCallback!(true)).toBe(false);
    two.isArchived = false;
    await manager.openConversation('two', { preferNewTab: true });
    await closeByBadge('two');
    two.isArchived = true;
    opened.mockClear();
    fireEvent.click(controls.getByRole('button', { name: t('chat.tabNavigation.undoCloseName', { title: 'two' }) }));
    await nextTask();
    expect(opened).not.toHaveBeenCalled();
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual([null]);
  });

  it('reopens every close when the command runs again while the previous reopen still loads', async () => {
    let gate: ReturnType<typeof deferred<void>> | null = null;
    const loads: string[] = [];
    const { view, manager, contentEl, records } = await openView({ host: {
      getConversationById: async id => {
        loads.push(id);
        if (id === 'two' && gate) await gate.promise;
        return records.find(record => record.id === id) ?? null;
      },
    } });
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    await view.startNewConversation();
    const controls = within(contentEl);
    const reopen = createChatTabCommands({
      workspace: { getLeavesOfType: () => [] },
      views: { getView: () => view, activateView: vi.fn() },
    }).find(command => command.id === 'reopen-closed-tab')!;
    const closed = vi.spyOn(manager, 'closeTab');
    for (const title of ['one', 'two']) {
      closed.mockClear();
      fireEvent(await controls.findByRole('button', { name: new RegExp(`^${title},`) }), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
      await closed.mock.results[0].value;
    }
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual([null]);

    gate = deferred<void>();
    loads.length = 0;
    const opened = vi.spyOn(manager, 'openConversation');
    expect(reopen.checkCallback!(false)).toBe(true);
    await waitFor(() => expect(loads).toContain('two'));
    expect(reopen.checkCallback!(false)).toBe(true);
    gate.resolve();
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
    await Promise.all(opened.mock.results.map(result => result.value));
    expect(manager.getTabIdentities().map(tab => tab.conversationId)).toEqual(['one', 'two', null]);
    expect(reopen.checkCallback!(true)).toBe(false);
  });

  it('restores the reopened tab when the user switches tabs while it loads', async () => {
    let gate: ReturnType<typeof deferred<void>> | null = null;
    const loads: string[] = [];
    const { view, manager, contentEl, records } = await openView({ host: {
      getConversationById: async id => {
        loads.push(id);
        if (id === 'two' && gate) await gate.promise;
        return records.find(record => record.id === id) ?? null;
      },
    } });
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    await view.startNewConversation();
    const [first, second] = manager.getTabIdentities();
    manager.setTabLabel(second.id, 'Spec');
    await manager.switchToTab(second.id);
    const controls = within(contentEl);
    const [, , close] = createChatTabCommands({
      workspace: { getLeavesOfType: () => [] },
      views: { getView: () => view, activateView: vi.fn() },
    });
    const closed = vi.spyOn(manager, 'closeTab');
    expect(close.checkCallback!(false)).toBe(true);
    await closed.mock.results[0].value;

    gate = deferred<void>();
    loads.length = 0;
    const opened = vi.spyOn(manager, 'openConversation');
    fireEvent.click(controls.getByRole('button', { name: t('chat.tabNavigation.undoCloseName', { title: 'Spec' }) }));
    await waitFor(() => expect(loads).toContain('two'));
    const switched = manager.switchToTab(first.id);
    gate.resolve();
    await switched;
    await settledCall(opened, 0);
    const identities = manager.getTabIdentities();
    expect(identities.map(tab => tab.conversationId)).toEqual(['one', 'two', null]);
    expect(identities[1]).toMatchObject({ label: 'Spec' });
    expect(manager.getActiveTabId()).toBe(first.id);
  });

  it('hides Undo after its timeout, pausing while the pointer or focus is on it', async () => {
    const { view, manager, contentEl } = await openView();
    await manager.openConversation('one');
    await manager.openConversation('two', { preferNewTab: true });
    const controls = within(contentEl);
    const undoName = t('chat.tabNavigation.undoCloseName', { title: 'two' });
    const [, , close] = createChatTabCommands({
      workspace: { getLeavesOfType: () => [] },
      views: { getView: () => view, activateView: vi.fn() },
    });
    const closed = vi.spyOn(manager, 'closeTab');
    expect(close.checkCallback!(false)).toBe(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    await closed.mock.results[0].value;
    const undo = controls.getByRole('button', { name: undoName });
    vi.advanceTimersByTime(5_000);
    fireEvent.pointerEnter(undo);
    vi.advanceTimersByTime(20_000);
    expect(controls.getByRole('button', { name: undoName })).toBe(undo);
    fireEvent.pointerLeave(undo);
    fireEvent.focusIn(undo);
    vi.advanceTimersByTime(20_000);
    expect(controls.getByRole('button', { name: undoName })).toBe(undo);
    fireEvent.focusOut(undo);
    vi.advanceTimersByTime(2_999);
    expect(controls.getByRole('button', { name: undoName })).toBe(undo);
    vi.advanceTimersByTime(1);
    expect(controls.queryByRole('button', { name: undoName })).toBeNull();
  });

  it('reports the localized switch failure and keeps the previous tab when its restored peer cannot be loaded', async () => {
    setLocale('en');
    const englishSwitchFailed = t('chat.tabNavigation.switchFailed');
    setLocale('zh-CN');
    const switchFailed = t('chat.tabNavigation.switchFailed');
    expect(switchFailed).not.toBe(englishSwitchFailed);
    const record = conversationRecord('one');
    let lookupFailed = false;
    const getConversationMetadata = vi.fn((id: string) => {
      if (lookupFailed && id === 'one') throw new Error('Conversation cache unavailable');
      return id === 'one' ? record : null;
    });
    const { tabWorkspace } = workspaceState();
    const { view, manager, contentEl } = await openView({ host: {
      settings: { locale: 'zh-CN' }, getConversationMetadata,
    } }, { tabWorkspace: { ...tabWorkspace, openTabs: [
      { tabId: 'restored-1', conversationId: 'one' },
      { tabId: 'restored-2', conversationId: null },
    ] } });
    const previous = manager.getActiveTab()!;
    const before = structuredClone(view.getState());
    expect(previous.id).toBe('restored-2');
    expect(manager.getTab('restored-1')).toBeNull();
    const target = await within(contentEl).findByRole('button', { name: /^one[,，]/ });
    getConversationMetadata.mockClear();
    vi.mocked(Notice).mockClear();
    lookupFailed = true;
    fireEvent.click(target);
    await waitFor(() => expect(Notice).toHaveBeenCalledExactlyOnceWith(switchFailed));
    expect(getConversationMetadata).toHaveBeenCalledWith('one');
    expect(manager.getActiveTab()).toBe(previous);
    expect(view.getState()).toEqual(before);
    lookupFailed = false;
    fireEvent.click(target);
    await waitFor(() => expect(manager.getActiveTab()).toMatchObject({ id: 'restored-1', conversationId: 'one' }));
  });

  it('keeps compact controls hidden until real viewer cleanup completes, and closes search immediately', async () => {
    const { view, manager, contentEl, resize } = await openView();
    fireEvent.click(within(contentEl).getByRole('button', { name: 'Chat history' }));
    const historyMenu = contentEl.querySelector('.claudian-history-menu')!;
    expect(historyMenu.classList.contains('visible')).toBe(true);
    const enter = vi.spyOn(manager.viewerSlot, 'enter');
    resize(640);
    await enter.mock.results[0].value;
    expect(contentEl.classList.contains('claudian-wide-session-layout')).toBe(true);
    expect(historyMenu.classList.contains('visible')).toBe(false);
    fireEvent.click(contentEl.querySelector<HTMLElement>('.claudian-session-search-control')!);
    expect(contentEl.querySelector('.claudian-session-sidebar .claudian-session-search-input')).not.toBeNull();
    const released = vi.spyOn(manager.viewerSlot, 'release');
    resize(400);
    expect(contentEl.querySelector('.claudian-session-sidebar .claudian-session-search-input')).toBeNull();
    expect(contentEl.classList.contains('claudian-wide-session-layout')).toBe(true);
    await released.mock.results[0].value;
    // The layout's continuation follows the owner's fulfilled release promise.
    await Promise.resolve();
    expect(contentEl.classList.contains('claudian-wide-session-layout')).toBe(false);
    expect(view.getCompactTabManager()).toBe(manager);
  });

  it('routes active-file and metadata changes only to the active real Linked content owner', async () => {
    const { manager, plugin } = await openView();
    const inactive = manager.getActiveTab()!;
    const active = (await manager.createTab())!;
    const inactiveFile = vi.spyOn(inactive.linkedContent, 'handleActiveFileChanged');
    const activeFile = vi.spyOn(active.linkedContent, 'handleActiveFileChanged');
    const activeMetadata = vi.spyOn(active.linkedContent, 'handleActiveFileMetadataChanged');
    const inactiveMetadata = vi.spyOn(inactive.linkedContent, 'handleActiveFileMetadataChanged');
    const file = new TFile();
    Object.assign(file, { path: 'Projects/Plan.md', extension: 'md', name: 'Plan.md', basename: 'Plan' });
    plugin.app.workspace.trigger('file-open', file);
    plugin.app.workspace.trigger('file-open', null);
    plugin.app.metadataCache.trigger('changed', file);
    plugin.app.metadataCache.trigger('resolve', file);
    plugin.app.metadataCache.trigger('resolved');
    expect(activeFile.mock.calls).toEqual([[file, true], [null, true]]);
    expect(activeMetadata.mock.calls).toEqual([[file], [file], [null]]);
    expect(inactiveFile).not.toHaveBeenCalled();
    expect(inactiveMetadata).not.toHaveBeenCalled();
  });

  it('leaves the vault unenumerated until a mention first reads it', async () => {
    const getFiles = vi.spyOn(Vault.prototype, 'getFiles');
    const getAllLoadedFiles = vi.spyOn(Vault.prototype, 'getAllLoadedFiles');
    const { manager } = await openView();
    // Bounds a background enumeration queued during open.
    await nextTask();
    expect(getFiles).not.toHaveBeenCalled();
    expect(getAllLoadedFiles).not.toHaveBeenCalled();

    const input = manager.getActiveTab()!.dom.inputEl;
    input.value = '@';
    fireEvent.input(input);
    await waitFor(() => expect(manager.getActiveTab()!.ui.composerDropdown.isVisible()).toBe(true));
    expect(getFiles).toHaveBeenCalledTimes(1);
  });

  it('releases mention invalidation listeners on close and replaces them on reopen', async () => {
    const { view, plugin } = await openView();
    const markFilesDirty = vi.spyOn(view['mentionDataProvider'], 'markFilesDirty');
    plugin.app.vault.trigger('create');
    expect(markFilesDirty).toHaveBeenCalledTimes(1);
    await view.onClose();
    markFilesDirty.mockClear();
    plugin.app.vault.trigger('create');
    expect(markFilesDirty).not.toHaveBeenCalled();
    await view.onOpen();
    markFilesDirty.mockClear();
    plugin.app.vault.trigger('create');
    expect(markFilesDirty).toHaveBeenCalledTimes(1);
    const previousManager = view.getTabManager() as TabManager;
    await view.onOpen();
    markFilesDirty.mockClear();
    plugin.app.vault.trigger('create');
    expect(markFilesDirty).toHaveBeenCalledTimes(1);
    await previousManager.destroy();
    expect(vi.mocked(plugin.app.vault.offref).mock.calls.map(([ref]) => (ref as unknown as { name: string }).name)).toEqual(expect.arrayContaining(['create', 'delete', 'rename']));
  });
});

describe('ClaudianView composer and scoped keys', () => {
  function scoped(view: Awaited<ReturnType<typeof createClaudianView>>, key: string, event: Partial<KeyboardEvent> = {}) {
    assert(view.scope instanceof HostScope);
    const handler = view.scope.handlers.find(handler => handler.key === key);
    assert(handler);
    const keyEvent = new KeyboardEvent('keydown', { key, cancelable: true, ...event });
    if (event.defaultPrevented) keyEvent.preventDefault();
    if (event.preventDefault) keyEvent.preventDefault = event.preventDefault;
    return handler.func(keyEvent, { key, vkey: key, modifiers: '' });
  }

  it.each([['Hello', 'Hello @projects/plan.md '], ['Hello ', 'Hello @projects/plan.md ']])('appends to %j and focuses the real composer', async (existing, expected) => {
    const { view, manager } = await openView();
    const tab = manager.getActiveTab()!;
    tab.controllers.drafts.restore('main', { content: existing, images: [] });
    expect(view.appendToActiveInput('@projects/plan.md ')).toBe(true);
    expect(tab.controllers.drafts.capture('main').content).toBe(expected);
    view.focusActiveInput();
    expect(tab.dom.inputEl.contains(document.activeElement) || tab.dom.inputEl === document.activeElement).toBe(true);
  });

  it('returns false when the view has no admitted composer', async () => {
    const { view } = await createView();
    expect(view.appendToActiveInput('text')).toBe(false);
  });

  it('handles Escape in the view scope and cancels an active real turn only once', async () => {
    const { view, manager } = await openView();
    const tab = manager.getActiveTab()!;
    const cancel = vi.spyOn(tab.session.runtime.turns, 'cancel');
    const release = holdResponse(tab.session.runtime.turns);
    expect(view.scope).toBeInstanceOf(Scope);
    assert(view.scope instanceof HostScope);
    expect(view.scope.parent).toBe(view.app.scope);
    expect(view.registerDomEvent).not.toHaveBeenCalledWith(expect.anything(), 'keydown', expect.any(Function), { capture: true });
    expect(scoped(view, 'Escape', { defaultPrevented: true })).toBe(false);
    expect(tab.state.isStreaming).toBe(true);
    expect(tab.session.runtime.turns.cancelRequested).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
    expect(scoped(view, 'Escape')).toBe(false);
    expect(tab.session.runtime.turns.cancelRequested).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    await release();
    expect(tab.state.isStreaming).toBe(false);
    expect(scoped(view, 'Escape')).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('closes an expanded widget before Escape can cancel a turn', async () => {
    const { view, manager } = await openView();
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    // jsdom has no native popover API. Only model the browser boundary for the view keymap.
    const widget = tab.dom.messagesEl.createDiv({ cls: 'claudian-widget', attr: { popover: 'auto' } });
    const hide = vi.fn(() => widget.removeAttribute('popover'));
    widget.hidePopover = hide;
    const button = widget.createEl('button', { attr: { type: 'button' } });
    view.app.keymap.pushScope(view.scope!);
    try {
      fireEvent.keyDown(button, { key: 'Escape' });
      expect(hide).toHaveBeenCalledOnce();
      expect(tab.session.runtime.turns.cancelRequested).toBe(false);
      fireEvent.keyDown(button, { key: 'Escape' });
      expect(tab.session.runtime.turns.cancelRequested).toBe(true);
    } finally {
      view.app.keymap.popScope(view.scope!);
      await release();
    }
  });

  it('gives Escape to an open agent view as Back, through the host keymap, before it can cancel the turn', async () => {
    const { view, manager } = await openView();
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    tab.state.messages = [...tab.state.messages, {
      id: 'a-agent', role: 'assistant', content: '', timestamp: 0,
      toolCalls: [{ id: 'tool-agent', name: 'Agent', input: { description: 'Survey the tests', prompt: 'Look' }, status: 'completed', result: 'Done' }],
    }];
    const control = tab.controllers.backgroundTasks;
    control.openAgent('tool-agent');
    const detail = (): HTMLElement | null => document.querySelector('.claudian-agent-detail');
    expect(document.activeElement).toBe(detail());
    view.app.keymap.pushScope(view.scope!);
    try {
      fireEvent.keyDown(detail()!, { key: 'Escape' });
      expect(detail()).toBeNull();
      expect(tab.session.runtime.turns.cancelRequested).toBe(false);
      // From the list, Escape puts the panel away; only then does it reach the turn.
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(document.querySelector('.claudian-background-tasks-panel:not([hidden])')).toBeNull();
      expect(tab.session.runtime.turns.cancelRequested).toBe(false);
    } finally {
      view.app.keymap.popScope(view.scope!);
    }
    await release();
  });

  it('closes an image preview on Escape, through the host keymap, before it can cancel the turn', async () => {
    const { view, manager } = await openView();
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    tab.ui.imageContextManager.setImages([{ id: 'a', name: 'a.png', mediaType: 'image/png', data: 'aGVsbG8=', size: 5, source: 'paste' }]);
    const thumbnail = within(tab.dom.contextRowEl).getByRole('button', { name: 'Image attachment: a.png · 5 B' });
    tab.dom.inputEl.focus();
    thumbnail.focus();
    expect(within(document.body).getByRole('tooltip')).toBeDefined();
    view.app.keymap.pushScope(view.scope!);
    try {
      fireEvent.keyDown(thumbnail, { key: 'Escape' });
      expect(within(document.body).queryByRole('tooltip')).toBeNull();
      expect(tab.session.runtime.turns.cancelRequested).toBe(false);
      fireEvent.keyDown(thumbnail, { key: 'Escape' });
      expect(tab.session.runtime.turns.cancelRequested).toBe(true);
    } finally {
      view.app.keymap.popScope(view.scope!);
    }
    await release();
  });

  it('lets session search and IME consume Escape before cancelling the active turn', async () => {
    const { view, manager, contentEl } = await openView({ width: 640 });
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    fireEvent.click(contentEl.querySelector<HTMLElement>('.claudian-session-search-control')!);
    const search = contentEl.querySelector<HTMLInputElement>('.claudian-session-sidebar .claudian-session-search-input')!;
    const escapes: KeyboardEvent[] = [];
    const observeEscape = (event: KeyboardEvent): void => { escapes.push(event); };
    window.addEventListener('keydown', observeEscape);
    view.app.keymap.pushScope(view.scope!);
    try {
      fireEvent.compositionStart(search);
      // Default prevention shows the scope consumed it; the search field only stops propagation.
      expect(fireEvent.keyDown(search, { key: 'Escape' })).toBe(false);
      fireEvent.compositionEnd(search);
      expect(fireEvent.keyDown(tab.dom.inputEl, { key: 'Escape', isComposing: true })).toBe(false);
      tab.dom.inputEl.focus();
      const composer = within(tab.dom.inputEl).getByRole('textbox');
      fireEvent.compositionStart(composer);
      // Some IMEs deliver the cancelling Escape without `isComposing`; the composer still owns it.
      expect(fireEvent.keyDown(composer, { key: 'Escape' })).toBe(false);
      fireEvent.compositionEnd(composer);
    } finally {
      view.app.keymap.popScope(view.scope!);
      window.removeEventListener('keydown', observeEscape);
    }
    // A composing Escape must stay with the IME instead of reaching Obsidian's editor handling.
    expect(escapes).toEqual([]);
    expect(contentEl.querySelector('.claudian-session-sidebar .claudian-session-search-input')).not.toBeNull();
    expect(tab.state.isStreaming).toBe(true);
    expect(tab.session.runtime.turns.cancelRequested).toBe(false);
    expect(scoped(view, 'Escape')).toBe(false);
    expect(contentEl.querySelector('.claudian-session-sidebar .claudian-session-search-input')).toBeNull();
    expect(tab.state.isStreaming).toBe(true);
    expect(tab.session.runtime.turns.cancelRequested).toBe(false);
    scoped(view, 'Escape');
    expect(tab.session.runtime.turns.cancelRequested).toBe(true);
    await release();
    expect(tab.state.isStreaming).toBe(false);
  });

  it('closes the outgoing tab\'s composer menu so the new tab owns Escape', async () => {
    const { manager } = await openView({}, workspaceState());
    const first = manager.getActiveTab()!;
    const button = first.dom.inputWrapper.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');

    const second = (await manager.createTab())!;
    await manager.switchToTab(second.id);
    expect(manager.getActiveTab()).toBe(second);

    expect(button.getAttribute('aria-expanded')).toBe('false');
    second.dom.inputEl.value = '/';
    second.dom.inputEl.selectionStart = 1;
    second.ui.composerDropdown.handleInputChange();
    await waitFor(() => expect(second.ui.composerDropdown.isVisible()).toBe(true));
    fireEvent.keyDown(second.dom.inputEl as unknown as HTMLElement, { key: 'Escape' });
    expect(second.ui.composerDropdown.isVisible()).toBe(false);
  });

  it.each(['toolbar', 'resume', 'composer', 'tab rename'] as const)('dismisses the real %s surface before stopping a turn', async surface => {
    const { view, manager, contentEl } = await openView({}, workspaceState());
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    let isOpen: () => boolean;
    if (surface === 'toolbar') {
      const button = tab.dom.inputWrapper.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
      fireEvent.click(button);
      isOpen = () => button.getAttribute('aria-expanded') === 'true';
    } else if (surface === 'resume') {
      await tab.controllers.builtInCommandController.execute(BUILT_IN_COMMANDS.find(command => command.action === 'resume')!, ProviderRegistry.getCapabilities('claude'));
      isOpen = () => tab.controllers.builtInCommandController.isResumeDropdownVisible();
    } else if (surface === 'composer') {
      tab.dom.inputEl.value = '/';
      tab.dom.inputEl.selectionStart = 1;
      tab.ui.composerDropdown.handleInputChange();
      await within(contentEl).findByRole('listbox');
      isOpen = () => tab.ui.composerDropdown.isVisible();
    } else {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      view['tabBar']!.beginRename(tab.id);
      isOpen = () => within(contentEl).queryByRole('textbox', { name: 'Tab name' }) !== null;
    }
    expect(isOpen()).toBe(true);
    expect(scoped(view, 'Escape')).toBe(false);
    expect(isOpen()).toBe(false);
    expect(tab.state.isStreaming).toBe(true);
    expect(tab.session.runtime.turns.cancelRequested).toBe(false);
    scoped(view, 'Escape');
    expect(tab.session.runtime.turns.cancelRequested).toBe(true);
    await release();
    expect(tab.state.isStreaming).toBe(false);
  });

  it('dismisses the conversation directory through the host keymap before stopping a turn', async () => {
    const { view, manager } = await openView();
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    const prompt = { id: 'question', role: 'user' as const, content: 'Plan the note', timestamp: testDate().getTime() };
    tab.state.messages = [prompt];
    tab.renderer.renderMessages(tab.state.messages, () => '');
    Object.defineProperty(tab.dom.messagesEl, 'scrollHeight', { configurable: true, value: 2_000 });
    Object.defineProperty(tab.dom.messagesEl, 'clientHeight', { configurable: true, value: 400 });
    tab.ui.navigationSidebar.updateVisibility();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const toggle = within(tab.dom.contentEl).getByRole('button', { name: 'Conversation directory' });
    fireEvent.click(toggle);
    const entry = within(tab.dom.contentEl).getByRole('button', { name: '1. Plan the note' });
    entry.focus();
    view.app.keymap.pushScope(view.scope!);
    try {
      fireEvent.keyDown(entry, { key: 'Escape' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(toggle);
      expect(tab.session.runtime.turns.cancelRequested).toBe(false);
      fireEvent.keyDown(toggle, { key: 'Escape' });
      expect(tab.session.runtime.turns.cancelRequested).toBe(true);
    } finally {
      view.app.keymap.popScope(view.scope!);
      await release();
    }
  });

  it('dismisses inline session rename before handling the scoped stop action', async () => {
    const { view, manager, contentEl } = await openView();
    const tab = manager.getActiveTab()!;
    const release = holdResponse(tab.session.runtime.turns);
    fireEvent.click(within(contentEl).getByRole('button', { name: 'Chat history' }));
    const item = contentEl.querySelector<HTMLElement>('.claudian-history-menu .claudian-history-item')!;
    fireEvent.contextMenu(item);
    const menu = (Menu as typeof Menu & { instances: Array<{ items: Array<{ title: string; clickHandler?: () => void }> }> }).instances.at(-1)!;
    menu.items.find(action => action.title === 'Rename')!.clickHandler!();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(within(contentEl).getByRole('textbox', { name: 'Conversation title' })).toBeTruthy();
    expect(scoped(view, 'Escape')).toBe(false);
    expect(within(contentEl).queryByRole('textbox', { name: 'Conversation title' })).toBeNull();
    expect(tab.state.isStreaming).toBe(true);
    expect(tab.session.runtime.turns.cancelRequested).toBe(false);
    await release();
  });

  // The view scope is a separate entry point that must read the live send-key setting, and it binds only
  // Mod+Enter: the composer handles Mod+Shift+Enter, so a user's own hotkey on that chord keeps working elsewhere.
  it.each([[false, 'steer'], [true, 'send']] as const)('scoped keys with required modifier=%s: Mod+Enter submits intent %s', async (required, intent) => {
    const priorPlatform = Platform.isMacOS;
    Platform.isMacOS = true;
    try {
      const { view, manager } = await openView({ host: { settings: { requireCommandOrControlEnterToSend: required } } });
      assert(view.scope instanceof HostScope && view.scope.parent);
      const tab = manager.getActiveTab()!;
      const send = vi.spyOn(tab.controllers.inputController, 'sendMessage').mockResolvedValue(undefined);
      const userHotkey = vi.fn(() => false);
      const parent = view.scope.parent;
      const hotkey = parent.register(['Mod', 'Shift'], 'Enter', userHotkey);
      onTestFinished(() => parent.unregister(hotkey));
      tab.composer.focus();

      expect(view.scope.press(['Mod'], 'Enter')).toBe(true);
      expect(send.mock.calls).toEqual([[{ intent }]]);
      expect(view.scope.press(['Mod', 'Shift'], 'Enter')).toBe(true);
      expect(userHotkey).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    } finally { Platform.isMacOS = priorPlatform; }
  });

  it.each([true, false])('scoped Mod+Enter sends only with composer focus (focused=%s)', async focused => {
    const priorPlatform = Platform.isMacOS;
    Platform.isMacOS = true;
    try {
      const { view, manager } = await openView();
      const tab = manager.getActiveTab()!;
      const send = vi.spyOn(tab.controllers.inputController, 'sendMessage');
      if (focused) tab.composer.focus();
      else { const outside = document.body.createEl('button'); outside.focus(); }
      const preventDefault = vi.fn();
      expect(scoped(view, 'Enter', { metaKey: true, preventDefault })).toBe(focused ? false : undefined);
      expect(preventDefault).toHaveBeenCalledTimes(focused ? 1 : 0);
      expect(send).toHaveBeenCalledTimes(focused ? 1 : 0);
      if (focused) await send.mock.results[0].value;
    } finally { Platform.isMacOS = priorPlatform; }
  });


  it('scoped Escape stops published provider background work without a foreground turn', async () => {
    const native = registerChatTestProvider('claude');
    const { view, manager } = await openView();
    const tab = manager.getActiveTab()!;
    await tab.executionCoordinator.bindConversation({ conversationId: 'one', providerId: 'claude' });
    await tab.executionCoordinator.prepare();
    const session = native.sessions[0];
    session.emit({ type: 'background_turn_started', scope: { kind: 'background', sessionInstanceId: session.sessionInstanceId, turnId: 'background', sequence: 1 } });
    await tab.session.runtime.awaitBackgroundWork();
    expect(tab.state.isStreaming).toBe(false);
    expect(tab.session.hasMainBackgroundWork).toBe(true);
    expect(scoped(view, 'Escape')).toBe(false);
    expect(session.cancelCalls).toBe(1);
  });

});

describe('opening a session for another plugin', () => {
  /** Mounted chat leaves as Obsidian reports them; each leaf holds a real view. */
  function workspaceViews(plugin: Awaited<ReturnType<typeof createView>>['plugin'], leaves: Array<{ view: unknown }>) {
    const workspace = plugin.app.workspace;
    vi.mocked(workspace.getLeavesOfType).mockImplementation(() => leaves as never);
    const views = new ClaudianViews(workspace as never, () => 'right-sidebar');
    plugin.getAllViews = () => views.getAllViews();
    plugin.findConversationAcrossViews = id => views.findConversationAcrossViews(id);
    return views;
  }
  const leafOf = (view: Awaited<ReturnType<typeof createClaudianView>>) => {
    const leaf = { view, loadIfDeferred: async () => undefined, getViewState: () => ({ state: view.getState() }) };
    Object.assign(view, { leaf });
    return leaf;
  };

  it('waits for startup restoration before opening a draft', async () => {
    const metadata = deferred<void>();
    const entered = deferred<void>();
    const { view, manager, plugin } = await createView({ host: {
      ensureConversationMetadataLoaded: () => { entered.resolve(); return metadata.promise; },
    } });
    const views = workspaceViews(plugin, [leafOf(view)]);
    const restoring = view.setState({ tabWorkspace: {
      version: 1, activeTabId: 'bound', openTabs: [{ tabId: 'bound', conversationId: 'one' }],
    } }, { history: false });
    await entered.promise;
    const open = vi.spyOn(view, 'openDraft');
    const opening = views.openDraft({ text: 'linked prompt' });
    try {
      await waitFor(() => expect(open).toHaveBeenCalled());
    } finally {
      metadata.resolve();
    }
    await Promise.all([restoring, opening]);
    expect(manager.getTab('bound')?.conversationId).toBe('one');
    expect(manager.getActiveTab()!.controllers.drafts.capture('main').content).toBe('linked prompt');
  });

  it('rejects drafts after a failed restore until a later restore succeeds', async () => {
    const { view, manager, plugin } = await createView({ host: {
      ensureConversationMetadataLoaded: vi.fn(async () => undefined).mockRejectedValueOnce(new Error('metadata unavailable')),
    } });
    const views = workspaceViews(plugin, [leafOf(view)]);
    const state = { tabWorkspace: {
      version: 1, activeTabId: 'bound', openTabs: [{ tabId: 'bound', conversationId: 'one' }],
    } };
    await expect(view.setState(state, { history: false })).rejects.toThrow('metadata unavailable');
    await expect(Promise.race([views.openDraft({ text: 'stale' }), nextTask()])).rejects.toThrow('Chat tabs are unavailable');
    await view.setState(state, { history: false });
    await views.openDraft({ text: 'retry' });
    expect(manager.getTabCount()).toBe(2);
    expect(manager.getTab('bound')?.conversationId).toBe('one');
    expect(manager.getActiveTab()!.controllers.drafts.capture('main').content).toBe('retry');
  });

  it('leaves the editor in front when an existing wide draft prevents a prefill', async () => {
    const { view, manager, plugin } = await openView({ width: 640 });
    const views = workspaceViews(plugin, [leafOf(view)]);
    await views.openDraft({ text: 'unsent' });
    vi.mocked(plugin.app.workspace.revealLeaf).mockClear();
    const editor = document.body.createEl('input');
    editor.focus();
    await expect(views.openDraft({ text: 'other' })).rejects.toMatchObject({ code: 'draft-conflict' });
    expect(plugin.app.workspace.revealLeaf).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editor);
    expect(manager.getActiveTab()!.controllers.drafts.capture('main').content).toBe('unsent');
  });

  it.each([['compact', 400], ['wide', 640]] as const)('focuses an unsent multiline command in a fresh %s draft', async (_layout, width) => {
    const { view, manager, plugin } = await openView({ width });
    const leaf = leafOf(view);
    const views = workspaceViews(plugin, [leaf]);
    const previous = manager.getActiveTab();
    document.body.createEl('input').focus();
    const text = '/compact focus on decisions\r\n  keep these details\nend';
    await views.openDraft({ text });
    const tab = manager.getActiveTab()!;
    expect(tab).not.toBe(previous);
    expect(tab.conversationId).toBeNull();
    const expected = '/compact focus on decisions\n  keep these details\nend';
    expect(tab.controllers.drafts.capture('main').content).toBe(expected);
    expect(tab.dom.inputEl.selectionStart).toBe(expected.length);
    expect(plugin.app.workspace.revealLeaf).toHaveBeenCalledWith(leaf);
    expect(tab.dom.inputComposerEl.contains(document.activeElement)).toBe(true);
  });

  it.each([['compact', 400], ['wide', 640]] as const)('shows the session in the %s layout and moves focus only when asked', async (_layout, width) => {
    const { view, manager, plugin } = await openView({ width });
    const leaf = leafOf(view);
    const views = workspaceViews(plugin, [leaf]);
    const outside = document.body.createEl('input');
    outside.focus();
    await views.openSession('two', { focus: false });
    expect(manager.getActiveTab()!.conversationId).toBe('two');
    expect(document.activeElement).toBe(outside);
    expect(plugin.app.workspace.revealLeaf).not.toHaveBeenCalled();
    await views.openSession('one', { focus: true });
    expect(manager.getActiveTab()!.conversationId).toBe('one');
    expect(plugin.app.workspace.revealLeaf).toHaveBeenCalledWith(leaf);
    expect(manager.getActiveTab()!.dom.inputComposerEl.contains(document.activeElement)).toBe(true);
  });

  it.each([['compact', 400], ['wide', 640]] as const)('restores a background tab without changing the %s selection or focus', async (_layout, width) => {
    const { view, manager, plugin, pool, messaging } = await openView({
      width, host: { settings: { showTabTitlesByDefault: true } },
    });
    const views = workspaceViews(plugin, [leafOf(view)]);
    const api = createClaudianAPI(messaging, views, () => ({ allowPluginAPIActions: true }));
    await api.openSession('one');
    const active = manager.getActiveTab();
    const editor = document.body.createEl('input');
    editor.focus();
    await api.openSession('two', { background: true });
    await api.openSession('two', { background: true });
    expect(manager.getActiveTab()).toBe(active);
    expect(document.activeElement).toBe(editor);
    expect(plugin.app.workspace.revealLeaf).not.toHaveBeenCalled();
    expect(pool.get('two')).toBeNull();
    const background = manager.getTabIdentities().find(tab => tab.conversationId === 'two')!;
    const state = view.getState();
    expect(state).toMatchObject({ tabWorkspace: { expandedTitleTabIds: expect.arrayContaining([background.id]) } });
    await view.onClose();
    const reopened = await openView({ width }, state);
    expect(reopened.manager.getActiveTab()?.conversationId).toBe('one');
    expect(reopened.manager.getTabIdentities().filter(tab => tab.conversationId === 'two')).toHaveLength(1);
    await reopened.view.openSession('two');
    expect(reopened.manager.getActiveTab()?.conversationId).toBe('two');
  });

  it('retains the previewed session in its own pane when navigation replaces the preview', async () => {
    const { view, manager, plugin } = await openView({ width: 640 });
    const other = await createClaudianView({ host: plugin, contentEl: document.body.createDiv() });
    other.load();
    openedViews.push(other);
    await other.onOpen();
    await other.setState({}, { history: false });
    const views = workspaceViews(plugin, [leafOf(other), leafOf(view)]);
    await view.openSession('one');
    const preview = manager.getActiveTab();
    await views.openSession('one', { background: true });
    expect(manager.getActiveTab()).toBe(preview);
    expect(other.getTabManager()?.getTabIdentities().some(tab => tab.conversationId === 'one')).toBe(false);
    await view.openSession('two');
    const state = view.getState();
    await view.onClose();
    const reopened = await openView({ width: 400 }, state);
    expect(reopened.manager.getActiveTab()?.conversationId).toBe('two');
    expect(reopened.manager.getTabIdentities().filter(tab => tab.conversationId === 'one')).toHaveLength(1);
  });

  it('hands the wide preview back to its single retained background tab when narrowing', async () => {
    const { view, manager, plugin, resize } = await openView({ width: 640 });
    const views = workspaceViews(plugin, [leafOf(view)]);
    await view.openSession('one');
    await views.openSession('one', { background: true });
    const retained = manager.getTabIdentities().find(tab => tab.conversationId === 'one' && tab.lifecycleState === 'open');
    expect(retained).toBeDefined();
    const release = vi.spyOn(manager.viewerSlot, 'release');
    resize(400);
    await release.mock.results[0].value;
    expect(manager.getActiveTab()?.id).toBe(retained!.id);
    expect(manager.getTabIdentities().filter(tab => tab.conversationId === 'one')).toHaveLength(1);
  });

  it('focuses the view that already shows the session rather than the one asked first', async () => {
    const first = await openView();
    const other = await createClaudianView({ host: first.plugin, contentEl: document.body.createDiv() });
    other.load();
    openedViews.push(other);
    await other.onOpen();
    await other.setState({}, { history: false });
    const otherManager = other.getTabManager() as TabManager;
    await otherManager.openConversation('two');
    expect(otherManager.getActiveTab()!.conversationId).toBe('two');
    const firstLeaf = leafOf(first.view);
    const otherLeaf = leafOf(other);
    const views = workspaceViews(first.plugin, [firstLeaf, otherLeaf]);
    await views.openSession('two', { focus: false, background: true });
    expect(first.plugin.app.workspace.revealLeaf).not.toHaveBeenCalled();
    expect(first.manager.getTabIdentities().some(tab => tab.conversationId === 'two')).toBe(false);
    await views.openSession('two', { focus: true });
    expect(first.manager.getTabIdentities().some(tab => tab.conversationId === 'two')).toBe(false);
    expect(first.plugin.app.workspace.revealLeaf).toHaveBeenLastCalledWith(otherLeaf);
    expect(otherManager.getActiveTab()!.dom.inputComposerEl.contains(document.activeElement)).toBe(true);
  });

  it('mounts a chat view at the configured placement without activating it when none exists', async () => {
    const { view, manager, plugin } = await openView();
    // Obsidian mounts the view into the leaf while applying its view state.
    const leaf: { view?: unknown; setViewState: (state: { type: string; active?: boolean }) => Promise<void> } = {
      setViewState: vi.fn(async () => { Object.assign(view, { leaf }); leaf.view = view; }),
    };
    const views = workspaceViews(plugin, []);
    vi.mocked(plugin.app.workspace.getRightLeaf).mockReturnValue(leaf as never);
    const outside = document.body.createEl('input');
    outside.focus();
    await views.openSession('two', { focus: false });
    expect(leaf.setViewState).toHaveBeenCalledWith({ type: 'claudian-view', active: false });
    expect(manager.getActiveTab()!.conversationId).toBe('two');
    expect(document.activeElement).toBe(outside);
  });
});
