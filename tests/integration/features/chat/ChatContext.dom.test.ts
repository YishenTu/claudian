/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { nextAnimationFrame, useNextTaskAnimationFrames } from '@test/helpers/dom/animationFrames';
import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { chat, member, NARROW, openContextView, WIDE } from '@test/helpers/features/chat/ChatContextViewFixture';
import { registerChatTestProvider } from '@test/helpers/features/chat/ChatProviderFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Menu, Notice, Scope, TFile } from 'obsidian';

import type { ClaudianSettings } from '@/core/types';
import { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';
import { ZenModePanel } from '@/features/chat/zen/ZenModePanel';

type View = Awaited<ReturnType<typeof openContextView>>;

let provider: ReturnType<typeof registerChatTestProvider>;

beforeEach(() => {
  useNextTaskAnimationFrames();
  provider = registerChatTestProvider('claude');
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const experiment = (enabled: boolean): Partial<ClaudianSettings> => ({ enableExperimentalChat: enabled });
const PROJECT = /^Project: /;
const MARK = { name: 'Quick Chat' };

function chooseFromMenu(title: string): void {
  fireEvent.click(within(document.body).getByRole('menuitemradio', { name: title }));
}

/** jsdom applies no stylesheet, so leave out the tabs the view hides. */
const inActiveChat = (h: View) => (el: HTMLElement) => el.closest('.claudian-tab-content') === null
  || h.manager.getActiveTab()!.dom.contentEl.contains(el);
const projectButtons = (h: View) => within(h.contentEl).queryAllByRole('button', { name: PROJECT }).filter(inActiveChat(h));
const projectButton = (h: View) => {
  const buttons = projectButtons(h);
  expect(buttons).toHaveLength(1);
  return buttons[0];
};
/** Where the active chat's context row is: above the transcript, either side of the editor, or hidden. */
function placement(h: View): 'header' | 'footer' | 'draft' | null {
  const row = within(h.panel()).queryAllByRole('group', { name: 'Chat context' }).find(inActiveChat(h));
  if (!row) return null;
  const { inputComposerEl, inputWrapper, messagesEl: transcript } = h.manager.getActiveTab()!.dom;
  if (inputComposerEl.contains(row)) {
    return row.compareDocumentPosition(inputWrapper) & Node.DOCUMENT_POSITION_FOLLOWING ? 'draft' : 'footer';
  }
  expect(row.compareDocumentPosition(transcript) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  return 'header';
}
const section = (h: View, name: 'Artifacts' | 'Context') => within(h.sidebar()).queryByRole('group', { name });
const editableNote = (path: string) => ({ kind: 'context', editable: true, files: [{ path }] });
const rowNames = (el: HTMLElement) => within(el).getAllByRole('button').map(row => row.textContent);

function chooseProjectChat(kind: string): void {
  type Choice = { title: string; clickHandler: () => void };
  const menu = (Menu as unknown as { instances: { items: Choice[] }[] }).instances.at(-1)!;
  expect(menu.items.map(item => item.title)).toEqual(['New chat', 'Quick Chat']);
  menu.items.find(item => item.title === kind)!.clickHandler();
}

describe('New and Quick Chat', () => {
  const starts: [string, number, (h: View) => void][] = [
    ['the sidebar New', WIDE, h => fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'New' }))],
    ['New tab', NARROW, h => fireEvent.click(within(h.panel()).getByRole('button', { name: 'New tab' }))],
    ['New conversation', NARROW, h => {
      fireEvent.click(within(h.panel()).getByRole('button', { name: 'New conversation' }));
      if (h.plugin.settings.enableExperimentalChat) fireEvent.click(within(document.body).getByRole('menuitem', { name: 'New chat' }));
    }],
    ['the zen New', NARROW, h => h.view.startZenConversation()],
  ];

  it.each(starts.flatMap(([name, width, start]) => [[name, width, true, start] as const, [name, width, false, start] as const]))(
    '%s starts the default kind of chat, keeping the project (width %i, experiment %s)', async (_name, width, enabled, start) => {
      const h = await openContextView({ width, settings: experiment(enabled), chats: [chat('inside', { projectId: 'launch' }), chat('outside')] });
      for (const [id, projectId] of [['inside', 'launch'], ['outside', undefined]] as const) {
        await h.open(id);
        start(h);
        await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBeNull());
        expect(h.context()).toEqual({ phase: 'editable', projectId, ...(enabled ? { chatRole: 'orchestrator' } : {}) });
      }
      expect(h.chats.map(item => item.chatMembership)).toEqual([undefined, undefined]);
    });

  async function pendingWorker(width = NARROW) {
    const worker = chat('worker', { chatMembership: { phase: 'pending', role: 'worker' } });
    const h = await openContextView({ width, settings: experiment(true), chats: [worker] });
    await h.open('worker');
    return {
      h,
      restore: () => {
        h.plugin.ensureConversationMetadataLoaded = async () => {
          h.chats[0] = chat('worker', { projectId: 'launch', chatMembership: member('owner', 'worker') });
          h.publisher.notifyConversationListChanged();
        };
      },
    };
  }

  it.each(starts)('%s resolves a pending worker before inheriting its project', async (_name, width, start) => {
    const { h, restore } = await pendingWorker(width);
    restore();
    start(h);
    await waitFor(() => expect(h.context().phase).toBe('editable'));
    expect(h.context().projectId).toBe('launch');
  });

  it('keeps newer navigation when a delayed Quick Chat recovers its project', async () => {
    const { h } = await pendingWorker(WIDE);
    const other = chat('other');
    h.chats.push(other);
    const retry = deferred<void>();
    const loading = deferred<void>();
    const hydration = deferred<void>();
    h.plugin.ensureConversationMetadataLoaded = async ids => {
      if (!ids.includes('worker')) return;
      await retry.promise;
      h.chats[0] = chat('worker', { projectId: 'launch', chatMembership: member('owner', 'worker') });
      h.publisher.notifyConversationListChanged();
    };
    const read = h.plugin.getConversationById;
    h.plugin.getConversationById = async id => {
      if (id === other.id) {
        loading.resolve();
        await hydration.promise;
      }
      return read(id);
    };
    const draft = h.manager.createNewConversation({ kind: 'new-chat', chatKind: 'quick' });
    const opening = h.open(other.id);
    await loading.promise;
    retry.resolve();
    await nextAnimationFrame();
    hydration.resolve();
    await Promise.all([draft, opening]);
    expect(h.manager.getActiveTab()?.conversationId).toBe(other.id);
  });

  it('preserves a worker and its unsent input if New cannot resolve its project', async () => {
    const { h } = await pendingWorker();
    const tab = h.manager.getActiveTab()!;
    tab.dom.inputEl.value = 'Keep this draft';
    fireEvent.input(tab.dom.inputEl);
    vi.mocked(Notice).mockClear();
    await h.view.startNewConversation();
    expect(h.manager.getActiveTab()).toBe(tab);
    expect(tab.dom.inputEl.value).toBe('Keep this draft');
    expect(vi.mocked(Notice).mock.calls.map(([text]) => text)).toEqual([expect.stringContaining('orchestrator')]);
  });

  it('does not open a delayed project menu over another tab', async () => {
    const worker = chat('worker', { chatMembership: { phase: 'pending', role: 'worker' } });
    const h = await openContextView({ settings: experiment(true), chats: [worker] });
    const first = h.manager.getActiveTab()!;
    await h.manager.createTab('worker');
    const retry = deferred<void>();
    const load = vi.fn(async () => {
      await retry.promise;
      h.chats[0] = chat('worker', { projectId: 'launch', chatMembership: member('owner', 'worker') });
      h.publisher.notifyConversationListChanged();
    });
    h.plugin.ensureConversationMetadataLoaded = load;
    fireEvent.click(projectButton(h));
    expect(load).toHaveBeenCalledWith(['worker']);
    await h.manager.switchToTab(first.id);
    retry.resolve();
    await nextAnimationFrame();
    expect(h.manager.getActiveTab()).toBe(first);
    expect(within(document.body).queryByRole('menuitemradio', { name: 'No project' })).toBeNull();
    expect(h.store.setConversationsPlacement).not.toHaveBeenCalled();
  });

  it('only offers project moves after a pending worker recovers its project', async () => {
    const { h, restore } = await pendingWorker();
    const button = projectButton(h);
    expect(button.textContent).toBe('Unavailable');
    vi.mocked(Notice).mockClear();
    fireEvent.click(button);
    await waitFor(() => expect(vi.mocked(Notice).mock.calls.at(-1)?.[0]).toEqual(expect.stringContaining('orchestrator')));
    expect(within(document.body).queryByRole('menuitemradio', { name: 'No project' })).toBeNull();
    restore();
    fireEvent.click(button);
    const launch = await within(document.body).findByRole('menuitemradio', { name: 'Launch' });
    expect(launch.getAttribute('aria-checked')).toBe('true');
    expect(button.textContent).toBe('Launch');
    expect(h.store.setConversationsPlacement).not.toHaveBeenCalled();
  });

  it.each([true, false])('starts the default kind from /new and a project\'s own New (experiment %s)', async enabled => {
    const h = await openContextView({ width: WIDE, settings: experiment(enabled), chats: [chat('outside')] });
    const role = enabled ? 'orchestrator' : undefined;
    await h.open('outside');
    fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'New session in Launch' }));
    if (enabled) chooseProjectChat('New chat');
    await waitFor(() => expect(h.context().projectId).toBe('launch'));
    expect(h.context().chatRole).toBe(role);

    await h.open('outside');
    const tab = h.manager.getActiveTab()!;
    tab.controllers.drafts.restore('main', { content: '/new' });
    await tab.controllers.inputController.sendMessage();
    await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBeNull());
    expect(h.context()).toEqual({ phase: 'editable', projectId: undefined, ...(enabled ? { chatRole: role } : {}) });
  });

  it.each([NARROW, WIDE])('starts /quick-chat in the current project with an editable link at width %i', async width => {
    const h = await openContextView({
      width, settings: experiment(true), files: ['Plan.md'], activeFile: 'Plan.md',
      chats: [chat('inside', { projectId: 'launch', chatMembership: member('inside', 'orchestrator') }), chat('outside')],
    });
    for (const [id, projectId] of [['inside', 'launch'], ['outside', undefined]] as const) {
      await h.open(id);
      const tab = h.manager.getActiveTab()!;
      const count = h.manager.getTabCount();
      tab.controllers.drafts.restore('main', { content: '/quick-chat' });
      await tab.controllers.inputController.sendMessage();
      expect(h.manager.getActiveTab()!.conversationId).toBeNull();
      expect(h.context()).toEqual({ phase: 'editable', projectId });
      expect(h.manager.getActiveTab()!.chatContext.readFiles()).toMatchObject(editableNote('Plan.md'));
      expect(h.manager.getTabCount()).toBe(count);
    }
  });

  it.each([true, false])('chooses Quick Chat from narrow New in the same tab and project (%s)', async position => {
    const h = await openContextView({
      width: NARROW, settings: { ...experiment(true), showChatTitle: position },
      chats: [chat('inside', { projectId: 'launch' })],
    });
    await h.open('inside');
    const view = within(document.body);
    const id = h.manager.getActiveTabId();
    const button = within(h.panel()).getByRole('button', { name: 'New conversation' });
    fireEvent.click(button);
    const menu = view.getByRole('menu', { name: 'New conversation' });
    expect(h.manager.getActiveTab()!.conversationId).toBe('inside');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'New chat' }));
    expect(await axe(menu)).toHaveNoViolations();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    const quick = within(menu).getByRole('menuitem', MARK);
    expect(document.activeElement).toBe(quick);
    fireEvent.click(quick);
    expect(view.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBeNull());
    expect(h.manager.getActiveTabId()).toBe(id);
    expect(h.context()).toEqual({ phase: 'editable', projectId: 'launch' });
    expect(within(h.panel()).getAllByRole('img', MARK).filter(inActiveChat(h))).toHaveLength(1);
  });

  it('closes the narrow New menu on Escape, a layout change or disabling the experiment', async () => {
    const h = await openContextView({ width: NARROW, settings: experiment(false), chats: [chat('inside')] });
    await h.open('inside');
    const view = within(document.body);
    const button = within(h.panel()).getByRole('button', { name: 'New conversation' });
    expect(button.hasAttribute('aria-haspopup')).toBe(false);
    await h.fixture.host.mutateSettings(settings => { settings.enableExperimentalChat = true; });
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    const open = () => {
      fireEvent.click(button);
      expect(view.getByRole('menuitem', MARK)).toBeDefined();
    };
    open();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toBe(button);
    expect(view.queryByRole('menu')).toBeNull();
    open();
    await h.resize(WIDE);
    expect(view.queryByRole('menu')).toBeNull();
    await h.resize(NARROW);
    open();
    await h.fixture.host.mutateSettings(settings => { settings.enableExperimentalChat = false; });
    expect(view.queryByRole('menu')).toBeNull();
    expect(button.hasAttribute('aria-haspopup')).toBe(false);
    expect(h.manager.getActiveTab()!.conversationId).toBe('inside');
    fireEvent.click(button);
    await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBeNull());
    expect(h.context().chatRole).toBeUndefined();
  });

  it('opens a blank view as the default kind of chat', async () => {
    const h = await openContextView({ settings: experiment(true) });
    expect(h.context().chatRole).toBe('orchestrator');
    expect(within(h.panel()).queryByRole('img', MARK)).toBeNull();
  });

  it('starts a Quick Chat in the same project from the feather, only while the experiment is on', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(false), chats: [chat('inside', { projectId: 'launch' })] });
    await h.open('inside');
    const feather = () => within(h.sidebar()).queryByRole('button', MARK);
    expect(within(h.sidebar()).getByRole('button', { name: 'New' })).toBeDefined();
    expect(feather()).toBeNull();
    const mail = within(h.sidebar()).getByRole('button', { name: 'New mail' });

    await h.fixture.host.mutateSettings(settings => { settings.enableExperimentalChat = true; });
    await waitFor(() => expect(feather()).not.toBeNull());
    expect(within(h.sidebar()).getByRole('button', { name: 'New' }).compareDocumentPosition(feather()!)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(feather()!.nextElementSibling).toBe(mail);
    fireEvent.click(feather()!);
    await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBeNull());
    expect(h.context()).toEqual({ phase: 'editable', projectId: 'launch' });
    // New from the blank Quick Chat is the default kind again, not the same draft.
    fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'New' }));
    await waitFor(() => expect(h.context().chatRole).toBe('orchestrator'));

    await h.fixture.host.mutateSettings(settings => { settings.enableExperimentalChat = false; });
    await waitFor(() => expect(feather()).toBeNull());
  });

  it('marks only Quick Chat rows, and none while the experiment is off', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), chats: [
      chat('quick'), chat('task', { chatMembership: member('task', 'orchestrator') }),
    ] });
    await nextAnimationFrame();
    const marked = () => [...h.sidebar().querySelectorAll('.claudian-history-item')]
      .filter(row => row.querySelector('.claudian-session-quick-mark')).map(row => row.getAttribute('data-conversation-id'));
    expect(within(h.sidebar()).getByText('task')).toBeDefined();
    expect(marked()).toEqual(['quick']);
    expect(within(h.sidebar()).getByText('quick').closest('[role="button"]')!.getAttribute('aria-description')).toBe('Quick Chat');

    await h.fixture.host.mutateSettings(settings => { settings.enableExperimentalChat = false; });
    await waitFor(() => expect(marked()).toEqual([]));
    expect(within(h.sidebar()).getByText('quick')).toBeDefined();
  });
});

