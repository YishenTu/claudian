/** @vitest-environment jsdom */
import { deferred } from '@test/helpers/async';
import { useNextTaskAnimationFrames } from '@test/helpers/dom/animationFrames';
import { registerChatTestProvider } from '@test/helpers/features/chat/ChatProviderFixture';
import { conversationRecord, createManager, createPlugin, holdHistory, navigationOwner } from '@test/helpers/features/chat/TabManagerIntegrationHarness';
import { fireEvent, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import { BUILT_IN_COMMANDS } from '@/core/commands/builtInCommands';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';

beforeEach(() => {
  useNextTaskAnimationFrames();
  registerChatTestProvider('claude', { models: [{ value: 'claude-default', label: 'Claude' }] });
});

it.each(['current', 'new', 'preview'])('keeps the layout if a requested %s tab destination has disappeared', async target => {
  const lookup = (id: string) => id === 'deleted' ? null : conversationRecord(id);
  const plugin = await createPlugin({ getConversationMetadata: lookup, getConversationById: async id => lookup(id) });
  const { manager } = await createManager(plugin);
  const original = await manager.createTab('open', 'open-tab');
  const before = manager.getPersistedState();
  expect(original?.conversationId).toBe('open');

  if (target === 'preview') await manager.viewerSlot.show('deleted');
  else await manager.openConversation('deleted', { preferNewTab: target === 'new' });

  expect(manager.getPersistedState()).toEqual(before);
  expect(manager.getActiveTab()).toBe(original);
  expect(manager.getAllTabs()).toEqual([original]);
  expect((await manager.createTab())?.conversationId).toBeNull();
});

it('opens a labeled blank tab if a restored session disappeared before its first activation', async () => {
  let removed = false;
  const lookup = (id: string) => removed && id === 'cold' ? null : conversationRecord(id);
  const plugin = await createPlugin({
    settings: { enableExperimentalChat: true },
    getConversationMetadata: lookup, getConversationById: async id => lookup(id),
  });
  const { manager } = await createManager(plugin);
  await manager.restoreState({
    openTabs: [{ tabId: 'open', conversationId: null }, { tabId: 'inactive', conversationId: 'cold', label: 'Notes' }],
    activeTabId: 'open',
  });
  expect(manager.getPersistedState().openTabs[1]?.conversationId).toBe('cold');
  expect(manager.getActiveTab()?.controllers.conversationController.context.chatRole).toBe('orchestrator');
  removed = true;
  manager.reconcileUnloadedSessions();
  vi.mocked(Notice).mockClear();
  await manager.switchToTab('inactive');

  expect(manager.getActiveTab()).toMatchObject({ id: 'inactive', conversationId: null, label: 'Notes' });
  expect(manager.getPersistedState().openTabs[1]).toMatchObject({ tabId: 'inactive', conversationId: null, label: 'Notes' });
  expect(manager.getActiveTab()?.controllers.conversationController.context.chatRole).toBe('orchestrator');
  expect(Notice).toHaveBeenCalledWith('That session no longer exists.');
});

it('opens a session picked in wide mode in the viewer without rebinding a retained source', async () => {
  const plugin = await createPlugin({ getConversationList: () => [{ ...conversationRecord('conversation-2'), messageCount: 0, preview: '' }] });
  const { manager } = await createManager(plugin, {}, {}, { showsPreviews: () => true });
  const source = (await manager.createTab('conversation-1'))!;
  await source.controllers.builtInCommandController.execute(BUILT_IN_COMMANDS.find(command => command.action === 'resume')!, ProviderRegistry.getCapabilities('claude'));
  const opened = vi.spyOn(manager, 'openConversation');
  fireEvent.click(within(source.dom.contentEl).getByRole('option', { name: /^conversation-2/ }));
  await opened.mock.results[0].value;
  expect(manager.getActiveTab()).toMatchObject({ conversationId: 'conversation-2', lifecycleState: 'provisional' });
  expect(manager.getTab(source.id)).toBe(source);
  expect(source.conversationId).toBe('conversation-1');
});

it('keeps each conversation\'s unsent main and side drafts with it while one tab shows them in turn', async () => {
  const { manager } = await createManager();
  await manager.createTab('one');
  const image = { id: 'draft-image', name: 'draft.png', mediaType: 'image/png' as const, data: 'aW1hZ2U=', size: 5, source: 'paste' as const };
  const drafts = () => manager.getActiveTab()!.controllers.drafts;
  const blank = { content: '', images: [] };
  drafts().restore('main', { content: 'first draft', images: [image] });
  drafts().restore('main', { content: '/side > quote' }, { merge: true });
  drafts().restore('side', { content: 'side draft', images: [image] });

  await manager.openConversation('two');
  expect(manager.getActiveTab()?.conversationId).toBe('two');
  expect([drafts().capture('main'), drafts().capture('side')]).toEqual([blank, blank]);
  drafts().restore('main', { content: 'second draft' });

  await manager.openConversation('one');
  expect(manager.getActiveTab()?.conversationId).toBe('one');
  expect(drafts().capture('side')).toEqual({ content: 'side draft', images: [image] });
  expect(manager.getActiveTab()!.dom.inputWrapper.classList.contains('claudian-input-side-chat-preview')).toBe(true);
  // The draft set aside for the command returns with it.
  expect(drafts().consume('main').content).toBe('/side > quote');
  expect(drafts().capture('main')).toEqual({ content: 'first draft', images: [image] });

  await manager.createNewConversation();
  expect(manager.getActiveTab()?.conversationId).toBeNull();
  expect(drafts().capture('main')).toEqual(blank);
  await manager.openConversation('two');
  expect(drafts().capture('main').content).toBe('second draft');
  expect(manager.getTabCount()).toBe(1);
});

it.each(['a new chat\'s draft', 'its own draft while detached'])('keeps a side command that waited with its conversation apart from %s', async source => {
  const { manager } = await createManager();
  const image = { id: 'draft-image', name: 'draft.png', mediaType: 'image/png' as const, data: 'aW1hZ2U=', size: 5, source: 'paste' as const };
  const drafts = () => manager.getActiveTab()!.controllers.drafts;
  const { runtime } = (await manager.createTab('one'))!.session;
  if (source === 'a new chat\'s draft') {
    drafts().restore('main', { content: '/side > quote' }, { merge: true });
    await manager.createNewConversation();
    drafts().restore('main', { content: 'other draft', images: [image] });
  } else {
    drafts().restore('main', { content: 'other draft', images: [image] });
    await manager.openConversation('two');
    // A command whose preparation fails with no view attached comes back through the session.
    runtime.drafts.restore('main', { content: '/side > quote' }, { merge: true });
  }

  await manager.openConversation('one');
  expect(manager.getActiveTab()?.conversationId).toBe('one');
  expect(drafts().consume('main')).toMatchObject({ content: '/side > quote', images: [] });
  expect(drafts().capture('main')).toEqual({ content: 'other draft', images: [image] });
});

it('shows a conversation\'s unsent draft in whichever view opens it next', async () => {
  const plugin = await createPlugin();
  const first = (await createManager(plugin)).manager;
  const second = (await createManager(plugin)).manager;
  const text = (manager: typeof first) => manager.getActiveTab()!.controllers.drafts.capture('main').content;
  await first.createTab('one');
  first.getActiveTab()!.controllers.drafts.restore('main', { content: 'written in the first view' });
  await first.openConversation('two');

  await second.createTab('one');
  expect(text(second)).toBe('written in the first view');
  second.getActiveTab()!.controllers.drafts.restore('main', { content: 'changed in the second view' });
  await second.openConversation('three');

  await first.openConversation('one');
  expect(first.getActiveTab()?.conversationId).toBe('one');
  expect(text(first)).toBe('changed in the second view');
});

it('keeps a conversation\'s unsent drafts when its tab closes', async () => {
  const { manager } = await createManager();
  await manager.createTab('two');
  const tab = (await manager.createTab('one'))!;
  tab.controllers.drafts.restore('main', { content: 'typed before closing' });
  tab.controllers.drafts.restore('side', { content: 'side draft' });
  expect(await manager.closeTab(tab.id)).toBe(true);
  expect(manager.getActiveTab()?.controllers.drafts.capture('main').content).toBe('');

  const reopened = (await manager.createTab('one'))!;
  expect(reopened.dom.inputEl.value).toBe('typed before closing');
  expect(reopened.controllers.drafts.capture('side').content).toBe('side draft');
});

it('leaves a never-sent chat\'s draft where it was when the switch away from it fails', async () => {
  let fails = false;
  const { manager } = await createManager(await createPlugin(), {
    onActiveTabChanged: () => {
      if (!fails) return;
      fails = false;
      throw new Error('activation failed');
    },
  });
  const blank = (await manager.createTab())!;
  blank.controllers.drafts.restore('main', { content: 'unsent draft' });
  blank.controllers.drafts.restore('main', { content: '/side > quote' }, { merge: true });
  fails = true;
  await expect(manager.openConversation('one')).rejects.toThrow('activation failed');

  expect(manager.getActiveTab()).toBe(blank);
  expect(blank.dom.inputEl.value).toBe('/side > quote');
  expect(blank.controllers.drafts.capture('main').displaced?.content).toBe('unsent draft');
  const other = (await manager.createTab('one'))!;
  expect(other.controllers.drafts.capture('main')).toEqual({ content: '', images: [] });
});

it.each(['a chat that was never sent', 'a deleted conversation'])('moves the main draft with the tab when it leaves %s', async source => {
  let deleted = false;
  const lookup = (id: string) => deleted && id === 'one' ? null : conversationRecord(id);
  const { manager } = await createManager(await createPlugin({ getConversationMetadata: lookup, getConversationById: async id => lookup(id) }));
  const drafts = () => manager.getActiveTab()!.controllers.drafts;
  const neverSent = source === 'a chat that was never sent';
  await manager.createTab(neverSent ? null : 'one');
  drafts().restore('main', { content: 'unsent draft' });

  if (neverSent) await manager.openConversation('two');
  else {
    deleted = true;
    await manager.resetConversationTabs('one');
  }
  expect(manager.getActiveTab()?.conversationId).toBe(neverSent ? 'two' : null);
  expect(drafts().capture('main').content).toBe('unsent draft');
});

it('keeps two side commands and their images apart when one moves in with the other', async () => {
  const { manager } = await createManager();
  const image = { id: 'draft-image', name: 'draft.png', mediaType: 'image/png' as const, data: 'aW1hZ2U=', size: 5, source: 'paste' as const };
  const drafts = () => manager.getActiveTab()!.controllers.drafts;
  await manager.createTab('one');
  drafts().restore('main', { content: '/side > saved quote' });
  await manager.createNewConversation();
  drafts().restore('main', { content: '/side follow-up', images: [image] });

  await manager.openConversation('one');
  expect(drafts().consume('main')).toEqual({ content: '/side follow-up', images: [image] });
  expect(drafts().capture('main')).toEqual({ content: '/side > saved quote', images: [] });
});

it('shows the side chat colour when a side command moves with the tab', async () => {
  const { manager } = await createManager();
  const blank = (await manager.createTab())!;
  blank.controllers.drafts.restore('main', { content: '/side question' });
  await manager.openConversation('one');
  const { inputEl, inputWrapper } = manager.getActiveTab()!.dom;
  expect(inputEl.value).toBe('/side question');
  expect(inputWrapper.classList.contains('claudian-input-side-chat-preview')).toBe(true);
});

it('reuses an inactive conversation locally and closes another restored tab without assembling it', async () => {
  const { manager, root } = await createManager();
  await manager.restoreState({ openTabs: ['one', 'two', 'three'].map(id => ({ tabId: id, conversationId: id })), activeTabId: 'one' });
  await manager.closeTab('three');
  expect(manager.getAllTabs()).toHaveLength(1);
  expect(root.querySelectorAll('.claudian-tab-content')).toHaveLength(1);
  await manager.openConversation('two');
  expect(manager.getTabCount()).toBe(2);
  expect(manager.getActiveTabId()).toBe('two');
  expect(manager.getAllTabs()).toHaveLength(2);
});

it.each([false, true])('reuses a cold cross-view owner using its layout (wide: %s)', async wide => {
  const plugin = await createPlugin();
  const other = await createManager(plugin, {}, {}, { showsPreviews: () => wide });
  await other.manager.restoreState({ openTabs: ['one', 'two'].map(id => ({ tabId: id, conversationId: id })), activeTabId: 'one' });
  const local = await createManager(plugin);
  vi.spyOn(plugin, 'findConversationAcrossViews').mockImplementation(id => id === 'two' ? { tabId: 'two', view: other.view } : null);
  await local.manager.createTab(null, 'local');
  await local.manager.openConversation('two');
  expect(local.manager.getTabCount()).toBe(1);
  expect(local.manager.getTab('local')?.conversationId).toBeNull();
  expect(other.manager.getTab('two') === null).toBe(wide);
  expect(other.manager.getActiveTab()).toMatchObject({ conversationId: 'two', lifecycleState: wide ? 'provisional' : 'open' });
  expect(other.manager.getTabCount()).toBe(wide ? 3 : 2);
});

it('keeps a queued open-conversation intent bound to its source runtime', async () => {
  const { manager, plugin } = await createManager();
  const retained = (await manager.createTab())!;
  const source = (await manager.createTab())!;
  const hydration = holdHistory(plugin, 'blocking');
  const blocking = manager.openConversation('blocking');
  await hydration.started;
  const queued = navigationOwner(manager).open('stale-conversation', {}, source);
  await manager.closeTab(source.id);
  hydration.release();
  await Promise.all([blocking, queued]);
  expect(manager.getAllTabs()).toEqual([retained]);
  expect(retained.conversationId).toBeNull();
  expect(hydration.read.mock.calls.map(([id]) => id)).toEqual(['blocking']);
});

it('ignores a matching local tab after its close has begun', async () => {
  const { manager } = await createManager();
  const closing = (await manager.createTab('conversation-1'))!;
  const source = (await manager.createTab())!;
  const close = manager.closeTab(closing.id);
  await manager.openConversation('conversation-1');
  await close;
  expect(manager.getActiveTab()).toMatchObject({ id: source.id, conversationId: 'conversation-1' });
  expect(closing.dom.contentEl.isConnected).toBe(false);
});

it('shows a local owner through its view, which leaves a zen-presented sidebar collapsed', async () => {
  const plugin = await createPlugin();
  // A view zen presents is already shown, so its reveal does not touch the leaf.
  const reveal = vi.fn(async () => undefined);
  const { manager } = await createManager(plugin, {}, { reveal });
  await manager.createTab();
  const target = (await manager.createTab('conversation-1', undefined, { activate: false }))!;
  // The shared workspace mock keeps calls from earlier navigation.
  const revealLeaf = vi.spyOn(plugin.app.workspace, 'revealLeaf');
  revealLeaf.mockClear();

  await manager.openConversation('conversation-1');

  expect(manager.getActiveTab()?.id).toBe(target.id);
  expect(reveal).toHaveBeenCalled();
  expect(revealLeaf).not.toHaveBeenCalled();
});

it('falls back locally when an attached owner closes during its awaited reveal', async () => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab())!;
  const target = (await manager.createTab('conversation-1', undefined, { activate: false }))!;
  const revealing = deferred<void>();
  const revealed = deferred<void>();
  vi.spyOn(plugin.app.workspace, 'revealLeaf').mockImplementationOnce(() => { revealing.resolve(); return revealed.promise; });
  const navigation = manager.openConversation('conversation-1');
  await revealing.promise;
  await manager.closeTab(target.id);
  revealed.resolve();
  await navigation;
  expect(manager.getActiveTab()).toMatchObject({ id: source.id, conversationId: 'conversation-1' });
});

