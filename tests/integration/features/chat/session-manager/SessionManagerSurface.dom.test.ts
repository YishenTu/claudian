/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { nextAnimationFrame } from '@test/helpers/dom/animationFrames';
import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import type { AccountUsageFake } from '@test/helpers/features/chat/AccountUsageFake';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { createObsidianWorkspace } from '@test/helpers/ObsidianWorkspace';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { App, Menu, setIcon } from 'obsidian';

import { ClaudianSettingsStorage } from '@/app/settings/ClaudianSettingsStorage';
import type { ConversationMeta } from '@/core/types';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import { SessionManagerSurface } from '@/features/chat/session-manager/SessionManagerSurface';
import { t } from '@/i18n/i18n';



function conversation(id: string, overrides: Partial<ConversationMeta> = {}): ConversationMeta {
  const at = testDate({ hours: -1 }).getTime();
  return {
    id,
    providerId: 'claude',
    title: id,
    createdAt: at,
    lastActivityAt: at,
    ...overrides,
  };
}

async function createSurface(active = false) {
  // Active rows carry their own Archive action; an archived-only list keeps navigation names unique.
  const conversations = [conversation('archived', { isArchived: !active })];
  const workspace = createObsidianWorkspace(document.body);
  const app = new App();
  Object.assign(app.workspace, workspace);
  const { plugin } = await createSessionBrowserHost({ conversations, host: {
    app, settings: { enableAutoTitleGeneration: false },
    renameConversation: async (id, title) => {
      const record = conversations.find(conversation => conversation.id === id);
      if (record) record.title = title;
    },
  } });
  const requestNew = vi.fn();
  const openConversation = vi.fn().mockResolvedValue(undefined);
  const surface = new SessionManagerSurface({
    plugin,
    navigation: {
      contentExists: () => true,
      getConversationStatus: () => ({ openState: 'closed', isRunning: false }),
      openConversation,
      startLinkedContentConversation: vi.fn().mockResolvedValue(undefined),
      startProjectConversation: vi.fn().mockResolvedValue(undefined),
    },
    getActiveTab: () => null,
    isWide: () => true,
    isSidebarShown: () => true,
    onRefreshed: () => undefined,
    canCreateTab: () => true,
    requestNew,
    requestQuickChat: vi.fn(),
    notifyOtherViews: vi.fn(),
  });
  const host = document.body.createDiv();
  onTestFinished(() => surface.dispose());
  surface.mountSidebar(host);
  surface.renderSidebar();
  return { host, requestNew, surface, workspace, conversations, plugin, openConversation };
}

afterEach(() => {
  document.body.replaceChildren();
});

/** Longer than the sidebar search pause before filtering; the pause itself is not a contract. */
const SEARCH_SETTLE_MS = 1000;

/** Types a sidebar search query and lets its typing pause pass under held timers. */
function typeSearchQuery(searchBox: HTMLElement, value: string): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fireEvent.input(searchBox, { target: { value } });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
  } finally {
    vi.useRealTimers();
  }
}

it('follows the left sidebar theme token through theme changes and releases its listener', async () => {
  const navigation = document.body.createDiv({ cls: 'mod-left-split' });
  navigation.style.setProperty('--nav-item-background-active', 'rgba(100, 100, 100, 0.2)');
  const { host, surface, workspace } = await createSurface();
  const background = () => host.style.getPropertyValue('--claudian-session-background-active');
  try {
    expect(background()).toBe('rgba(100, 100, 100, 0.2)');
    navigation.style.setProperty('--nav-item-background-active', 'transparent');
    workspace.trigger('css-change');
    expect(background()).toBe('transparent');
    navigation.style.setProperty('--nav-item-background-active', 'rgb(30, 30, 30)');
    workspace.trigger('css-change');
    expect(background()).toBe('rgb(30, 30, 30)');
    navigation.remove();
    workspace.trigger('css-change');
    expect(background()).toBe('');
  } finally {
    surface.dispose();
  }
  expect(workspace.listenerCount()).toBe(0);
});

it.each([
  { finish: 'save', key: 'Enter', calls: [['archived', 'My uncommitted title']], title: 'My uncommitted title' },
  { finish: 'cancel', key: 'Escape', calls: [], title: 'archived' },
])('retains an inline title draft through passive list invalidations until $finish', async ({ key, calls, title }) => {
  const { host, surface, plugin, conversations, openConversation } = await createSurface(true);
  const ui = within(host);
  const rename = vi.spyOn(plugin, 'renameConversation');
  fireEvent.contextMenu(ui.getByRole('button', { name: /^archived/ }));
  const menu = (Menu as typeof Menu & { instances: Array<{ items: Array<{ title: string; clickHandler: (() => void) | null }> }> }).instances.at(-1)!;
  menu.items.find(item => item.title === 'Rename')!.clickHandler!();
  const input = await ui.findByRole('textbox', { name: 'Conversation title' }) as HTMLInputElement;
  fireEvent.input(input, { target: { value: 'My uncommitted title' } });
  input.setSelectionRange(3, 9, 'backward');
  conversations.push(conversation('Arrived while editing'));
  surface.invalidate();
  await nextAnimationFrame();
  const current = ui.getByRole('textbox', { name: 'Conversation title' }) as HTMLInputElement;
  expect(current).toBe(input);
  expect(current.value).toBe('My uncommitted title');
  expect(document.activeElement).toBe(current);
  expect([current.selectionStart, current.selectionEnd, current.selectionDirection]).toEqual([3, 9, 'backward']);
  expect(ui.getByRole('button', { name: /^Arrived while editing/ })).toBeDefined();
  expect(rename).not.toHaveBeenCalled();
  expect(await axe(host)).toHaveNoViolations();
  fireEvent.click(current);
  fireEvent.keyDown(current, { key });
  expect(openConversation).not.toHaveBeenCalled();
  await waitFor(() => expect(ui.queryByRole('textbox', { name: 'Conversation title' })).toBeNull());
  expect(rename.mock.calls).toEqual(calls);
  expect(ui.getByRole('button', { name: new RegExp(`^${title}`) })).toBeDefined();
});