describe('where the chat context shows', () => {
  it.each([
    [false, true], [false, false], [true, true], [true, false],
  ] as const)('narrow keeps the footer from draft to existing chat (title %s, experiment %s)', async (chosen, enabled) => {
    const h = await openContextView({ settings: { ...experiment(enabled), showChatTitle: chosen }, chats: [
      chat('quick', { title: 'Train to Kyoto' }),
      chat('task', { title: 'Seed swap', projectId: 'launch', chatMembership: member('task', 'orchestrator') }),
    ] });
    const title = (name: string) => within(h.panel()).queryByRole('heading', { name });
    const check = (project: string, name: string, quick: boolean) => {
      expect(placement(h)).toBe('footer');
      expect(projectButton(h).textContent).toBe(project);
      expect(within(h.welcome()).queryByRole('button')).toBeNull();
      expect(title(name) !== null).toBe(chosen && name !== 'New chat');
      expect(within(h.panel()).queryAllByRole('img', MARK)).toHaveLength(quick && enabled ? 1 : 0);
    };
    check('No project', 'New chat', false);
    await h.open('quick');
    check('No project', 'Train to Kyoto', true);
    await h.open('task');
    check('Launch', 'Seed swap', false);
    expect(await axe(within(h.panel()).getByRole('group', { name: 'Chat context' }))).toHaveNoViolations();
  });

  it('keeps the current title above the transcript through renames, toggles and width changes', async () => {
    const h = await openContextView({ chats: [chat('one', { title: 'First title' })] });
    await h.open('one');
    const panel = within(h.panel());
    const heading = panel.getByRole('heading', { name: 'First title' });
    const messages = h.manager.getActiveTab()!.dom.messagesEl;
    expect(heading.compareDocumentPosition(messages) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(placement(h)).toBe('footer');
    h.chats[0].title = 'Updated title';
    h.publisher.notifyConversationListChanged();
    await waitFor(() => expect(heading.textContent).toBe('Updated title'));
    const project = projectButton(h);
    project.focus();
    await h.fixture.host.mutateSettings(settings => { settings.showChatTitle = false; });
    expect(panel.queryByRole('heading', { name: 'Updated title' })).toBeNull();
    expect(document.activeElement).toBe(project);
    await h.fixture.host.mutateSettings(settings => { settings.showChatTitle = true; });
    expect(panel.getByRole('heading', { name: 'Updated title' })).toBeDefined();
    await h.resize(WIDE);
    expect(panel.queryByRole('heading', { name: 'Updated title' })).toBeNull();
    expect(placement(h)).toBeNull();
    await h.resize(NARROW);
    expect(panel.getByRole('heading', { name: 'Updated title' })).toBeDefined();
  });

  it('wide shows one row above the editor for drafts only', async () => {
    const h = await openContextView({ width: WIDE, settings: { ...experiment(true), showChatTitle: true }, chats: [
      chat('quick', { projectId: 'launch' }),
    ] });
    const context = () => within(h.manager.getActiveTab()!.dom.inputComposerEl).getByRole('group', { name: 'Chat context' });
    expect(placement(h)).toBe('draft');
    expect(rowNames(context())).toEqual(['No project']);
    expect(within(context()).queryByRole('img', MARK)).toBeNull();
    expect(within(h.welcome()).queryByRole('button')).toBeNull();
    fireEvent.click(within(h.sidebar()).getByRole('button', MARK));
    await waitFor(() => expect(h.context().chatRole).toBeUndefined());
    expect(placement(h)).toBe('draft');
    const mark = within(context()).getByRole('img', MARK);
    const project = projectButton(h);
    const link = within(context()).getByRole('button', { name: 'Link content' });
    expect(project.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(link.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(link.textContent).toBe('None');
    expect(await axe(context())).toHaveNoViolations();

    await h.open('quick');
    expect(placement(h)).toBeNull();
    expect(projectButtons(h)).toEqual([]);
    expect(within(h.panel()).queryByRole('img', MARK)).toBeNull();
  });

  it('keeps the feather after the link in the narrow footer and wide draft independently of title visibility', async () => {
    const path = 'Notes/Plan.md';
    const h = await openContextView({
      width: WIDE, settings: experiment(true), files: [path], activeFile: path,
      chats: [chat('quick', { projectId: 'launch', linkedContentPath: path })],
    });
    const row = () => within(within(h.panel()).getAllByRole('group', { name: 'Chat context' }).find(inActiveChat(h))!);
    const check = (position: 'draft' | 'footer') => {
      expect(placement(h)).toBe(position);
      const project = row().getByRole('button', { name: PROJECT });
      const link = row().getByRole('button', { name: 'Linked content: Notes/Plan.md' });
      const mark = row().getByRole('img', MARK);
      const items = [project, link, mark];
      for (const [i, item] of items.slice(1).entries()) {
        expect(items[i].compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    };
    await h.manager.viewerSlot.startDraft({});
    check('draft');
    await h.resize(NARROW);
    check('footer');
    projectButton(h).focus();
    await h.fixture.host.mutateSettings(s => { s.showChatTitle = true; });
    check('footer');
    expect(document.activeElement).toBe(projectButton(h));
    await h.fixture.host.mutateSettings(s => { s.showChatTitle = false; });
    await h.open('quick');
    check('footer');
  });

  it.each([true, false])('removes the wide row on first send (experiment %s)', async enabled => {
    const h = await openContextView({ width: WIDE, settings: experiment(enabled) });
    const created = chat('created', enabled ? { chatMembership: member('created', 'orchestrator') } : {});
    vi.spyOn(h.plugin, 'renameConversation').mockResolvedValue(undefined);
    let duringCreation: ReturnType<typeof placement> | undefined;
    vi.spyOn(h.plugin, 'createConversation').mockImplementation(async () => {
      duringCreation = placement(h);
      h.chats.push(created);
      return created;
    });
    const tab = h.manager.getActiveTab()!;
    tab.controllers.drafts.restore('main', { content: 'Start' });
    expect(placement(h)).toBe('draft');
    const sending = tab.controllers.inputController.sendMessage();
    await waitFor(() => expect(provider.sessions[0]?.runs).toHaveLength(1));
    provider.sessions[0].runs[0].complete();
    await sending;
    expect(duringCreation).toBeNull();
    expect(tab.conversationId).toBe('created');
    expect(placement(h)).toBeNull();
    expect(projectButtons(h)).toEqual([]);
  });

  it('keeps the draft, its project and its link when the preference or the width changes', async () => {
    const h = await openContextView({ settings: experiment(false), files: ['Notes/Plan.md'] });
    const draft = () => h.manager.getActiveTab()!;
    draft().dom.inputEl.value = 'Unsent words';
    fireEvent.input(draft().dom.inputEl);
    draft().controllers.conversationController.selectProject('launch');
    draft().linkedContent.selectExplicit('Notes/Plan.md');
    const intact = () => {
      expect(draft().dom.inputEl.value).toBe('Unsent words');
      expect(projectButton(h).textContent).toBe('Launch');
      expect(draft().ui.linkedContentController.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Notes/Plan.md' });
    };
    const original = draft();
    const model = within(h.panel()).getByRole('button', { name: /^Model/ });
    for (const next of [false, true, false]) {
      await h.fixture.host.mutateSettings(settings => { settings.showChatTitle = next; });
      expect(placement(h)).toBe('footer');
      intact();
      expect(draft()).toBe(original);
      expect(h.panel().contains(model)).toBe(true);
    }
    await h.resize(WIDE);
    expect(placement(h)).toBe('draft');
    intact();
    const link = { name: 'Linked content: Notes/Plan.md' };
    expect(within(section(h, 'Context')!).getByRole('button', link)).toBeDefined();
    expect(within(h.panel()).getByRole('button', link).textContent).toBe('Plan');
    await h.resize(NARROW);
    expect(placement(h)).toBe('footer');
    expect(within(h.welcome()).queryByRole('button', link)).toBeNull();
    expect(within(h.panel()).getByRole('button', link)).toBeDefined();
    intact();
  });

  it.each(['archived', 'deleted'] as const)('returns a draft to No project for good once its project is %s', async change => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), chats: [chat('one')] });
    const launch = h.projects.get('launch')!;
    const makeUnavailable = () => {
      if (change === 'archived') h.projects.put({ ...launch, isArchived: true });
      else h.projects.remove(launch.id);
    };
    const chooseLaunch = () => {
      fireEvent.click(projectButton(h));
      chooseFromMenu('Launch');
      expect(projectButton(h).textContent).toBe('Launch');
    };
    chooseLaunch();
    h.projects.put({ ...launch, isPinned: true });
    expect(h.context().projectId).toBe('launch');
    makeUnavailable();
    expect(projectButton(h).textContent).toBe('No project');
    h.projects.put(launch);
    expect(projectButton(h).textContent).toBe('No project');
    expect(h.context()).toEqual({ phase: 'editable', projectId: undefined, chatRole: 'orchestrator' });

    // A draft the user navigated away from has no composer to refresh, yet New returns to it.
    chooseLaunch();
    const draft = h.manager.getActiveTab()!;
    draft.dom.inputEl.value = 'Unsent words';
    fireEvent.input(draft.dom.inputEl);
    const session = draft.session.runtime;
    await h.open('one');
    makeUnavailable();
    h.projects.put(launch);
    expect(session.model.conversationController.context.projectId).toBeUndefined();
    expect(session.drafts.isEmpty).toBe(false);
  });

  it('ignores a project archived while the menu offering it was open', async () => {
    const h = await openContextView();
    const launch = h.projects.get('launch')!;
    fireEvent.click(projectButton(h));
    h.projects.put({ ...launch, isArchived: true });
    chooseFromMenu('Launch');
    h.projects.put(launch);
    expect(projectButton(h).textContent).toBe('No project');
  });

  it('starts outside a project archived while its New menu was open', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), chats: [chat('one')] });
    await h.open('one');
    const launch = h.projects.get('launch')!;
    fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'New session in Launch' }));
    h.projects.put({ ...launch, isArchived: true });
    chooseProjectChat('New chat');
    await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBeNull());
    expect(h.context()).toMatchObject({ phase: 'editable', chatRole: 'orchestrator' });
    h.projects.put(launch);
    expect(h.context().projectId).toBeUndefined();
  });

  it('does not return an archived project to a draft whose first turn failed', async () => {
    const h = await openContextView();
    const { conversationController } = h.manager.getActiveTab()!.controllers;
    conversationController.selectProject('launch');
    expect(conversationController.freezeDraftContext()).toEqual({ projectId: 'launch' });
    h.projects.put({ ...h.projects.get('launch')!, isArchived: true });
    conversationController.releaseDraftContext();
    expect(projectButton(h).textContent).toBe('No project');
  });

  describe('archiving a task from the sidebar', () => {
    const openTasks = async () => {
      const inTask = (id: string, overrides: Parameters<typeof chat>[1] = {}) => chat(id, {
        chatMembership: member(id, 'orchestrator', 'Swap'), ...overrides,
      });
      const h = await openContextView({
        width: WIDE, settings: experiment(true), files: ['Swap/Task.md'],
        chats: [
          inTask('outside'), inTask('pinned', { isPinned: true }), inTask('inside', { projectId: 'launch' }),
          chat('worker', { chatMembership: member('outside', 'worker', 'Swap'), origin: { kind: 'session-tool', conversationId: 'outside' } }),
          chat('other'),
        ],
      });
      /** The same folder is one task in the project and another outside it, listed after Projects. */
      const newButton = (place: 'project' | 'sessions') => {
        const buttons = within(h.sidebar()).getAllByRole('button', { name: 'New chat in Swap' });
        expect(buttons).toHaveLength(2);
        return buttons[place === 'project' ? 0 : 1];
      };
      const startDraft = async (place: 'project' | 'sessions') => {
        fireEvent.click(newButton(place));
        await waitFor(() => {
          const { phase, taskFolderPath, projectId } = h.context();
          expect([phase, taskFolderPath, projectId]).toEqual(['editable', 'Swap', place === 'project' ? 'launch' : undefined]);
        });
      };
      const archiveTask = (place: 'project' | 'sessions') => {
        fireEvent.contextMenu(newButton(place).parentElement!);
        const menu = (Menu as unknown as { instances: { items: { title: string; clickHandler: () => void }[] }[] }).instances.at(-1)!;
        expect(menu.items.map(item => item.title)).toEqual(['Archive all sessions']);
        menu.items[0].clickHandler();
      };
      const archived = () => h.chats.filter(({ isArchived }) => isArchived).map(({ id }) => id).sort();
      return { h, startDraft, archiveTask, archived };
    };

    it.each([
      { place: 'sessions', members: ['outside', 'pinned', 'worker'], elsewhere: 'project' },
      { place: 'project', members: ['inside'], elsewhere: 'sessions' },
    ] as const)('archives only the $place task and takes its draft out of the task', async ({ place, members, elsewhere }) => {
      const { h, startDraft, archiveTask, archived } = await openTasks();
      await startDraft(place);
      archiveTask(place);
      await waitFor(() => expect(h.context().taskFolderPath).toBeUndefined());
      expect(archived()).toEqual(members);
      const { phase, chatRole, projectId } = h.context();
      expect([phase, chatRole, projectId]).toEqual(['editable', 'orchestrator', place === 'project' ? 'launch' : undefined]);

      // Restoring the task does not bring it back.
      await h.plugin.conversationLifecycle.restore(members);
      h.publisher.notifyConversationListChanged();
      expect(h.context().taskFolderPath).toBeUndefined();

      // The same folder elsewhere is a different task.
      await startDraft(elsewhere);
      archiveTask(place);
      await waitFor(() => expect(archived()).toEqual(members));
      await nextAnimationFrame();
      expect(h.context().taskFolderPath).toBe('Swap');
    });

    it('keeps a draft in its task while a running session stays active there', async () => {
      const { h, startDraft, archiveTask, archived } = await openTasks();
      vi.spyOn(SessionRuntimePool.prototype, 'isRunning').mockImplementation(id => id === 'worker');
      await startDraft('sessions');
      archiveTask('sessions');
      await waitFor(() => expect(archived()).toEqual(['outside', 'pinned']));
      await nextAnimationFrame();
      expect(h.context().taskFolderPath).toBe('Swap');
    });
  });

  it('chooses a draft\'s project, and moves a started chat without touching its transcript or draft', async () => {
    const h = await openContextView({ settings: experiment(true), chats: [chat('one', { messages: [
      { id: 'm', role: 'user', content: 'Kept message', timestamp: testDate().getTime() },
    ] })] });
    fireEvent.click(projectButton(h));
    chooseFromMenu('Launch');
    expect(h.context()).toMatchObject({ projectId: 'launch', chatRole: 'orchestrator' });
    expect(projectButton(h).textContent).toBe('Launch');
    fireEvent.click(projectButton(h));
    chooseFromMenu('No project');
    expect(projectButton(h).textContent).toBe('No project');
    expect(h.store.setConversationsPlacement).not.toHaveBeenCalled();

    await h.open('one');
    const tab = h.manager.getActiveTab()!;
    tab.dom.inputEl.value = 'Unsent words';
    fireEvent.input(tab.dom.inputEl);
    fireEvent.click(projectButton(h));
    chooseFromMenu('Ops');
    await waitFor(() => expect(projectButton(h).textContent).toBe('Ops'));
    expect(h.store.setConversationsPlacement).toHaveBeenCalledWith(['one'], { projectId: 'ops' });
    expect(h.manager.getActiveTab()).toBe(tab);
    expect(within(tab.dom.messagesEl).getByText('Kept message')).toBeDefined();
    expect(tab.dom.inputEl.value).toBe('Unsent words');
    fireEvent.click(projectButton(h));
    chooseFromMenu('No project');
    await waitFor(() => expect(projectButton(h).textContent).toBe('No project'));
  });
});