it('accepts the attached owner while a close the manager does not own is only beginning', async () => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab())!;
  const target = (await manager.createTab('conversation-1', undefined, { activate: false }))!;
  const hydration = holdHistory(plugin, 'conversation-1');
  const navigation = manager.openConversation('conversation-1');
  await hydration.started;
  target.session.beginClose();
  hydration.release();
  await navigation;
  expect(source.conversationId).toBeNull();
  expect(manager.getTabCount()).toBe(2);
  expect(plugin.pool.getAttachment('conversation-1')?.runtime).toBe(target.session.runtime);
});

it('uses a live replacement when the active tab is already closing', async () => {
  const replacementCreated = deferred<string>();
  const { manager } = await createManager(await createPlugin(), { onTabCreated: tab => { if (!tab.conversationId) replacementCreated.resolve(tab.id); } });
  const closing = (await manager.createTab('conversation-1'))!;
  const close = manager.closeTab(closing.id);
  const replacementId = await replacementCreated.promise;
  await manager.openConversation('conversation-2');
  await close;
  expect(manager.getActiveTab()).toMatchObject({ id: replacementId, conversationId: 'conversation-2' });
  expect(closing.conversationId).toBe('conversation-1');
});

async function crossView() {
  const plugin = await createPlugin();
  const other = await createManager(plugin);
  await other.manager.restoreState({ openTabs: [{ tabId: 'other-active', conversationId: null }, { tabId: 'other-target', conversationId: 'cross-view' }], activeTabId: 'other-active' });
  const local = await createManager(plugin);
  vi.spyOn(plugin, 'findConversationAcrossViews').mockImplementation(id => id === 'cross-view' ? { tabId: 'other-target', view: other.view } : null);
  return { plugin, other, local };
}