it.each(['delete', 'archive'] as const)('releases an inline title draft when its row leaves the active list (%s)', async action => {
  const { host, surface, plugin, conversations } = await createSurface(true);
  const ui = within(host);
  const rename = vi.spyOn(plugin, 'renameConversation');
  fireEvent.contextMenu(ui.getByRole('button', { name: /^archived/ }));
  const menu = (Menu as typeof Menu & { instances: Array<{ items: Array<{ title: string; clickHandler: (() => void) | null }> }> }).instances.at(-1)!;
  menu.items.find(item => item.title === 'Rename')!.clickHandler!();
  const input = await ui.findByRole('textbox', { name: 'Conversation title' }) as HTMLInputElement;
  fireEvent.input(input, { target: { value: 'Do not persist this draft' } });
  if (action === 'delete') conversations.length = 0;
  else conversations[0].isArchived = true;
  surface.invalidate();
  await nextAnimationFrame();
  expect(ui.queryByRole('textbox', { name: 'Conversation title' })).toBeNull();
  expect(input.isConnected).toBe(false);
  expect(surface.handleEscape()).toBe(false);
  expect(rename).not.toHaveBeenCalled();
});

it.each(['editing query', 'list invalidation'])('preserves the search caret and selection while %s', async action => {
  const { host, surface } = await createSurface();
  const ui = within(host);
  try {
    fireEvent.click(ui.getByRole('button', { name: 'Search' }));
    fireEvent.input(ui.getByRole('searchbox', { name: 'Search sessions' }), { target: { value: 'abcdef' } });
    const input = ui.getByRole('searchbox', { name: 'Search sessions' }) as HTMLInputElement;
    if (action === 'editing query') {
      input.value = 'abXcdef';
      input.setSelectionRange(3, 3);
      fireEvent.input(input);
    } else {
      input.setSelectionRange(1, 4, 'backward');
      surface.invalidate();
      await nextAnimationFrame();
    }
    const current = ui.getByRole('searchbox', { name: 'Search sessions' }) as HTMLInputElement;
    expect(document.activeElement).toBe(current);
    expect([current.selectionStart, current.selectionEnd, current.selectionDirection]).toEqual(
      action === 'editing query' ? [3, 3, 'none'] : [1, 4, 'backward'],
    );
    expect(current.value).toBe(action === 'editing query' ? 'abXcdef' : 'abcdef');
    expect(await axe(host)).toHaveNoViolations();
  } finally {
    surface.dispose();
  }
});

it.each([false, true])('opens selectable history rows by keyboard (metadata popovers: %s)', async showMetadataPopover => {
  const onSelectConversation = vi.fn().mockResolvedValue(undefined);
  const browser = new SessionBrowser({
    plugin: (await createSessionBrowserHost({ conversations: [conversation('Keyboard session'), conversation('current', { title: 'Active conversation' })], host: { settings: { enableAutoTitleGeneration: false } } })).plugin,
    getCurrentConversationId: () => 'current',
    getTitleGenerationService: () => null,
    onListChanged: () => undefined,
  });
  const host = document.body.createDiv();
  try {
    browser.renderHistoryDropdown(host, { onSelectConversation, showMetadataPopover });
    const view = within(host);
    const selectable = view.getByRole('button', { name: /^Keyboard session/ });
    selectable.focus();
    expect(document.activeElement).toBe(selectable);
    for (const key of ['Enter', ' ']) fireEvent.keyDown(selectable, { key });
    expect(onSelectConversation.mock.calls).toEqual([['Keyboard session'], ['Keyboard session']]);
    expect((await axe(selectable)).violations).toEqual([]);

    const current = view.getByText('Active conversation').parentElement!;
    expect(view.queryByRole('button', { name: /^Active conversation/ })).toBeNull();
    fireEvent.keyDown(current, { key: 'Enter' });
    expect(onSelectConversation).toHaveBeenCalledTimes(2);

    browser.renderHistoryDropdown(host, {
      onSelectConversation, showMetadataPopover,
      allowConversationSelection: false, sessionActionMode: 'archived',
    });
    const archived = view.getByText('Keyboard session').parentElement!;
    expect(view.queryByRole('button', { name: /^Keyboard session/ })).toBeNull();
    fireEvent.keyDown(archived, { key: 'Enter' });
    expect(onSelectConversation).toHaveBeenCalledTimes(2);
  } finally {
    browser.dispose();
    host.remove();
  }
});

it.each([false, true])('keeps session navigation named and operable without tooltips (archive: %s)', async archived => {
  const { host, requestNew, surface } = await createSurface();
  const sidebar = within(host);
  if (archived) {
    fireEvent.click(sidebar.getByRole('button', { name: 'Archive' }));
  }
  const list = host.querySelector('.claudian-history-list')!;
  expect(within(list as HTMLElement).getByText(archived ? 'Archived' : 'Sessions')).toBeTruthy();

  for (const name of ['New', 'Search', 'Archive']) {
    const button = sidebar.getByRole('button', { name });
    expect(button.hasAttribute('aria-label')).toBe(false);
    expect(button.hasAttribute('title')).toBe(false);
    // Navigation sits above the session list and its header; Archive in the footer below them.
    expect(button.compareDocumentPosition(list)).toBe(
      name === 'Archive' ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING,
    );
    button.focus();
    expect(document.activeElement).toBe(button);
  }
  expect((await axe(host)).violations).toEqual([]);

  fireEvent.keyDown(sidebar.getByRole('button', { name: 'Search' }), { key: 'Enter' });
  const searchBox = sidebar.getByRole('searchbox', {
    name: archived ? 'Search archived sessions' : 'Search sessions',
  });
  expect(document.activeElement).toBe(searchBox);
  expect(sidebar.queryByRole('button', { name: 'Search' })).toBeNull();
  expect((await axe(host)).violations).toEqual([]);

  fireEvent.click(sidebar.getByRole('button', { name: 'Archive' }));
  expect(sidebar.getByRole('button', { name: 'Archive', pressed: !archived })).toBeTruthy();
  expect(sidebar.queryByRole('searchbox')).toBeNull();

  fireEvent.keyDown(sidebar.getByRole('button', { name: 'New' }), { key: 'Enter' });
  expect(requestNew).toHaveBeenCalledTimes(1);
  // New always returns to active sessions.
  expect(sidebar.getByRole('button', { name: 'Archive', pressed: false })).toBeTruthy();

  surface.dispose();
});