describe('files', () => {
  const files = ['Swap/Task.md', 'Swap/Run of show.md', 'Swap/Room.html', 'Swap/Sub/Rota.md', 'Notes/Brief.md', 'Notes/Programme.md', 'Notes/Other.md'];
  const links = { 'Notes/Brief.md': ['Swap/Task.md'], 'Notes/Programme.md': ['Swap/Run of show.md'], 'Notes/Other.md': ['Notes/Brief.md'] };
  const owner = (linkedContentPath?: string) => chat('owner', { linkedContentPath, chatMembership: member('owner', 'orchestrator', 'Swap') });
  const worker = () => chat('worker', { origin: { kind: 'session-tool', conversationId: 'owner' }, chatMembership: member('owner', 'worker', 'Swap') });
  const quick = () => chat('quick', { linkedContentPath: 'Notes/Brief.md' });

  it('does not offer a task start for a file occupying the registered path', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), files: ['Swap'], chats: [owner()] });
    await h.open('owner');
    const sidebar = within(h.sidebar());
    expect(sidebar.getByText('Swap')).toBeTruthy();
    expect(sidebar.queryByRole('button', { name: 'New chat in Swap' })).toBeNull();
  });

  it('returns unsent input if the folder disappears before the first send', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), files, chats: [owner()] });
    await h.open('owner');
    fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'New chat in Swap' }));
    await waitFor(() => expect(h.context().phase).toBe('editable'));
    const tab = h.manager.getActiveTab()!;
    tab.controllers.drafts.restore('main', { content: 'Continue the task' });
    const create = vi.spyOn(h.plugin, 'createConversation').mockRejectedValue(new Error('Unexpected creation'));
    const vault = h.plugin.app.vault;
    const lookup = vault.getAbstractFileByPath.bind(vault);
    vi.spyOn(vault, 'getAbstractFileByPath').mockImplementation(path => path === 'Swap' ? null : lookup(path));
    vi.mocked(Notice).mockClear();
    await tab.controllers.inputController.sendMessage();
    expect(create).not.toHaveBeenCalled();
    expect(vi.mocked(Notice).mock.calls.at(-1)?.[0]).toEqual(expect.stringContaining('Could not find Swap'));
    expect(h.context()).toMatchObject({ phase: 'editable', taskFolderPath: 'Swap' });
    expect(tab.dom.inputEl.value).toBe('Continue the task');
  });

  async function checkWideArtifacts(h: View) {
    await waitFor(() => expect(section(h, 'Artifacts')?.textContent).toContain('Run of show'));
    const shortcut = within(h.manager.getActiveTab()!.dom.inputComposerEl).getByRole('button', { name: 'Artifacts · Swap' });
    fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'Mail & Schedule' }));
    expect(section(h, 'Artifacts')).toBeNull();
    fireEvent.click(shortcut);
    expect(section(h, 'Artifacts')!.contains(document.activeElement)).toBe(true);
  }

  async function checkNarrowArtifacts(h: View) {
    await waitFor(() => expect(h.contentEl.querySelector('.claudian-history-menu.visible')).toBeNull());
    fireEvent.click(within(h.panel()).getByRole('button', { name: 'Artifacts' }));
    expect(within(document.body).getByRole('menuitem', { name: 'Swap/Room.html' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  }

  it.each([WIDE, NARROW])('starts from a project, task folder or linked note with the right scope at %i', async width => {
    const h = await openContextView({
      width, settings: experiment(true), files,
      chats: [
        chat('task', { projectId: 'launch', chatMembership: member('task', 'orchestrator', 'Swap') }),
        chat('about', { projectId: 'launch', linkedContentPath: 'Notes/Other.md' }),
        chat('outside'),
      ],
    });
    const list = () => {
      if (width === WIDE) return within(h.sidebar());
      fireEvent.click(within(h.contentEl).getByRole('button', { name: 'Chat history' }));
      return within(h.contentEl.querySelector<HTMLElement>('.claudian-history-menu.visible')!);
    };
    await h.open('outside');
    const projects = list();
    expect(h.contentEl.querySelector('.claudian-history-menu.visible .claudian-history-item-date')).toBeNull();
    expect(projects.getByRole('button', { name: 'Session options' })).toBeTruthy();
    fireEvent.click(projects.getByRole('button', { name: 'New session in Launch' }));
    expect(h.manager.getActiveTab()!.conversationId).toBe('outside');
    chooseProjectChat('Quick Chat');
    await waitFor(() => expect(h.context().projectId).toBe('launch'));
    expect(h.context().chatRole).toBeUndefined();
    await waitFor(() => expect(h.contentEl.querySelector('.claudian-history-menu.visible')).toBeNull());
    const folders = list();
    const entry = folders.getByRole('button', { name: 'New chat in Swap' });
    expect(await axe(entry.parentElement!)).toHaveNoViolations();
    fireEvent.click(entry);
    await waitFor(() => expect(h.context()).toMatchObject({
      phase: 'editable', projectId: 'launch', chatRole: 'orchestrator', taskFolderPath: 'Swap',
    }));
    expect(h.manager.getActiveTab()!.conversationId).toBeNull();
    const row = within(h.manager.getActiveTab()!.dom.inputComposerEl).getByRole('group', { name: 'Chat context' });
    const folder = within(row).getByText('Swap');
    expect(projectButton(h).compareDocumentPosition(folder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const checkArtifacts = width === WIDE ? checkWideArtifacts : checkNarrowArtifacts;
    await checkArtifacts(h);
    const notes = list();
    await waitFor(() => expect(notes.getByRole('button', { name: 'New chat in Swap' })
      .parentElement?.getAttribute('aria-current')).toBe('true'));
    fireEvent.click(notes.getByRole('button', { name: 'New chat for Other' }));
    await waitFor(() => expect(h.manager.getActiveTab()!.ui.linkedContentController.getSnapshot().path).toBe('Notes/Other.md'));
    expect(h.context().projectId).toBe('launch');
    expect(h.context().chatRole).toBeUndefined();
  });

  it('keeps compact History in place while filtering and leaves dragging to the sidebar', async () => {
    const h = await openContextView({ width: NARROW, settings: experiment(true), chats: [chat('first'), chat('second')] });
    await h.open('first');
    fireEvent.click(within(h.contentEl).getByRole('button', { name: 'Chat history' }));
    const menu = h.contentEl.querySelector<HTMLElement>('.claudian-history-menu.visible')!;
    Object.defineProperty(menu, 'offsetHeight', { value: 420 });
    const field = menu.querySelector<HTMLInputElement>('input')!;
    fireEvent.input(field, { target: { value: 'first' } });
    expect(menu.style.getPropertyValue('--claudian-history-search-height')).toBe('420px');
    fireEvent.input(field, { target: { value: '' } });
    expect(menu.style.getPropertyValue('--claudian-history-search-height')).toBe('');
    expect(menu.querySelector('[draggable="true"]')).toBeNull();
  });

  it('keeps folder starts separate across projects and sends only the chosen context on the first turn', async () => {
    const h = await openContextView({
      width: WIDE, settings: experiment(true), files,
      chats: [
        chat('inside', { projectId: 'launch', chatMembership: member('inside', 'orchestrator', 'Swap') }),
        chat('outside', { chatMembership: member('outside', 'orchestrator', 'Swap') }),
      ],
    });
    await h.open('outside');
    const folders = () => within(h.sidebar()).getAllByRole('button', { name: 'New chat in Swap' });
    expect(folders()).toHaveLength(2);
    fireEvent.click(folders()[1]);
    await waitFor(() => expect(h.context().taskFolderPath).toBe('Swap'));
    expect(h.context().projectId).toBeUndefined();
    fireEvent.click(folders()[0]);
    await waitFor(() => expect(h.context().projectId).toBe('launch'));
    const create = vi.spyOn(h.plugin, 'createConversation').mockRejectedValue(new Error('Stop before writing'));
    const tab = h.manager.getActiveTab()!;
    tab.dom.inputEl.value = 'Continue planning';
    fireEvent.input(tab.dom.inputEl);
    await tab.controllers.inputController.sendMessage().catch(() => undefined);
    expect(create.mock.calls[0][0]).toMatchObject({ projectId: 'launch', taskFolderPath: 'Swap', chatRole: 'orchestrator' });
    expect(create.mock.calls[0][0]?.linkedContentPath).toBeUndefined();
  });

  function indexTask(h: View, names: (string | { link: string; displayText: string; original: string })[]) {
    const cache = h.plugin.app.metadataCache;
    const position = (offset: number) => {
      const loc = { offset, line: offset, col: 0 };
      return { start: loc, end: loc };
    };
    cache.getFileCache = file => file.path === 'Swap/Task.md' ? {
      headings: [
        { level: 2, heading: 'Artifacts', position: position(1) },
        { level: 2, heading: 'State', position: position(20) },
      ],
      links: ['Notes/Brief.md', ...names, 'Swap/Sub/Rota.md'].map((name, index) => {
        const at = position(index > names.length ? 21 : index * 2);
        if (typeof name !== 'string') return { ...name, position: at };
        // Obsidian supplies a breadcrumb even when a heading link has no alias.
        const [link, displayText = link.replaceAll('#', ' > ')] = name.split('|');
        return { link, displayText, original: '[[' + name + ']]', position: at };
      }),
    } : null;
    cache.getFirstLinkpathDest = (path, source) => {
      const file = h.plugin.app.vault.getAbstractFileByPath(path);
      return source === 'Swap/Task.md' && file instanceof TFile ? file : null;
    };
    cache.trigger('resolved');
  }

  it('uses the task heading for priority and aliases and preserves access to every other file', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), files,
      links: { ...links, 'Swap/Task.md': ['Notes/Other.md'] }, chats: [owner()] });
    const openFile = vi.fn(async () => undefined);
    vi.mocked(h.plugin.app.workspace.getLeaf).mockReturnValue({ openFile } as never);
    await h.open('owner');
    const group = await within(h.sidebar()).findByRole('group', { name: 'Artifacts' });
    indexTask(h, ['Swap/Room.html|Map', 'Missing', 'Notes/Other.md#Plan|Agenda', 'Swap/Room.html', 'Swap/Task.md']);
    expect(rowNames(group)).toEqual(['', 'Map', 'Agenda', 'Run of show', 'Rota', 'Brief', 'Programme']);
    fireEvent.click(within(group).getByRole('button', { name: 'Swap/Task.md' }));
    expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'Swap/Task.md' }));
    within(group).getByRole('button', { name: /Swap\/Room\.html/ }).focus();
    indexTask(h, ['Notes/Other.md|Agenda']);
    expect(rowNames(group)).toEqual(['', 'Agenda', 'Run of show', 'Rota', 'Room.html', 'Brief', 'Programme']);
    expect(document.activeElement).toBe(within(group).getByRole('button', { name: 'Swap/Room.html' }));
    indexTask(h, ['Notes/Other.md#Plan', 'Swap/Room.html|Room map']);
    expect(rowNames(group)).toEqual(['', 'Other', 'Room map', 'Run of show', 'Rota', 'Brief', 'Programme']);
    expect(within(group).getByRole('button', { name: 'Notes/Other.md' }).textContent).toBe('Other');
    expect(document.activeElement).toBe(within(group).getByRole('button', { name: /Room map/ }));
    indexTask(h, ['Missing']);
    expect(rowNames(group)).toEqual(['', 'Other', 'Run of show', 'Rota', 'Room.html', 'Brief', 'Programme']);
    expect(await axe(group)).toHaveNoViolations();
  });

  it('distinguishes duplicate basenames with explicit wiki and Markdown aliases equal to their paths', async () => {
    const h = await openContextView({
      width: WIDE, settings: experiment(true), chats: [owner()],
      files: ['Swap/Task.md', 'Swap/A/Budget.md', 'Swap/B/Budget.md'],
    });
    await h.open('owner');
    const group = await within(h.sidebar()).findByRole('group', { name: 'Artifacts' });
    indexTask(h, [
      'Swap/A/Budget.md|Swap/A/Budget.md',
      { link: 'Swap/B/Budget.md', displayText: 'Swap/B/Budget.md', original: '[Swap/B/Budget.md](Swap/B/Budget.md)' },
    ]);
    expect(rowNames(group)).toEqual(['', 'Swap/A/Budget.md', 'Swap/B/Budget.md']);
    expect(within(group).getByRole('button', { name: 'Swap/A/Budget.md' })).toBeDefined();
  });

  it.each([true, false])('navigates directly from ordered to unlisted artifacts in narrow mode (title %s)', async chosen => {
    const h = await openContextView({
      settings: { ...experiment(true), showChatTitle: chosen }, files: files.slice(0, 3), chats: [owner()],
    });
    await h.open('owner');
    const trigger = within(h.panel()).getByRole('button', { name: 'Artifacts' });
    const row = within(h.panel()).getByRole('group', { name: 'Chat context' });
    expect(within(row).getByText('Swap')).toBeDefined();
    expect(placement(h)).toBe('footer');
    indexTask(h, ['Swap/Room.html|Map']);
    fireEvent.click(trigger);
    const menu = within(document.body).getByRole('menu', { name: 'Artifacts' });
    const map = within(menu).getByRole('menuitem', { name: /Map.*Swap\/Room\.html/ });
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['', 'Map', 'Run of show']);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(map);
    fireEvent.keyDown(map, { key: 'ArrowDown' });
    const last = within(menu).getByRole('menuitem', { name: 'Swap/Run of show.md' });
    expect(document.activeElement).toBe(last);
    expect(await axe(menu)).toHaveNoViolations();
    fireEvent.keyDown(last, { key: 'Escape' });
    indexTask(h, ['Swap/Room.html|Map', 'Swap/Run of show.md']);
    fireEvent.click(trigger);
    expect(within(document.body).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['', 'Map', 'Run of show']);
  });

  const expected = ['', 'Rota', 'Run of show', 'Room.html', 'Brief', 'Programme'];

  // An earlier version could store linked content with a task.
  it.each([undefined, 'Notes/Other.md', 'Swap/Task.md'])('lists the task\'s artifacts once each, and not its stored link %s', async linked => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), files, links, chats: [owner(linked), worker()] });
    await h.open('owner');
    const names = () => rowNames(section(h, 'Artifacts')!);
    await waitFor(() => expect([...names()].sort()).toEqual([...expected].sort()));
    expect(within(section(h, 'Artifacts')!).getByRole('button', { name: 'Swap/Task.md' }).textContent).toBe('');
    expect(names().indexOf('Room.html')).toBeGreaterThan(names().indexOf('Run of show'));
    expect(names().at(-1)).toBe('Programme');
    expect(section(h, 'Context')).toBeNull();
    expect(await axe(section(h, 'Artifacts')!)).toHaveNoViolations();
    const shared = names();
    // An agent's session shows the same task list as the chat it works for.
    await h.open('worker');
    await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBe('worker'));
    expect(names()).toEqual(shared);
  });

  it('keeps the artifact scroll position during updates and resets it for another chat or folder', async () => {
    const second = chat('second', { chatMembership: member('second', 'orchestrator', 'Trip') });
    const notes = (folder: string) => Array.from({ length: 20 }, (_, i) => `${folder}/Note ${i}.md`);
    const h = await openContextView({
      width: WIDE, settings: experiment(true), chats: [owner(), second],
      files: ['Swap/Task.md', ...notes('Swap'), ...notes('Trip'), ...notes('Field')],
    });
    await h.open('owner');
    const group = await within(h.sidebar()).findByRole('group', { name: 'Artifacts' });
    const list = within(group).getByRole('button', { name: 'Swap/Note 0.md' }).parentElement!;
    list.scrollTop = 112;
    indexTask(h, ['Swap/Note 9.md|First']);
    expect(rowNames(group)).toContain('First');
    expect(list.scrollTop).toBe(112);
    await h.open('second');
    const next = await within(h.sidebar()).findByRole('button', { name: 'Trip/Note 0.md' });
    expect(next.parentElement!.scrollTop).toBe(0);
    next.parentElement!.scrollTop = 112;
    h.chats[1] = { ...second, chatMembership: member('second', 'orchestrator', 'Field') };
    h.publisher.notifyConversationListChanged();
    const moved = await within(h.sidebar()).findByRole('button', { name: 'Field/Note 0.md' });
    expect(moved.parentElement!.scrollTop).toBe(0);
  });

  it('follows the shown chat, and leaves when it has no files', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), files, links, chats: [owner(), quick(), chat('plain')] });
    await h.open('quick');
    await waitFor(() => expect(section(h, 'Context')).not.toBeNull());
    expect(rowNames(section(h, 'Context')!)).toEqual(['Brief']);
    expect(section(h, 'Artifacts')).toBeNull();
    await h.open('plain');
    await waitFor(() => expect(section(h, 'Context')).toBeNull());
    expect(section(h, 'Artifacts')).toBeNull();
    await h.open('owner');
    await waitFor(() => expect(section(h, 'Artifacts')).not.toBeNull());
    const sidebar = within(h.sidebar());
    const mail = sidebar.getByRole('button', { name: 'Mail & Schedule' });
    const artifacts = section(h, 'Artifacts')!;
    expect(mail.compareDocumentPosition(artifacts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(artifacts.compareDocumentPosition(sidebar.getByRole('region', { name: 'Projects' }))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(mail);
    h.publisher.notifySessionStatusChanged();
    await nextAnimationFrame();
    expect(section(h, 'Artifacts')).toBeNull();
  });

  it('closes the project picker in the old window when its chat moves to a popout', async () => {
    const h = await openContextView();
    const button = projectButton(h);
    fireEvent.click(button);
    const menu = within(document.body).getByRole('menu');
    const popout = createPopoutDocument();
    popout.body.append(h.contentEl);
    startNodeInsertAnimations(h.contentEl);
    expect(menu.isConnected).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(within(popout.body).getByRole('menu')).toBeDefined();
  });

  it('dismisses the link picker before its sidebar peek and restores focus', async () => {
    const h = await openContextView({ width: WIDE, files, activeFile: 'Notes/Brief.md' });
    h.view.toggleSessionSidebar();
    const edge = within(h.contentEl).getByRole('button', { name: 'Show sessions' });
    fireEvent.click(edge);
    const trigger = within(h.sidebar()).getByRole('button', { name: 'Linked content: Notes/Brief.md' });
    h.view.app.keymap.pushScope(h.view.scope!);
    try {
      fireEvent.click(trigger);
      const picker = within(document.body).getByRole('combobox', { name: 'Linked content:' });
      fireEvent.keyDown(picker, { key: 'Escape' });
      expect(picker.isConnected).toBe(false);
      expect(edge.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(trigger);
      fireEvent.keyDown(trigger, { key: 'Escape' });
      expect(edge.getAttribute('aria-expanded')).toBe('false');
      h.openNote('Notes/Other.md');
      fireEvent.click(edge);
      expect(rowNames(section(h, 'Context')!)).toEqual(['Other']);
    } finally {
      h.view.app.keymap.popScope(h.view.scope!);
    }
  });

  it('dismisses a stale picker and focuses the new sidebar trigger after the automatic link is excluded', async () => {
    const h = await openContextView({ width: WIDE, files, activeFile: 'Notes/Brief.md' });
    let tags: string[] = [];
    h.plugin.app.metadataCache.getFileCache = () => ({ frontmatter: { tags } }) as never;
    await h.fixture.host.mutateSettings(settings => { settings.excludedTags = ['private']; });
    fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'Linked content: Notes/Brief.md' }));
    const remove = within(document.body).getByRole('button', { name: 'Remove link' });
    tags = ['private'];
    h.plugin.app.metadataCache.trigger('resolved');
    expect(remove.isConnected).toBe(false);
    const trigger = within(h.sidebar()).getByRole('button', { name: 'Link content' });
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    const search = within(document.body).getByRole('combobox', { name: 'Linked content:' });
    fireEvent.input(search, { target: { value: 'other' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(document.activeElement).toBe(within(h.sidebar()).getByRole('button', { name: 'Linked content: Notes/Other.md' }));
  });

  it('closes a sidebar picker when the hide command removes its trigger', async () => {
    const h = await openContextView({ width: WIDE, files, activeFile: 'Notes/Brief.md' });
    fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'Linked content: Notes/Brief.md' }));
    const dialog = within(document.body).getByRole('dialog', { name: 'Link content' });
    h.view.toggleSessionSidebar();
    expect(dialog.isConnected).toBe(false);
  });

  it('refreshes backlinks when a sidebar peek opens again without a session change', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), files, chats: [owner()] });
    await h.open('owner');
    await waitFor(() => expect(section(h, 'Artifacts')).not.toBeNull());
    h.view.toggleSessionSidebar();
    const edge = within(h.contentEl).getByRole('button', { name: 'Show sessions' });
    fireEvent.click(edge);
    expect(rowNames(section(h, 'Artifacts')!)).not.toContain('Brief');
    h.view.app.keymap.pushScope(h.view.scope!);
    try {
      fireEvent.keyDown(edge, { key: 'Escape' });
      expect(edge.getAttribute('aria-expanded')).toBe('false');
    } finally {
      h.view.app.keymap.popScope(h.view.scope!);
    }
    h.plugin.app.metadataCache.resolvedLinks['Notes/Brief.md'] = { 'Swap/Task.md': 1 };
    h.plugin.app.metadataCache.trigger('resolved');
    fireEvent.click(edge);
    expect(rowNames(section(h, 'Artifacts')!)).toContain('Brief');
  });

  async function watchBacklinkScans(width: number) {
    const h = await openContextView({ width, settings: experiment(true), files, chats: [owner()] });
    const cache = h.plugin.app.metadataCache;
    const scans = vi.fn(Reflect.ownKeys);
    cache.resolvedLinks = new Proxy<typeof cache.resolvedLinks>(cache.resolvedLinks, { ownKeys: scans });
    await h.open('owner');
    await nextAnimationFrame();
    return { h, scans, addBacklink: () => {
      cache.resolvedLinks['Notes/Brief.md'] = { 'Swap/Task.md': 1 };
      cache.trigger('resolved');
    } };
  }

  it('skips backlink scans for status-only changes to the visible sidebar', async () => {
    const { h, scans, addBacklink } = await watchBacklinkScans(WIDE);
    await waitFor(() => expect(section(h, 'Artifacts')).not.toBeNull());
    expect(scans).toHaveBeenCalled();
    scans.mockClear();
    h.publisher.notifySessionStatusChanged();
    await nextAnimationFrame();
    expect(scans).not.toHaveBeenCalled();
    addBacklink();
    expect(rowNames(section(h, 'Artifacts')!)).toContain('Brief');
  });

  it('defers narrow backlink scans until the artifact menu opens', async () => {
    const { h, scans, addBacklink } = await watchBacklinkScans(NARROW);
    h.publisher.notifyConversationListChanged();
    await nextAnimationFrame();
    addBacklink();
    expect(scans).not.toHaveBeenCalled();
    fireEvent.click(within(h.panel()).getByRole('button', { name: 'Artifacts' }));
    expect(within(document.body).getByRole('menuitem', { name: 'Notes/Brief.md' })).toBeDefined();
    expect(scans).toHaveBeenCalled();
  });

  it('dismisses the artifacts menu when a worker loses its owner', async () => {
    const helper = worker();
    const h = await openContextView({ settings: experiment(true), files, chats: [owner(), helper] });
    await h.open('worker');
    const button = within(h.panel()).getByRole('button', { name: 'Artifacts' });
    fireEvent.click(button);
    const item = within(document.body).getByRole('menuitem', { name: 'Swap/Task.md' });
    h.chats[1] = { ...helper, chatMembership: undefined };
    h.publisher.notifyConversationListChanged();
    await waitFor(() => expect(within(h.panel()).queryByRole('button', { name: 'Artifacts' })).toBeNull());
    expect(item.isConnected).toBe(false);
  });

  it('dismisses the artifacts menu when its files disappear', async () => {
    const h = await openContextView({ settings: experiment(true), files: ['Swap/Task.md'], chats: [owner()] });
    await h.open('owner');
    fireEvent.click(within(h.panel()).getByRole('button', { name: 'Artifacts' }));
    const item = within(document.body).getByRole('menuitem', { name: 'Swap/Task.md' });
    const folder = h.entries.find(entry => entry.path === 'Swap')!;
    if (!('children' in folder)) throw new Error('Expected the task folder');
    folder.children.length = 0;
    h.publisher.notifyConversationListChanged();
    await waitFor(() => expect(within(h.panel()).queryByRole('button', { name: 'Artifacts' })).toBeNull());
    expect(item.isConnected).toBe(false);
  });

  it('shows files added to the task folder without reopening the chat', async () => {
    const h = await openContextView({ width: WIDE, settings: experiment(true), files: ['Swap/Task.md'], chats: [owner()] });
    await h.open('owner');
    await waitFor(() => expect(rowNames(section(h, 'Artifacts')!)).toEqual(['']));
    const folder = h.entries.find(entry => entry.path === 'Swap')! as { children?: unknown[] };
    const added = h.plugin.app.vault.getAbstractFileByPath('Swap/Task.md')!;
    const later = Object.assign(Object.create(Object.getPrototypeOf(added)), added, { path: 'Swap/Later.md', name: 'Later.md', basename: 'Later' });
    folder.children!.push(later);
    h.entries.push(later);
    // Vault changes arrive as one coalesced list change.
    h.publisher.notifyConversationListChanged();
    await waitFor(() => expect(rowNames(section(h, 'Artifacts')!)).toEqual(['', 'Later']));
  });

  it.each([true, false])('opens the same artifact list from narrow mode (title %s)', async chosen => {
    const h = await openContextView({ settings: { ...experiment(true), showChatTitle: chosen }, files, links, chats: [owner('Notes/Other.md')] });
    const openFile = vi.fn(async () => undefined);
    vi.mocked(h.plugin.app.workspace.getLeaf).mockReturnValue({ openFile } as never);
    await h.open('owner');
    const button = within(h.panel()).getByRole('button', { name: 'Artifacts' });
    // Old experimental metadata must not reintroduce a primary note.
    expect(within(h.panel()).queryByRole('button', { name: /Linked content/ })).toBeNull();
    button.focus();
    fireEvent.click(button);
    const list = within(document.body).getByRole('menu', { name: 'Artifacts' });
    const items = within(list).getAllByRole('menuitem');
    expect(items.map(item => item.textContent)).toEqual(['', 'Run of show', 'Rota', 'Room.html', 'Brief', 'Programme']);
    expect(await axe(list)).toHaveNoViolations();
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'Escape' });
    expect(within(document.body).queryByRole('menu', { name: 'Artifacts' })).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    fireEvent.click(within(document.body).getByRole('menuitem', { name: 'Swap/Room.html' }));
    await waitFor(() => expect(openFile).toHaveBeenCalledWith(h.plugin.app.vault.getAbstractFileByPath('Swap/Room.html')));
  });

  it.each([WIDE, NARROW])('opens a started Quick Chat\'s linked note directly at width %i', async width => {
    const h = await openContextView({ width, settings: experiment(false), files, chats: [quick()] });
    const openFile = vi.fn(async () => undefined);
    vi.mocked(h.plugin.app.workspace.getLeaf).mockReturnValue({ openFile } as never);
    await h.open('quick');
    const link = await waitFor(() => within(h.contentEl).getByRole('button', { name: 'Linked content: Notes/Brief.md' }));
    fireEvent.click(link);
    await waitFor(() => expect(openFile).toHaveBeenCalledWith(h.plugin.app.vault.getAbstractFileByPath('Notes/Brief.md')));
    expect(within(document.body).queryByRole('combobox', { name: 'Linked content:' })).toBeNull();
  });

  it.each([WIDE, NARROW])('keeps the linked note without showing its picker in Zen at width %i', async width => {
    const h = await openContextView({ width, settings: experiment(true), files, activeFile: 'Notes/Brief.md' });
    const panel = new ZenModePanel(document.body.createDiv(), {
      keymap: null, parentScope: new Scope(), historyExpanded: false, position: null, historyHeight: null,
      onHistoryExpandedChange() {}, onPositionChange() {}, onHistoryHeightChange() {}, onNewConversation() {},
    });
    const { slots } = panel;
    const composer = within(slots.composerEl);
    const release = h.view.attachZenPresentation(slots);
    try {
      panel.bind(h.view.getZenPresentation(), h.view.getZenProviderId());
      expect(slots.historyEl.contains(h.welcome())).toBe(true);
      expect(h.context().chatRole).toBe('orchestrator');
      expect(composer.getByRole('textbox', { name: 'Message' })).toBeDefined();
      expect(composer.queryByRole('button', { name: /Link content|Linked content/ })).toBeNull();
      await h.manager.viewerSlot.startDraft({});
      panel.bind(h.view.getZenPresentation(), h.view.getZenProviderId());
      expect(h.context().chatRole).toBeUndefined();
      expect(h.manager.getActiveTab()!.chatContext.readFiles()).toMatchObject(editableNote('Notes/Brief.md'));
      expect(composer.getByRole('textbox', { name: 'Message' })).toBeDefined();
      for (const host of [slots.composerEl, slots.historyEl]) {
        expect(within(host).queryByRole('button', { name: /Link content|Linked content/ })).toBeNull();
      }
    } finally {
      release();
      panel.destroy();
    }
    await waitFor(() => expect(within(h.panel()).getByRole('button', { name: 'Linked content: Notes/Brief.md' })).toBeDefined());
  });

  it.each([
    [WIDE, true], [WIDE, false], [NARROW, true], [NARROW, false],
  ])('links the open note to a Quick Chat draft, and changes and removes it, at width %i (experiment %s)', async (width, enabled) => {
    const h = await openContextView({ width, settings: experiment(enabled), files, activeFile: 'Notes/Brief.md' });
    if (enabled) await h.manager.viewerSlot.startDraft({});
    const linked = () => h.manager.getActiveTab()!.ui.linkedContentController.getSnapshot();
    const openPicker = async (current: string | null, surface = h.panel()) => {
      const name = current ? `Linked content: ${current}` : 'Link content';
      fireEvent.click(await waitFor(() => within(surface).getByRole('button', { name })));
      return within(document.body).getByRole('combobox', { name: 'Linked content:' });
    };
    expect(h.context()).toEqual({ phase: 'editable', projectId: undefined });
    expect(linked()).toEqual({ mode: 'auto-draft', path: 'Notes/Brief.md' });
    const search = await openPicker('Notes/Brief.md');
    expect(document.activeElement).toBe(search);
    fireEvent.input(search, { target: { value: 'other' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(linked()).toEqual({ mode: 'explicit-draft', path: 'Notes/Other.md' });
    await openPicker('Notes/Other.md', width === WIDE ? h.sidebar() : h.panel());
    fireEvent.click(within(document.body).getByRole('button', { name: 'Remove link' }));
    expect(linked()).toEqual({ mode: 'explicit-draft', path: null });
    if (width === WIDE) fireEvent.click(within(h.sidebar()).getByRole('button', { name: 'Hide sidebar' }));
    fireEvent.keyDown(await openPicker(null), { key: 'Escape' });
    expect(within(document.body).queryByRole('combobox', { name: 'Linked content:' })).toBeNull();
  });
});

describe('the current note in the composer', () => {
  const files = ['Notes/Brief.md', 'Notes/Other.md', 'Notes/Photo.png'];
  const HINT = '/commands, @files, Tab to insert current note';
  const ORDINARY = '@mention files, run /commands';
  const input = (h: View) => h.manager.getActiveTab()!.dom.inputEl;
  const start = (options: Parameters<typeof openContextView>[0] = {}) => openContextView({
    ...options, files, activeFile: 'Notes/Brief.md', settings: { ...experiment(true), ...options.settings },
  });
  const press = (h: View, init: KeyboardEventInit = {}) => fireEvent.keyDown(input(h), { key: 'Tab', ...init });
  const REFERENCE = '[[Notes/Brief.md|Brief]] ';

  it.each([WIDE, NARROW])('never links the open note or offers to in Experimental Chat, at width %i', async width => {
    const h = await start({ width });
    const createConversation = vi.spyOn(h.plugin, 'createConversation').mockRejectedValue(new Error('Stop here'));
    h.openNote('Notes/Other.md');
    h.openNote('Notes/Brief.md');
    await nextAnimationFrame();
    expect(h.context().chatRole).toBe('orchestrator');
    expect(projectButton(h)).toBeDefined();
    expect(within(h.contentEl).queryByRole('button', { name: /Link content|Linked content|^Artifacts$/ })).toBeNull();
    expect(section(h, 'Artifacts')).toBeNull();
    expect(section(h, 'Context')).toBeNull();

    input(h).value = `Read ${REFERENCE}`;
    fireEvent.input(input(h));
    expect(within(h.contentEl).queryByRole('button', { name: /Linked content|^Artifacts$/ })).toBeNull();
    await h.manager.getActiveTab()!.controllers.inputController.sendMessage().catch(() => undefined);
    expect(createConversation).toHaveBeenCalledTimes(1);
    expect(createConversation.mock.calls[0][0]).toMatchObject({ chatRole: 'orchestrator' });
    expect(createConversation.mock.calls[0][0]?.linkedContentPath).toBeUndefined();
    expect(placement(h)).toBe(width === WIDE ? 'draft' : 'footer');
    expect(projectButton(h)).toBeDefined();
    await h.resize(width === WIDE ? NARROW : WIDE);
    expect(within(h.contentEl).queryByRole('button', { name: /Link content|Linked content|^Artifacts$/ })).toBeNull();
  });

  it('inserts the open note with Tab once, as an editable reference, without sending', async () => {
    const h = await start();
    const createConversation = vi.spyOn(h.plugin, 'createConversation');
    expect(input(h).placeholder).toBe(HINT);
    expect(press(h)).toBe(false);
    expect(input(h).value).toBe(REFERENCE);
    expect(input(h).selectionStart).toBe(REFERENCE.length);
    // Tab moves focus again as soon as there is text.
    expect(press(h)).toBe(true);
    expect(input(h).value).toBe(REFERENCE);
    expect(createConversation).not.toHaveBeenCalled();
    expect(h.manager.getActiveTab()!.ui.linkedContentController.getSnapshot().path).toBeNull();
  });

  it.each([
    ['Shift', { shiftKey: true }], ['Alt', { altKey: true }], ['Control', { ctrlKey: true }], ['Command', { metaKey: true }],
    ['a composition', { isComposing: true }],
  ])('leaves Tab with %s alone', async (_case, init) => {
    const h = await start();
    expect(press(h, init)).toBe(true);
    expect(input(h).value).toBe('');
    expect(press(h)).toBe(false);
  });

  it('keeps a draft’s own note through changes to layout, enabled chat kinds and unrelated exclusions', async () => {
    const h = await start({ settings: experiment(false) });
    const tab = h.manager.getActiveTab()!;
    await h.manager.createTab();
    h.openNote('Notes/Other.md');
    await h.manager.switchToTab(tab.id);
    expect(tab.chatContext.readFiles()).toMatchObject(editableNote('Notes/Brief.md'));
    h.plugin.app.metadataCache.getFileCache = () => ({ tags: [] });
    await h.fixture.host.mutateSettings(settings => { settings.showChatTitle = true; });
    expect(tab.chatContext.readFiles()).toMatchObject(editableNote('Notes/Brief.md'));
    await h.fixture.host.mutateSettings(settings => { settings.enableExperimentalChat = true; });
    await h.fixture.host.mutateSettings(settings => { settings.excludedTags = ['private']; });
    expect(tab.chatContext.readFiles()).toMatchObject(editableNote('Notes/Brief.md'));
  });

  it.each([
    { choice: 'automatic', inactive: false, expected: undefined },
    { choice: 'automatic', inactive: true, expected: undefined },
    { choice: 'explicit', inactive: false, expected: 'Notes/Brief.md' },
  ])('rechecks $choice draft links and the Tab hint when excluded tags change (inactive $inactive)', async ({ choice, inactive, expected }) => {
    const h = await start({ settings: experiment(false) });
    const tab = h.manager.getActiveTab()!;
    h.plugin.app.metadataCache.getFileCache = () => ({ frontmatter: { tags: ['private'] } }) as never;
    if (choice === 'explicit') tab.linkedContent.selectExplicit('Notes/Brief.md');
    expect(tab.chatContext.readFiles()).toMatchObject(editableNote('Notes/Brief.md'));
    expect(input(h).placeholder).toBe(HINT);
    if (inactive) await h.manager.createTab();
    await h.fixture.host.mutateSettings(settings => { settings.excludedTags = ['private']; });
    if (inactive) await h.manager.switchToTab(tab.id);
    expect(input(h).placeholder).toBe(ORDINARY);
    const create = vi.spyOn(h.plugin, 'createConversation').mockRejectedValue(new Error('Stop before writing'));
    input(h).value = 'Continue';
    fireEvent.input(input(h));
    await tab.controllers.inputController.sendMessage().catch(() => undefined);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]?.linkedContentPath).toBe(expected);
  });

  it('follows the open note, and offers nothing without an eligible one', async () => {
    const h = await start({ settings: { excludedTags: ['private'] } });
    let tags: string[] = [];
    h.plugin.app.metadataCache.getFileCache = () => ({ frontmatter: { tags } }) as never;
    h.plugin.app.metadataCache.trigger('resolved');
    expect(input(h).placeholder).toBe(HINT);
    const offersNothing = () => {
      expect(input(h).placeholder).toBe(ORDINARY);
      expect(press(h)).toBe(true);
      expect(input(h).value).toBe('');
    };
    tags = ['private'];
    h.plugin.app.metadataCache.trigger('resolved');
    offersNothing();
    await h.fixture.host.mutateSettings(settings => { settings.excludedTags = []; });
    expect(input(h).placeholder).toBe(HINT);
    await h.fixture.host.mutateSettings(settings => { settings.excludedTags = ['private']; });
    offersNothing();
    tags = [];
    h.openNote('Notes/Photo.png');
    offersNothing();
    h.openNote(undefined);
    offersNothing();
    h.openNote('Notes/Other.md');
    expect(input(h).placeholder).toBe(HINT);
    press(h);
    expect(input(h).value).toBe('[[Notes/Other.md|Other]] ');
  });

  it('is up to date after the note changed while another tab was shown', async () => {
    const h = await start();
    const first = h.manager.getActiveTab()!;
    fireEvent.click(within(h.panel()).getByRole('button', { name: 'New tab' }));
    await waitFor(() => expect(h.manager.getActiveTab()).not.toBe(first));
    h.openNote(undefined);
    expect(input(h).placeholder).toBe(ORDINARY);
    await h.manager.switchToTab(first.id);
    expect(h.manager.getActiveTab()).toBe(first);
    expect(input(h).placeholder).toBe(ORDINARY);
  });

  it.each(['orchestrator', 'worker'] as const)('inserts the current note in an existing %s chat', async role => {
    const h = await start({ chats: [
      chat('task', { chatMembership: member('task', 'orchestrator') }),
      chat('helper', { chatMembership: member('task', 'worker') }),
    ] });
    await h.open(role === 'worker' ? 'helper' : 'task');
    expect(input(h).placeholder).toBe(HINT);
    expect(press(h)).toBe(false);
    expect(input(h).value).toBe(REFERENCE);
  });

  it.each([true, false])('inserts the open note independently of Quick Chat links (experiment %s)', async enabled => {
    const h = await start({
      width: WIDE, settings: experiment(enabled), chats: [chat('quick', { linkedContentPath: 'Notes/Other.md' })],
    });
    const linked = () => h.manager.getActiveTab()!.ui.linkedContentController.getSnapshot().path;
    await h.open('quick');
    expect(input(h).placeholder).toBe(HINT);
    expect(press(h)).toBe(false);
    expect(input(h).value).toBe(REFERENCE);
    expect(linked()).toBe('Notes/Other.md');

    fireEvent.click(within(h.sidebar()).getByRole('button', enabled ? MARK : { name: 'New' }));
    await waitFor(() => expect(h.manager.getActiveTab()!.conversationId).toBeNull());
    expect(h.context().chatRole).toBeUndefined();
    expect(linked()).toBe('Notes/Brief.md');
    expect(input(h).placeholder).toBe(HINT);
    expect(press(h)).toBe(false);
    expect(input(h).value).toBe(REFERENCE);
    expect(linked()).toBe('Notes/Brief.md');
  });

  it('gives Tab to an open menu and to a prompt prediction first', async () => {
    const h = await start();
    const tab = h.manager.getActiveTab()!;
    const popup = tab.dom.inputContainerEl.createEl('button', { attr: { 'aria-expanded': 'true' } });
    expect(press(h)).toBe(true);
    expect(input(h).value).toBe('');
    popup.remove();
    tab.ui.promptSuggestion.beginTurn();
    tab.ui.promptSuggestion.bindTurn('turn', () => true);
    tab.ui.promptSuggestion.receive('turn', 'Summarize it');
    press(h);
    expect(input(h).value).toBe('Summarize it');
  });

  it.each([true, false])('starts a linked Quick Chat directly from a note group (%s)', async enabled => {
    const h = await start({
      width: WIDE, activeFile: undefined,
      settings: { ...experiment(enabled), sessionManagerOrganization: 'linked-content' },
      chats: [chat('about', { linkedContentPath: 'Notes/Other.md' })],
    });
    fireEvent.click(await waitFor(() => within(h.sidebar()).getByRole('button', { name: 'New chat for Other' })));
    await waitFor(() => expect(h.manager.getActiveTab()!.ui.linkedContentController.getSnapshot().path).toBe('Notes/Other.md'));
    expect(h.context().chatRole).toBeUndefined();
    expect(input(h).value).toBe('');
  });
});