it('does not switch another view after a source-owned reveal loses its runtime', async () => {
  const { plugin, other, local } = await crossView();
  const retained = (await local.manager.createTab())!;
  const source = (await local.manager.createTab())!;
  const revealing = deferred<void>();
  const revealed = deferred<void>();
  vi.spyOn(plugin.app.workspace, 'revealLeaf').mockImplementationOnce(() => { revealing.resolve(); return revealed.promise; });
  const navigation = navigationOwner(local.manager).open('cross-view', {}, source);
  await revealing.promise;
  await local.manager.closeTab(source.id);
  revealed.resolve();
  await navigation;
  expect(other.manager.getActiveTabId()).toBe('other-active');
  expect(other.manager.getTab('other-target')).toBeNull();
  expect(local.manager.getAllTabs()).toEqual([retained]);
});

it('revalidates cross-view ownership after revealing the target', async () => {
  const { plugin, other, local } = await crossView();
  const source = (await local.manager.createTab())!;
  const revealing = deferred<void>();
  const revealed = deferred<void>();
  vi.spyOn(plugin.app.workspace, 'revealLeaf').mockImplementationOnce(() => { revealing.resolve(); return revealed.promise; });
  const navigation = navigationOwner(local.manager).open('cross-view', {}, source);
  await revealing.promise;
  await other.manager.closeTab('other-target');
  revealed.resolve();
  await navigation;
  expect(other.manager.getActiveTabId()).toBe('other-active');
  expect(local.manager.getActiveTab()).toMatchObject({ id: source.id, conversationId: 'cross-view' });
});