it('opens every provider\'s plan usage from the footer, between Archive and Settings', async () => {
  const { host, plugin, surface } = await createSurface();
  const accountUsage = plugin.accountUsage as AccountUsageFake;
  const page = within(document.body);
  const usage = within(host).getByRole('button', { name: 'Plan usage' });
  const footerNames = within(usage.parentElement!.parentElement!).getAllByRole('button').map(button => button.textContent);
  expect(footerNames).toEqual(['Archive', 'Plan usage', t('chat.tabNavigation.openSettings')]);

  fireEvent.click(usage);
  const dialog = page.getByRole('dialog', { name: 'Plan usage' });
  // The sidebar clips its content, so the panel opens outside it.
  expect(host.contains(dialog)).toBe(false);
  expect((await axe(document.body)).violations).toEqual([]);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Choose what to show' }));
  expect(surface.handleEscape()).toBe(true);
  expect(within(dialog).getByText('Plan usage')).toBeTruthy();
  expect(surface.handleEscape()).toBe(true);
  expect(page.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(usage);
  expect(surface.handleEscape()).toBe(false);

  // The view moves to another window with the panel open; its layer belongs to the first one.
  fireEvent.click(usage);
  createPopoutDocument().body.append(host);
  startNodeInsertAnimations(host);
  expect(page.queryByRole('dialog')).toBeNull();
  document.body.append(host);

  fireEvent.click(usage);
  surface.dispose();
  expect(page.queryByRole('dialog')).toBeNull();
  expect(accountUsage.listenerCount).toBe(0);
});

describe('projects section', () => {
  type MenuEntry = { title: string; checked: boolean | null; isLabel?: boolean; clickHandler: (() => void) | null };
  const menus = (): Array<{ items: MenuEntry[] }> => (Menu as unknown as { instances: Array<{ items: MenuEntry[] }> }).instances;
  const sectionName = (name: string, _count: number) => name;
  /** The icon most recently drawn inside a project toggle. */
  const folderIcon = (toggle: HTMLElement) => vi.mocked(setIcon).mock.calls
    .filter(([element]) => toggle.contains(element)).at(-1)?.[1];

  async function createProjectSurface({ wide = true, vault }: {
    wide?: boolean;
    vault?: DesktopVault;
  } = {}) {
    const conversations = [
      conversation('member', { title: 'Member session', projectId: 'launch', lastActivityAt: testDate({ hours: -1 }).getTime() }),
      conversation('loose', { title: 'Loose session' }),
      conversation('pinned', { title: 'Pinned session', isPinned: true }),
    ];
    const settings = vault
      ? await new ClaudianSettingsStorage(vault.files, DEFAULT_CLAUDIAN_SETTINGS).load()
      : { ...structuredClone(DEFAULT_CLAUDIAN_SETTINGS), enableAutoTitleGeneration: false };
    const fixture = await createFeatureHostFixture({
      app: new App(), vault, settings, afterPublish: () => surface.invalidate(),
    });
    const { plugin } = await createSessionBrowserHost({ conversations, host: {
      fixture,
      projects: createProjectsFake([
        projectRecord({ id: 'launch', name: 'Launch', createdAt: testDate({ days: -10 }).getTime() }),
        projectRecord({ id: 'empty', name: 'Empty', icon: 'lucide-rocket', color: 'green', createdAt: testDate({ days: -2 }).getTime() }),
      ]),
    } });
    vi.spyOn(plugin, 'mutateSettings');
    const navigation = {
      contentExists: () => true,
      getConversationStatus: () => ({ openState: 'closed', isRunning: false }) as const,
      openConversation: vi.fn().mockResolvedValue(undefined),
      startLinkedContentConversation: vi.fn().mockResolvedValue(undefined),
      startProjectConversation: vi.fn().mockResolvedValue(undefined),
    };
    const surface = new SessionManagerSurface({
      plugin,
      navigation,
      getActiveTab: () => null,
      isWide: () => wide,
      isSidebarShown: () => wide,
      onRefreshed: () => undefined,
      canCreateTab: () => true,
      requestNew: vi.fn(),
      requestQuickChat: vi.fn(),
      notifyOtherViews: vi.fn(),
    });
    const host = document.body.createDiv();
    onTestFinished(() => surface.dispose());
  surface.mountSidebar(host);
    surface.renderSidebar();
    const region = () => within(host).getByRole('region', { name: t('chat.projects.header') });
    return { host, navigation, plugin, region, settings: plugin.settings, surface, view: within(host) };
  }

  afterEach(() => {
    menus().length = 0;
  });

  it.each([true, false])('restores project expansion after reloading persisted settings (wide: %s)', async wide => {
    const vault = await DesktopVault.create();
    onTestFinished(() => vault.dispose());
    const reload = async () => {
      const ui = await createProjectSurface({ wide, vault });
      if (!wide) {
        ui.surface.mountHistoryControl(ui.host);
        fireEvent.click(ui.view.getByRole('button', { name: 'Chat history' }));
      }
      return ui;
    };
    let ui = await reload();
    const toggle = () => ui.view.getByRole('button', { name: 'Launch' });
    const expectExpanded = async (expanded: boolean) => {
      await waitFor(() => expect(toggle().getAttribute('aria-expanded')).toBe(String(expanded)));
      expect(ui.view.queryByText('Member session') !== null).toBe(expanded);
    };
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle());
    await expectExpanded(true);
    if (wide) {
      fireEvent.click(ui.view.getByRole('button', { name: 'Search' }));
      typeSearchQuery(ui.view.getByRole('searchbox'), 'member');
      fireEvent.click(toggle());
      await expectExpanded(false);
      fireEvent.keyDown(ui.view.getByRole('searchbox'), { key: 'Escape' });
      await expectExpanded(true);
    }
    ui.surface.dispose();
    ui.host.remove();

    ui = await reload();
    await expectExpanded(true);
    expect(ui.view.getByRole('button', { name: 'Empty' }).getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle());
    await expectExpanded(false);
    ui.surface.dispose();
    ui.host.remove();

    ui = await reload();
    await expectExpanded(false);
    ui.surface.dispose();
  });

  it('heads the projects with New project only, without a By project organization', async () => {
    const { host, region, view } = await createProjectSurface();
    const projectToggles = () => within(region()).getAllByRole('button', { expanded: false })
      .map(toggle => toggle.textContent);
    // Projects start collapsed, above the sessions, newest first until the user reorders them.
    expect(projectToggles()).toEqual([sectionName('Empty', 0), sectionName('Launch', 1)]);
    expect(within(view.getByRole('region', { name: 'Sessions' })).queryByText('Member session')).toBeNull();

    const newProject = within(region()).getByRole('button', { name: t('chat.projects.newProjectAction') });
    expect(newProject.tagName).toBe('BUTTON');
    expect(newProject.getAttribute('type')).toBe('button');
    fireEvent.click(newProject);
    const dialog = within(document.body).getByRole('dialog', { name: t('chat.projects.editor.titleNew') });
    expect(within(dialog).getByRole('textbox', { name: t('chat.projects.editor.name') })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect((await axe(host)).violations).toEqual([]);

    // Projects keep the user's dragged order, so the header has no sort menu.
    const header = region().querySelector<HTMLElement>('.claudian-session-projects-header')!;
    expect(within(header).getAllByRole('button').map(button => button.getAttribute('aria-label') ?? button.textContent))
      .toEqual([t('chat.projects.header'), t('chat.projects.newProjectAction')]);

    fireEvent.click(view.getByRole('button', { name: 'Session options' }));
    const sessionMenu = menus().at(-1)!;
    expect(sessionMenu.items.map(entry => entry.title)).toEqual(expect.arrayContaining(['In one list', 'By linked content']));
    expect(sessionMenu.items.map(entry => entry.title)).not.toContain('By project');
  });

  it('lists projects in the compact history menu as the sidebar does, with membership moves and New in a project', async () => {
    const { host, navigation, plugin, surface } = await createProjectSurface({ wide: false });
    surface.mountHistoryControl(host);
    fireEvent.click(within(host).getByRole('button', { name: 'Chat history' }));
    const menuEl = host.querySelector<HTMLElement>('.claudian-history-menu')!;
    const history = () => within(menuEl);
    const projects = () => within(history().getByRole('region', { name: t('chat.projects.header') }));
    const titles = () => menus().at(-1)!.items.map(entry => entry.title);

    // Same header actions and collapsed project rows as the sidebar.
    expect(projects().getAllByRole('button', { expanded: false }).map(toggle => toggle.textContent))
      .toEqual([sectionName('Empty', 0), sectionName('Launch', 1)]);
    fireEvent.click(projects().getByRole('button', { name: t('chat.projects.newProjectAction') }));
    const dialog = within(document.body).getByRole('dialog', { name: t('chat.projects.editor.titleNew') });
    expect(within(dialog).getByRole('textbox', { name: t('chat.projects.editor.name') })).toBeTruthy();
    // A real click presses first, and the dialog sits outside the menu.
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    fireEvent.pointerDown(cancel);
    fireEvent.click(cancel);
    expect(menuEl.hasClass('visible')).toBe(false);
    fireEvent.click(within(host).getByRole('button', { name: 'Chat history' }));
    // Members leave the session list; without a Pinned section, pinned sessions stay in it.
    const sessions = () => within(history().getByRole('region', { name: 'Sessions' }));
    expect(sessions().queryByText('Member session')).toBeNull();
    expect(sessions().getByText('Pinned session')).toBeTruthy();
    expect((await axe(menuEl)).violations).toEqual([]);

    fireEvent.click(projects().getByRole('button', { name: sectionName('Launch', 1) }));
    await vi.mocked(plugin.mutateSettings).mock.results.at(-1)!.value;
    await nextAnimationFrame();
    expect(projects().getByRole('button', { name: sectionName('Launch', 1) }).getAttribute('aria-expanded')).toBe('true');
    // Toggles inside the drop-up keep it open; only a press outside dismisses it.
    expect(menuEl.hasClass('visible')).toBe(true);
    fireEvent.click(history().getByRole('button', { name: 'Sessions' }));
    fireEvent.click(history().getByRole('button', { name: 'Sessions' }));
    expect(menuEl.hasClass('visible')).toBe(true);
    fireEvent.contextMenu(projects().getByText('Member session'));
    expect(titles()).toEqual(expect.arrayContaining([t('chat.projects.menu.moveTo'), t('chat.projects.menu.removeFrom')]));
    fireEvent.contextMenu(sessions().getByText('Loose session'));
    expect(titles()).toContain(t('chat.projects.menu.moveTo'));

    fireEvent.click(projects().getByRole('button', { name: t('chat.projects.newSessionIn', { name: 'Launch' }) }));
    await Promise.resolve();
    await Promise.resolve();
    expect(navigation.startProjectConversation).toHaveBeenCalledWith('launch');
    expect(menuEl.hasClass('visible')).toBe(false);

    fireEvent.click(within(host).getByRole('button', { name: 'Chat history' }));
    expect(menuEl.hasClass('visible')).toBe(true);
    fireEvent.pointerDown(document.body);
    expect(menuEl.hasClass('visible')).toBe(false);
  });

  it('offers no tab actions in the history menu while zen shows the wide layout', async () => {
    // Zen lends the history control even when its collapsed sidebar was left in the wide layout.
    const { host, navigation, surface } = await createProjectSurface({ wide: true });
    surface.mountHistoryControl(host);
    fireEvent.click(within(host).getByRole('button', { name: 'Chat history' }));
    const menuEl = host.querySelector<HTMLElement>('.claudian-history-menu')!;
    const history = within(menuEl);
    const row = history.getByText('Loose session');

    fireEvent.contextMenu(row);
    const titles = menus().at(-1)!.items.map(entry => entry.title);
    expect(titles).toContain('Rename');
    // Wide navigation never assembles a narrow tab.
    expect(titles).not.toContain('Open in new tab');
    expect(titles).not.toContain('Open in background tab');

    // The view's navigation routes a picked session to the wide viewer.
    fireEvent.click(row);
    await waitFor(() => expect(navigation.openConversation).toHaveBeenCalledWith('loose', undefined));

    // The archive switch re-renders the open menu in the wide layout too.
    fireEvent.click(within(host).getByRole('button', { name: 'Chat history' }));
    fireEvent.click(history.getByRole('button', { name: t('chat.sessions.showArchive') }));
    expect(history.getByRole('combobox').getAttribute('placeholder')).toBe(t('chat.sessions.searchArchived'));
  });

  it('keeps multi-selection with whichever list shows while zen borrows the menu from the wide layout', async () => {
    const { host, surface } = await createProjectSurface({ wide: true });
    surface.mountHistoryControl(host);
    const zenHost = document.body.createDiv();
    const sidebar = within(host.querySelector<HTMLElement>('.claudian-session-surface')!);
    const history = within(zenHost);
    // A real click presses first; the selection dismisses on presses outside its list.
    const selectsTwo = (list: typeof history) => {
      const row = (title: string) => list.getByText(title).closest<HTMLElement>('.claudian-history-item-content')!;
      for (const title of ['Loose session', 'Pinned session']) {
        fireEvent.pointerDown(row(title), { altKey: true });
        fireEvent.click(row(title), { altKey: true });
      }
      fireEvent.contextMenu(row('Pinned session'));
      return menus().at(-1)!.items.map(entry => entry.title).some(title => title.includes('2 sessions'));
    };

    // Returned unchanged, the sidebar takes the list back before the user selects in it.
    let release = surface.lendHistoryControl(zenHost);
    fireEvent.click(history.getByRole('button', { name: 'Chat history' }));
    fireEvent.pointerDown(document.body);
    release();
    expect(selectsTwo(sidebar)).toBe(true);
    fireEvent.click(document.body);

    // A list change while lent renders the open menu, not the collapsed sidebar behind zen.
    release = surface.lendHistoryControl(zenHost);
    fireEvent.click(history.getByRole('button', { name: 'Chat history' }));
    surface.invalidate();
    await nextAnimationFrame();
    expect(selectsTwo(history)).toBe(true);
    release();

    // A stale release leaves a later lend, and a rename begun in it, alone.
    const nextHost = document.body.createDiv();
    onTestFinished(surface.lendHistoryControl(nextHost));
    fireEvent.click(within(nextHost).getByRole('button', { name: 'Chat history' }));
    fireEvent.contextMenu(within(nextHost).getByText('Loose session'));
    menus().at(-1)!.items.find(entry => entry.title === 'Rename')!.clickHandler!();
    const title = await within(nextHost).findByRole('textbox', { name: 'Conversation title' });
    release();
    expect(nextHost.contains(title)).toBe(true);
    expect(title.isConnected).toBe(true);
  });

  it('drops a multi-selection when the compact history control moves to or from zen', async () => {
    const { host, surface } = await createProjectSurface({ wide: false });
    surface.mountHistoryControl(host);
    const zenHost = document.body.createDiv();
    const selected = () => document.querySelectorAll('.claudian-history-item--selected').length;
    // A real click presses first; the selection dismisses on presses outside its list.
    const selectTwo = (root: HTMLElement) => {
      fireEvent.click(within(root).getByRole('button', { name: 'Chat history' }));
      for (const title of ['Loose session', 'Pinned session']) {
        const row = within(root).getByText(title).closest<HTMLElement>('.claudian-history-item-content')!;
        fireEvent.pointerDown(row, { altKey: true });
        fireEvent.click(row, { altKey: true });
      }
      expect(selected()).toBe(2);
    };

    // The selection's dismissal listeners belong to the window the list leaves.
    selectTwo(host);
    const release = surface.lendHistoryControl(zenHost);
    expect(selected()).toBe(0);
    selectTwo(zenHost);
    release();
    expect(selected()).toBe(0);
  });

  it('keeps an expanded project header in place in the compact menu, which scrolls as one list', async () => {
    const { host, plugin, surface } = await createProjectSurface({ wide: false });
    surface.mountHistoryControl(host);
    fireEvent.click(within(host).getByRole('button', { name: 'Chat history' }));
    const menuEl = host.querySelector<HTMLElement>('.claudian-history-menu')!;
    // jsdom has no layout: stack every row 40px tall in document order inside a 400px list.
    const rowSelector = '.claudian-history-item, .claudian-session-group-header, .claudian-history-header';
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 300, width: 300 }) as DOMRect;
    const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const list = menuEl.querySelector<HTMLElement>('.claudian-history-list')!;
      if (this === list) return rect(0, 400);
      const rows = Array.from(list.querySelectorAll<HTMLElement>(rowSelector));
      const index = rows.indexOf(this);
      return index < 0 ? rect(0, 0) : rect(index * 40 - list.scrollTop, 40);
    });
    try {
      const launchHeader = () => menuEl.querySelector<HTMLElement>('[data-project-id="launch"]')!;
      const before = launchHeader().getBoundingClientRect().top;
      fireEvent.click(within(menuEl).getByRole('button', { name: sectionName('Launch', 1) }));
      await vi.mocked(plugin.mutateSettings).mock.results.at(-1)!.value;
      await nextAnimationFrame();
      expect(within(menuEl).getByText('Member session')).toBeTruthy();
      expect(launchHeader().getBoundingClientRect().top).toBe(before);
    } finally {
      layout.mockRestore();
    }
  });

  it('keeps the wide session list at the top when newer sessions load above it, as after startup', async () => {
    const { host, plugin, surface } = await createProjectSurface();
    const sessionList = () => host.querySelector<HTMLElement>('.claudian-session-list-items')!;
    // jsdom has no layout: stack every session row 40px tall in document order.
    const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const list = sessionList();
      const index = Array.from(list.querySelectorAll<HTMLElement>('.claudian-history-item, .claudian-session-group-header')).indexOf(this);
      const top = this === list ? 0 : index * 40 - list.scrollTop;
      const height = this === list ? 400 : index < 0 ? 0 : 40;
      return { top, bottom: top + height, height, left: 0, right: 300, width: 300 } as DOMRect;
    });
    try {
      const newer = (minutes: number) => conversation(`newer-${minutes}`, { lastActivityAt: testDate({ minutes }).getTime() });
      plugin.getConversationList().push(...Array.from({ length: 20 }, (_, index) => newer(-index)));
      surface.invalidate();
      await nextAnimationFrame();
      expect(sessionList().scrollTop).toBe(0);

      // A scrolled list keeps its first visible row in place instead.
      sessionList().scrollTop = 80;
      plugin.getConversationList().push(newer(1));
      surface.invalidate();
      await nextAnimationFrame();
      expect(sessionList().scrollTop).toBe(120);
    } finally {
      layout.mockRestore();
    }
  });

  it('keeps a project expanded across re-renders and the archive, which hides the section', async () => {
    const { host, plugin, region, surface, view } = await createProjectSurface();

    const emptyToggle = () => within(region()).getByRole('button', { name: sectionName('Empty', 0) });
    const emptyHeader = () => region().querySelector<HTMLElement>('[data-project-id="empty"]')!;
    const launchHeader = () => region().querySelector<HTMLElement>('[data-project-id="launch"]')!;
    // A chosen icon stays in both states; the default folder swaps (Launch, below).
    expect(folderIcon(emptyToggle())).toBe('lucide-rocket');
    // A colored project is tinted with its color as one card: the collapsed header alone, then header and members.
    expect(emptyHeader().classList).toContain('claudian-project-color--green');
    expect(emptyHeader().classList).not.toContain('claudian-session-group-header--expanded');
    expect(launchHeader().className).not.toMatch(/claudian-project-color--/);
    fireEvent.click(emptyToggle());
    await vi.mocked(plugin.mutateSettings).mock.results.at(-1)!.value;
    await nextAnimationFrame();
    expect(within(region()).getByText(t('chat.projects.noSessions'))).toBeTruthy();
    expect(folderIcon(emptyToggle())).toBe('lucide-rocket');
    expect(emptyHeader().classList).toContain('claudian-session-group-header--expanded');
    expect(within(region()).getByText(t('chat.projects.noSessions')).closest('.claudian-session-group-body')!.classList)
      .toContain('claudian-project-color--green');
    surface.invalidate();
    await nextAnimationFrame();
    expect(emptyToggle().getAttribute('aria-expanded')).toBe('true');
    expect(folderIcon(emptyToggle())).toBe('lucide-rocket');
    fireEvent.click(emptyToggle());
    await vi.mocked(plugin.mutateSettings).mock.results.at(-1)!.value;
    await nextAnimationFrame();
    expect(folderIcon(emptyToggle())).toBe('lucide-rocket');
    fireEvent.click(emptyToggle());
    await vi.mocked(plugin.mutateSettings).mock.results.at(-1)!.value;
    await nextAnimationFrame();

    fireEvent.click(host.querySelector('.claudian-session-archive-control')!);
    expect(view.queryByRole('region', { name: t('chat.projects.header') })).toBeNull();
    fireEvent.click(host.querySelector('.claudian-session-archive-control')!);
    expect(within(region()).getByRole('button', { name: sectionName('Empty', 0) }).getAttribute('aria-expanded'))
      .toBe('true');
  });

  it('finds project members by search under their expanded project, then restores the collapsed projects', async () => {
    const { host, region, view } = await createProjectSurface();
    fireEvent.click(host.querySelector('.claudian-session-search-control')!);
    const searchBox = view.getByRole('searchbox', { name: 'Search sessions' });

    typeSearchQuery(searchBox, 'member');
    expect(within(region()).getAllByRole('button', { expanded: true }).map(toggle => toggle.textContent))
      .toEqual(['Projects', sectionName('Launch', 1)]);
    expect(within(region()).getByText('Member session')).toBeTruthy();
    expect(folderIcon(within(region()).getByRole('button', { name: sectionName('Launch', 1) }))).toBe('lucide-folder-open');
    expect(within(region()).queryByRole('button', { name: sectionName('Empty', 0) })).toBeNull();

    fireEvent.keyDown(view.getByRole('searchbox', { name: 'Search sessions' }), { key: 'Escape' });
    expect(within(region()).getAllByRole('button', { expanded: false })).toHaveLength(2);
    expect(folderIcon(within(region()).getByRole('button', { name: sectionName('Launch', 1) }))).toBe('lucide-folder');
  });

  it('collapses the projects and sessions sections from their headers, across re-renders', async () => {
    const { host, region, plugin, surface, view } = await createProjectSurface();
    await plugin.mutateSettings(settings => { settings.sessionManagerOrganization = 'linked-content'; });
    surface.invalidate();
    await nextAnimationFrame();
    const sessions = () => view.getByRole('region', { name: 'Sessions' });
    // Named by their visible header labels: an aria-label would make Obsidian show it as a hover tooltip over every row.
    const pinned = view.getByRole('region', { name: 'Pinned' });
    for (const named of [region(), sessions(), pinned]) expect(named.hasAttribute('aria-label')).toBe(false);
    const projectsToggle = () => within(region()).getByRole('button', { name: t('chat.projects.header') });
    const sessionsToggle = () => within(sessions()).getByRole('button', { name: 'Sessions' });
    const projectRow = () => within(region()).queryByRole('button', { name: sectionName('Launch', 1) });
    const sessionRow = () => within(sessions()).queryByRole('button', { name: /^Loose session/ });
    for (const toggle of [projectsToggle(), sessionsToggle()]) {
      expect(toggle.tagName).toBe('BUTTON');
      expect(toggle.getAttribute('type')).toBe('button');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
    }
    expect(projectRow()).not.toBeNull();
    expect(sessionRow()).not.toBeNull();

    // The header actions sit beside the toggle and never collapse their section.
    fireEvent.click(within(region()).getByRole('button', { name: t('chat.projects.newProjectAction') }));
    fireEvent.click(within(sessions()).getByRole('button', { name: 'Session options' }));
    fireEvent.click(within(sessions()).getByRole('button', { name: 'Collapse all groups' }));
    expect(projectsToggle().getAttribute('aria-expanded')).toBe('true');
    expect(sessionsToggle().getAttribute('aria-expanded')).toBe('true');
    expect(projectRow()).not.toBeNull();
    fireEvent.click(within(sessions()).getByRole('button', { name: 'Expand all groups' }));
    expect(sessionRow()).not.toBeNull();

    fireEvent.click(projectsToggle());
    expect(projectsToggle().getAttribute('aria-expanded')).toBe('false');
    expect(projectRow()).toBeNull();
    expect(sessionRow()).not.toBeNull();

    fireEvent.click(sessionsToggle());
    expect(sessionsToggle().getAttribute('aria-expanded')).toBe('false');
    expect(sessionRow()).toBeNull();
    expect(within(sessions()).getByRole('button', { name: 'Collapse all groups' })).toBeTruthy();
    expect((await axe(host)).violations).toEqual([]);

    surface.invalidate();
    await nextAnimationFrame();
    expect(projectsToggle().getAttribute('aria-expanded')).toBe('false');
    expect(sessionsToggle().getAttribute('aria-expanded')).toBe('false');
    expect(projectRow()).toBeNull();
    expect(sessionRow()).toBeNull();

    fireEvent.click(sessionsToggle());
    expect(sessionRow()).not.toBeNull();
    // The archive keeps its own section state.
    fireEvent.click(host.querySelector('.claudian-session-archive-control')!);
    const archived = view.getByRole('region', { name: 'Archived' });
    expect(archived.hasAttribute('aria-label')).toBe(false);
    expect(within(archived).getByRole('button', { name: 'Archived' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('shows matches in collapsed sections while searching, then restores the collapse', async () => {
    const { host, region, view } = await createProjectSurface();
    fireEvent.click(within(region()).getByRole('button', { name: t('chat.projects.header') }));
    fireEvent.click(host.querySelector('.claudian-session-search-control')!);

    typeSearchQuery(view.getByRole('searchbox', { name: 'Search sessions' }), 'member');
    expect(within(region()).getByRole('button', { name: t('chat.projects.header') }).getAttribute('aria-expanded'))
      .toBe('true');
    expect(within(region()).getByRole('button', { name: sectionName('Launch', 1) })).toBeTruthy();

    fireEvent.keyDown(view.getByRole('searchbox', { name: 'Search sessions' }), { key: 'Escape' });
    expect(within(region()).getByRole('button', { name: t('chat.projects.header') }).getAttribute('aria-expanded'))
      .toBe('false');
    expect(within(region()).queryByRole('button', { name: sectionName('Launch', 1) })).toBeNull();
  });

  describe('compact history search', () => {
    async function openCompactHistory() {
      const surfaceHarness = await createProjectSurface({ wide: false });
      const { host, surface } = surfaceHarness;
      surface.mountHistoryControl(host);
      const historyButton = within(host).getByRole('button', { name: 'Chat history' });
      fireEvent.click(historyButton);
      const menuEl = host.querySelector<HTMLElement>('.claudian-history-menu')!;
      const history = within(menuEl);
      // Named by its placeholder, which follows the archive view.
      const searchBox = () => history.getByRole('combobox') as HTMLInputElement;
      /** The title of the row the search box marks active, or null when none is. */
      const activeTitle = () => {
        const id = searchBox().getAttribute('aria-activedescendant');
        if (!id) return null;
        const row = menuEl.ownerDocument.getElementById(id);
        expect(row && menuEl.contains(row)).toBe(true);
        return row!.querySelector('.claudian-history-item-title')!.textContent;
      };
      const type = (value: string) => fireEvent.input(searchBox(), { target: { value } });
      return { ...surfaceHarness, activeTitle, history, historyButton, menuEl, searchBox, type };
    }

    it('focuses the search on open and filters with the session search, opening members of collapsed projects', async () => {
      const { activeTitle, history, menuEl, region, searchBox, type } = await openCompactHistory();
      expect(searchBox().ownerDocument.activeElement).toBe(searchBox());
      expect(history.getByRole('combobox', { name: t('chat.sessions.search') })).toBe(searchBox());
      expect(searchBox().getAttribute('placeholder')).toBe(t('chat.sessions.search'));
      expect(activeTitle()).toBeNull();
      expect(history.queryByText('Member session')).toBeNull();

      type('member');
      expect(within(region()).getByText('Member session')).toBeTruthy();
      expect(history.queryByText('Loose session')).toBeNull();
      expect(history.queryByText('Pinned session')).toBeNull();
      expect(activeTitle()).toBe('Member session');
      // The field survives re-rendering the list it filters.
      expect(searchBox().ownerDocument.activeElement).toBe(searchBox());
      expect((await axe(menuEl)).violations).toEqual([]);

      type('no such session');
      expect(history.getByText(t('chat.sessions.noMatch'))).toBeTruthy();
      expect(activeTitle()).toBeNull();
    });

    it('moves the active match with the arrow keys and opens it with Enter', async () => {
      const { activeTitle, historyButton, menuEl, navigation, searchBox, surface, type } = await openCompactHistory();
      type('session');
      // Only a keyboard move scrolls; re-renders keep the reader's position.
      const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
      onTestFinished(() => scroll.mockRestore());
      surface.invalidate();
      await nextAnimationFrame();
      expect(scroll).not.toHaveBeenCalled();
      const titles = Array.from(menuEl.querySelectorAll('.claudian-history-item-title'), title => title.textContent);
      expect(titles.sort()).toEqual(['Loose session', 'Member session', 'Pinned session']);
      const order = Array.from(menuEl.querySelectorAll('.claudian-history-item-title'), title => title.textContent);
      expect(activeTitle()).toBe(order[0]);

      fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
      expect(activeTitle()).toBe(order[1]);
      expect(scroll.mock.contexts).toEqual([menuEl.ownerDocument.getElementById(searchBox().getAttribute('aria-activedescendant')!)]);
      fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
      fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
      expect(activeTitle()).toBe(order[2]);
      fireEvent.keyDown(searchBox(), { key: 'ArrowUp' });
      expect(activeTitle()).toBe(order[1]);
      // Composition owns its keys.
      fireEvent.keyDown(searchBox(), { key: 'ArrowDown', isComposing: true });
      expect(activeTitle()).toBe(order[1]);

      fireEvent.keyDown(searchBox(), { key: 'Enter' });
      await waitFor(() => expect(menuEl.hasClass('visible')).toBe(false));
      const expectedId = { 'Loose session': 'loose', 'Member session': 'member', 'Pinned session': 'pinned' }[order[1]!];
      expect(navigation.openConversation).toHaveBeenCalledWith(expectedId, undefined);
      // The hidden search gives focus back to the button rather than dropping it.
      expect(menuEl.ownerDocument.activeElement).toBe(historyButton);
    });

    it('clears the query on the first Escape and closes on the second, starting fresh when reopened', async () => {
      const { history, historyButton, menuEl, searchBox, surface, type } = await openCompactHistory();
      fireEvent.compositionStart(searchBox());
      expect(surface.isComposing).toBe(true);
      fireEvent.compositionEnd(searchBox());
      expect(surface.isComposing).toBe(false);

      type('loose');
      expect(surface.handleEscape()).toBe(true);
      expect(searchBox().value).toBe('');
      expect(history.getByText('Pinned session')).toBeTruthy();
      expect(menuEl.hasClass('visible')).toBe(true);
      expect(searchBox().ownerDocument.activeElement).toBe(searchBox());

      expect(surface.handleEscape()).toBe(true);
      expect(menuEl.hasClass('visible')).toBe(false);
      expect(historyButton.ownerDocument.activeElement).toBe(historyButton);
      expect(surface.handleEscape()).toBe(false);

      fireEvent.click(historyButton);
      type('loose');
      fireEvent.click(historyButton);
      fireEvent.click(historyButton);
      expect(searchBox().value).toBe('');
      expect(history.getByText('Pinned session')).toBeTruthy();
    });

    it('skips sessions in a collapsed section, even when the active match was collapsed away', async () => {
      const { activeTitle, history, menuEl, navigation, region, searchBox, type } = await openCompactHistory();
      type('session');
      expect(within(region()).getByText('Member session')).toBeTruthy();
      // Make the project member the active match, then collapse its section without leaving the field.
      while (activeTitle() !== 'Member session') fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
      fireEvent.click(within(region()).getByRole('button', { name: t('chat.projects.header') }));
      const visible = () => history.queryAllByRole('button', { name: /session/ })
        .filter(row => row.matches('.claudian-history-item-content'))
        .map(row => row.querySelector('.claudian-history-item-title')!.textContent);
      expect(visible()).not.toContain('Member session');

      fireEvent.keyDown(searchBox(), { key: 'Enter' });
      await waitFor(() => expect(menuEl.hasClass('visible')).toBe(false));
      const opened = vi.mocked(navigation.openConversation).mock.calls.map(([id]) => id);
      expect(opened).toHaveLength(1);
      expect(opened[0]).not.toBe('member');
    });

    it('drops the keyboard choice when an outside press hides the menu and it reopens', async () => {
      const { activeTitle, historyButton, menuEl, searchBox } = await openCompactHistory();
      fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
      expect(activeTitle()).not.toBeNull();

      fireEvent.pointerDown(document.body);
      fireEvent.click(historyButton);
      expect(menuEl.hasClass('visible')).toBe(true);
      expect(activeTitle()).toBeNull();
      expect(menuEl.querySelector('.claudian-history-item--keyboard-active')).toBeNull();
    });

    it('switches to the archive from the search bar, which then searches archived sessions', async () => {
      const { history, searchBox, type } = await openCompactHistory();
      type('loose');
      fireEvent.click(history.getByRole('button', { name: t('chat.sessions.showArchive') }));
      expect(searchBox().value).toBe('');
      expect(history.getByRole('combobox', { name: t('chat.sessions.searchArchived') })).toBe(searchBox());
      expect(history.queryByText('Pinned session')).toBeNull();
      fireEvent.click(history.getByRole('button', { name: t('chat.sessions.showSessions') }));
      expect(searchBox().getAttribute('placeholder')).toBe(t('chat.sessions.search'));
      expect(history.getByText('Pinned session')).toBeTruthy();
    });
  });
});