it('falls back locally when a cross-view target closes during its awaited focus', async () => {
  const { plugin, other, local } = await crossView();
  const source = (await local.manager.createTab())!;
  const hydration = holdHistory(plugin, 'cross-view');
  const navigation = local.manager.openConversation('cross-view');
  await hydration.started;
  const close = other.manager.closeTab('other-target');
  hydration.release();
  await Promise.all([navigation, close]);
  expect(local.manager.getActiveTab()).toMatchObject({ id: source.id, conversationId: 'cross-view' });
});

it('does not treat a close-claimed cold tab in another view as the owner', async () => {
  const { plugin, other, local } = await crossView();
  const localTab = (await local.manager.createTab())!;
  // Its inactive restored identity can be closed without ever constructing a provider runtime.
  const close = other.manager.closeTab('other-target');
  await local.manager.openConversation('cross-view');
  await close;
  expect(local.manager.getActiveTab()).toMatchObject({ id: localTab.id, conversationId: 'cross-view' });
  expect(other.manager.getTab('other-target')).toBeNull();
  expect(plugin.pool.getAttachment('cross-view')?.runtime).toBe(local.manager.getActiveTab()?.session.runtime);
});

it.each([false, true])('honors the latest navigation after an attached owner finishes closing (cross-view: %s)', async crossViewOwner => {
  const plugin = await createPlugin();
  const local = await createManager(plugin);
  const owner = crossViewOwner ? await createManager(plugin) : local;
  const target = (await owner.manager.createTab('closing'))!;
  await owner.manager.createTab();
  if (crossViewOwner) await local.manager.createTab();
  const cleaning = deferred<void>();
  const cleaned = deferred<void>();
  const remove = target.dom.inputEl.removeEventListener.bind(target.dom.inputEl);
  vi.spyOn(target.dom.inputEl, 'removeEventListener').mockImplementationOnce(async (...args) => {
    cleaning.resolve();
    await cleaned.promise;
    remove(...args);
  });
  const close = owner.manager.closeTab(target.id);
  await cleaning.promise;
  const revealing = deferred<void>();
  const attachment = plugin.pool.getAttachment('closing')!;
  const reveal = attachment.owner.reveal.bind(attachment.owner);
  vi.spyOn(attachment.owner, 'reveal').mockImplementation((isCurrent, options) => { revealing.resolve(); return reveal(isCurrent, options); });
  const first = local.manager.openConversation('closing');
  await revealing.promise;
  const latest = local.manager.openConversation('latest');
  cleaned.resolve();
  await Promise.all([close, first, latest]);
  expect(local.manager.getActiveTab()?.conversationId).toBe('latest');
  expect(owner.manager.getTab(target.id)).toBeNull();
  expect(plugin.pool.getAttachment('closing')).toBeNull();
});

it('joins a close whose successor activation is waiting for history, then reopens the released session', async () => {
  const { manager, plugin } = await createManager();
  const successor = (await manager.createTab('successor', undefined, { activate: false }))!;
  const closing = (await manager.createTab('closing'))!;
  const hydration = holdHistory(plugin, 'successor');
  const close = manager.closeTab(closing.id);
  await hydration.started;
  const navigation = manager.openConversation('closing');
  hydration.release();
  await Promise.all([close, navigation]);
  expect(manager.getActiveTab()).toMatchObject({ id: successor.id, conversationId: 'closing' });
  expect(closing.dom.contentEl.isConnected).toBe(false);
});

it('reopens locally after an already attached owner in another view completes its close', async () => {
  const plugin = await createPlugin();
  const other = await createManager(plugin);
  const closing = (await other.manager.createTab('cross-view'))!;
  await other.manager.createTab();
  const local = await createManager(plugin);
  const source = (await local.manager.createTab())!;
  const close = other.manager.closeTab(closing.id);
  await local.manager.openConversation('cross-view');
  await close;
  expect(local.manager.getActiveTab()).toMatchObject({ id: source.id, conversationId: 'cross-view' });
  expect(other.manager.getTab(closing.id)).toBeNull();
  expect(plugin.pool.getAttachment('cross-view')?.runtime).toBe(local.manager.getActiveTab()?.session.runtime);
});

it('does not join its own close while a duplicate cold successor tries to reveal that attachment', async () => {
  const { manager } = await createManager();
  await manager.restoreState({ openTabs: [
    { tabId: 'one', conversationId: 'same-conversation' },
    { tabId: 'two', conversationId: 'same-conversation' },
  ], activeTabId: 'one' });
  await expect(manager.closeTab('one')).resolves.toBe(false);
  expect(manager.getActiveTabId()).toBe('one');
  expect(manager.getTab('one')?.session.runtime.acceptsIntents).toBe(true);
});

it('keeps recovered input when a new compact tab is superseded during hydration', async () => {
  const { manager, plugin } = await createManager();
  await manager.createTab('first');
  const target = plugin.pool.ensure({ conversationId: 'recover', providerId: 'claude', draftModel: null });
  target.drafts.restore('main', { content: 'unsent' });
  const hydration = holdHistory(plugin, 'recover');
  const opening = manager.openConversation('recover', { preferNewTab: true });
  await hydration.started;
  const next = manager.openConversation('second');
  hydration.release();
  await Promise.all([opening, next]);
  expect(manager.getActiveTab()?.conversationId).toBe('second');
  await manager.openConversation('recover', { preferNewTab: true });
  expect(manager.getActiveTab()?.controllers.drafts.capture('main').content).toBe('unsent');
});
