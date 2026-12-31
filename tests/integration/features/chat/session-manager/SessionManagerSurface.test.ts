import { axe } from '@test/helpers/accessibility';
import { nextAnimationFrame } from '@test/helpers/dom/animationFrames';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
/** @vitest-environment jsdom */
import { registerChatTestProvider } from '@test/helpers/features/chat/ChatProviderFixture';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { testClock, testDate } from '@test/helpers/testClock';
import { createEvent, fireEvent, within } from '@testing-library/dom';
import { App, Menu, setIcon } from 'obsidian';
import type { MockInstance } from 'vitest';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ConversationMeta, ProjectRecord } from '@/core/types';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import { SessionManagerSurface } from '@/features/chat/session-manager/SessionManagerSurface';
import type { HistoryConversationStatus } from '@/features/chat/session-manager/SessionStatusPresentation';
import type { SessionSurfaceNavigation } from '@/features/chat/session-manager/SessionSurfaceShared';
import { ChatViewPublisher } from '@/features/chat/workspace/ChatViewPublisher';
import { t } from '@/i18n/i18n';

/** Longer than the sidebar search pause before filtering; the pause itself is not a contract. */
const SEARCH_SETTLE_MS = 1000;

type MockMenuItem = { title: string; checked: boolean | null; clickHandler: (() => void) | null };
type MockMenu = { items: MockMenuItem[] };

const menuInstances = (): MockMenu[] => (Menu as unknown as { instances: MockMenu[] }).instances;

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

interface HarnessOptions {
  doc?: Document;
  conversations?: ConversationMeta[];
  projects?: ProjectRecord[];
  settings?: Partial<import('@/core/types').ClaudianSettings>;
  wide?: boolean;
  canCreateTab?: boolean | null;
}

async function createHarness(options: HarnessOptions = {}) {
  const conversations = [...(options.conversations ?? [])];
  const fixture = await createFeatureHostFixture({
    app: new App(), settings: { enableAutoTitleGeneration: false, ...options.settings },
    afterPublish: (value, previous) => publisher.publishSettings(value, previous),
  });
  const { plugin } = await createSessionBrowserHost({ conversations, host: {
    fixture,
    projects: createProjectsFake(options.projects),
    assignConversationToCurrentDevice: vi.fn().mockResolvedValue(true),
    renameConversation: vi.fn().mockResolvedValue(undefined),
    setLinkedContentPinned: vi.fn().mockResolvedValue(undefined),
  } });
  const settings = plugin.settings;
  vi.spyOn(plugin, 'mutateSettings');
  const navigation = {
    contentExists: vi.fn((_contentPath: string) => true),
    getConversationStatus: vi.fn((_id: string): HistoryConversationStatus => ({ openState: 'closed', isRunning: false })),
    openConversation: vi.fn().mockResolvedValue(undefined),
    startDraft: vi.fn().mockResolvedValue(undefined),
  } satisfies SessionSurfaceNavigation;
  const state = {
    wide: options.wide ?? true,
    canCreateTab: options.canCreateTab === undefined ? true : options.canCreateTab,
  };
  const requestNew = vi.fn();
  const notifyOtherViews = vi.fn();
  const surface = new SessionManagerSurface({
    plugin,
    navigation,
    getActiveTab: () => null,
    isWide: () => state.wide,
    isSidebarShown: () => state.wide,
    onRefreshed: () => undefined,
    canCreateTab: () => state.canCreateTab,
    requestNew,
    requestQuickChat: vi.fn(),
    notifyOtherViews,
  });
  onTestFinished(() => surface.dispose());
  const publisher = new ChatViewPublisher({
    views: { getAllViews: () => [
      { notifyConversationListChanged: () => surface.invalidate() },
      { notifyConversationListChanged: notifyOtherViews },
    ] as never },
    zenMode: { reconcile: vi.fn() }, appearance: { reconcile: vi.fn() }, inactiveSessions: { request: vi.fn() },
    hasLoadedAllSessionMetadata: () => true,
  });
  const sidebarEl = (options.doc ?? document).body.createDiv();
  surface.mountSidebar(sidebarEl);
  const navEl = (options.doc ?? document).body.createDiv();
  surface.mountHistoryControl(navEl);

  return {
    conversations,
    historyButton: navEl.querySelector<HTMLInputElement>('.claudian-history-btn')!,
    historyMenu: navEl.querySelector<HTMLElement>('.claudian-history-menu')!,
    navigation,
    notifyOtherViews,
    plugin,
    requestNew,
    sessionSurfaceEl: sidebarEl.querySelector<HTMLElement>('.claudian-session-surface')!,
    settings,
    sidebarEl,
    state,
    surface,
  };
}

function renderedIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('.claudian-history-item')]
    .map((item: HTMLElement) => item.getAttribute('data-conversation-id')!);
}

function findItem(container: HTMLElement, conversationId: string) {
  return [...container.querySelectorAll<HTMLElement>('.claudian-history-item')]
    .find((item: HTMLElement) => item.getAttribute('data-conversation-id') === conversationId)!;
}

function navLabel(control: HTMLElement | null): string | null | undefined {
  return control?.querySelector<HTMLElement>('.claudian-session-nav-label')?.textContent;
}

function archiveToggle(menu: HTMLElement, label: 'showArchive' | 'showSessions'): HTMLElement {
  return within(menu).getByRole('button', { name: t(`chat.sessions.${label}`) });
}

function sessionsHeaderLabel(container: HTMLElement): string | null | undefined {
  return container.querySelector<HTMLElement>('.claudian-session-list-header')
    ?.querySelector<HTMLElement>('.claudian-history-section-label')?.textContent;
}

function searchInput(container: HTMLElement) {
  return container.querySelector<HTMLInputElement>('.claudian-session-search-input')!;
}

/** Holds the sidebar's typing pause so `typeSearch` settles it explicitly. */
function useSearchTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
}

/** Types a query and lets the typing pause pass; needs `useSearchTimers()`. */
function typeSearch(container: HTMLElement, value: string): void {
  const input = searchInput(container);
  input.value = value;
  fireEvent.input(input);
  vi.advanceTimersByTime(SEARCH_SETTLE_MS);
}

function headerActions(container: HTMLElement) {
  return container.querySelector<HTMLElement>('.claudian-session-list-header')!
    .querySelector<HTMLElement>('.claudian-session-header-actions')!;
}

afterEach(() => {
  vi.restoreAllMocks();
  menuInstances().length = 0;
});

describe('SessionManagerSurface session header', () => {
  it('renders New and Search navigation above the Sessions header, and Archive in the footer', async () => {
    const h = await createHarness({ conversations: [conversation('first')] });

    h.surface.renderSidebar();

    const container = h.sessionSurfaceEl;
    const actions = headerActions(container);
    const optionsButton = actions?.querySelectorAll<HTMLElement>('button')[0];
    const newButton = container.querySelector<HTMLElement>('.claudian-session-new-control')!;
    const searchButton = container.querySelector<HTMLInputElement>('.claudian-session-search-control')!;
    const archiveButton = h.sidebarEl.querySelector<HTMLElement>('.claudian-session-archive-control')!;
    expect(sessionsHeaderLabel(container)).toBe('Sessions');
    expect(actions?.children).toHaveLength(1);
    expect(optionsButton?.getAttribute('aria-label')).toBe('Session options');
    expect(newButton?.tagName).toBe('DIV');
    expect(newButton?.getAttribute('role')).toBe('button');
    expect(newButton?.getAttribute('tabindex')).toBe('0');
    expect(newButton?.getAttribute('aria-label')).toBeNull();
    expect(newButton?.querySelector<HTMLElement>('.claudian-session-new-label')?.textContent).toBe('New');
    expect(setIcon).toHaveBeenCalledWith(
      newButton.querySelector<HTMLElement>('.claudian-session-new-icon')!,
      'square-pen',
    );
    expect(searchButton?.getAttribute('aria-label')).toBeNull();
    expect(navLabel(searchButton)).toBe('Search');
    expect(container.querySelector<HTMLElement>('.claudian-session-files-control')!).toBeNull();
    expect(archiveButton?.getAttribute('aria-label')).toBeNull();
    expect(container.querySelector<HTMLElement>('.claudian-history-list')!).not.toBeNull();

    newButton?.click();
    expect(h.requestNew).toHaveBeenCalledTimes(1);
    expect(searchInput(container)).toBeNull();
    searchButton?.click();
    expect(searchInput(container)).not.toBeNull();
    expect(container.querySelector<HTMLInputElement>('.claudian-session-search-control')!).toBeNull();
  });

  it('switches between active and archived session manager views', async () => {
    const h = await createHarness({
      conversations: [
        conversation('active'),
        conversation('archived', { isArchived: true }),
      ],
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    const archiveControl = h.sidebarEl.querySelector<HTMLElement>('.claudian-session-archive-control')!;
    expect(archiveControl.getAttribute('aria-pressed')).toBe('false');
    expect(renderedIds(container)).toEqual(['active']);

    archiveControl.click();

    // The footer persists across list renders and marks the archive as open.
    expect(h.sidebarEl.querySelector<HTMLElement>('.claudian-session-archive-control')!).toBe(archiveControl);
    expect(archiveControl.getAttribute('aria-pressed')).toBe('true');
    expect(sessionsHeaderLabel(container)).toBe('Archived');
    expect(renderedIds(container)).toEqual(['archived']);

    archiveControl.click();

    expect(h.sidebarEl.querySelector<HTMLElement>('.claudian-session-archive-control')!.getAttribute('aria-pressed'))
      .toBe('false');
    expect(sessionsHeaderLabel(container)).toBe('Sessions');
    expect(renderedIds(container)).toEqual(['active']);
  });

  it('renders an inline search field and routes query and close interactions', async () => {
    const h = await createHarness({
      conversations: [
        conversation('roadmap-review', { title: 'Roadmap review' }),
        conversation('roadmap-draft', { title: 'Roadmap draft' }),
        conversation('plan', { title: '项目计划 notes' }),
        conversation('groceries', { title: 'Groceries' }),
      ],
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    useSearchTimers();
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    typeSearch(container, 'roadmap');

    const input = searchInput(container);
    expect(input.value).toBe('roadmap');
    expect(input.getAttribute('placeholder')).toBe('Search sessions');
    expect(container.querySelector<HTMLInputElement>('.claudian-session-search-close')!).toBeNull();
    expect(renderedIds(container).sort()).toEqual(['roadmap-draft', 'roadmap-review']);

    typeSearch(container, 'roadmap review');
    expect(renderedIds(container)).toEqual(['roadmap-review']);

    const composingInput = searchInput(container);
    fireEvent.compositionStart(composingInput);
    composingInput.value = '项目计划';
    fireEvent.input(composingInput, {isComposing: true});
    expect(searchInput(container)).toBe(composingInput);
    expect(renderedIds(container)).toEqual(['roadmap-review']);
    const composingEscape = createEvent.keyDown(composingInput, { key: 'Escape', isComposing: true });
    vi.spyOn(composingEscape, 'preventDefault');
    vi.spyOn(composingEscape, 'stopPropagation');
    composingInput.dispatchEvent(composingEscape);
    expect(searchInput(container)).toBe(composingInput);
    expect(composingEscape.preventDefault).not.toHaveBeenCalled();
    expect(composingEscape.stopPropagation).toHaveBeenCalledTimes(1);

    fireEvent.compositionEnd(composingInput);
    expect(renderedIds(container)).toEqual(['plan']);
    const committedInput = searchInput(container);
    expect(committedInput.value).toBe('项目计划');
    // The input event that follows compositionend must not render the committed text twice.
    fireEvent.input(composingInput, {isComposing: false});
    expect(searchInput(container)).toBe(committedInput);

    const escape = createEvent.keyDown(committedInput, { key: 'Escape', isComposing: false });
    vi.spyOn(escape, 'preventDefault');
    vi.spyOn(escape, 'stopPropagation');
    committedInput.dispatchEvent(escape);
    expect(escape.preventDefault).toHaveBeenCalledTimes(1);
    expect(searchInput(container)).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.claudian-session-search-control')!).not.toBeNull();
    expect(renderedIds(container)).toHaveLength(4);
  });

  it('keeps the search field while typing and filters once typing pauses', async () => {
    const h = await createHarness({
      conversations: [
        conversation('roadmap-review', { title: 'Roadmap review' }),
        conversation('roadmap-draft', { title: 'Roadmap draft' }),
        conversation('groceries', { title: 'Groceries' }),
      ],
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    const input = searchInput(container);
    expect(document.activeElement).toBe(input);
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');
    useSearchTimers();

    for (const value of ['r', 'ro', 'road']) {
      input.value = value;
      fireEvent.input(input);
    }

    expect(searchInput(container)).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(render).not.toHaveBeenCalled();
    expect(renderedIds(container)).toHaveLength(3);

    vi.advanceTimersByTime(SEARCH_SETTLE_MS);

    expect(render).toHaveBeenCalledTimes(1);
    expect(renderedIds(container).sort()).toEqual(['roadmap-draft', 'roadmap-review']);
    expect(searchInput(container)).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it('restores session and pinned scroll positions after search', async () => {
    const h = await createHarness({
      conversations: [
        conversation('pinned', { title: 'Pinned notes', isPinned: true }),
        conversation('session', { title: 'Session notes' }),
      ],
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    const scrollLists = () => {
      const list = container.querySelector<HTMLElement>('.claudian-history-list')!;
      return {
        pinnedList: list.querySelector<HTMLElement>('.claudian-history-section--pinned')!
          .querySelector<HTMLElement>('.claudian-history-section-items')!,
        sessionList: list.querySelector<HTMLElement>('.claudian-session-list-items')!,
      };
    };
    scrollLists().pinnedList.scrollTop = 40;
    scrollLists().sessionList.scrollTop = 160;

    useSearchTimers();
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    typeSearch(container, 'notes');
    scrollLists().pinnedList.scrollTop = 0;
    scrollLists().sessionList.scrollTop = 0;
    h.surface.handleEscape();

    expect(searchInput(container)).toBeNull();
    expect(scrollLists().pinnedList.scrollTop).toBe(40);
    expect(scrollLists().sessionList.scrollTop).toBe(160);
  });

  it('dismisses search after outside pointer and keyboard focus interactions', async () => {
    const h = await createHarness({ conversations: [conversation('first')] });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    const activateSearch = () => container.querySelector<HTMLElement>('.claudian-session-search-control')!.click();
    const isSearchOpen = () => searchInput(container) !== null;
    activateSearch();
    await new Promise<void>(resolve => queueMicrotask(resolve));
    const outsideTarget = container.querySelector<HTMLElement>('.claudian-history-list')!;
    fireEvent.focusIn(searchInput(container));
    expect(isSearchOpen()).toBe(true);
    fireEvent.pointerDown(outsideTarget);
    fireEvent.focusIn(outsideTarget);
    expect(isSearchOpen()).toBe(true);
    fireEvent.click(outsideTarget);
    expect(isSearchOpen()).toBe(true);
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(isSearchOpen()).toBe(false);

    activateSearch();
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(isSearchOpen()).toBe(true);
    const keyboardTarget = container.querySelector<HTMLElement>('.claudian-history-list')!;
    fireEvent.keyDown(keyboardTarget, { key: 'Tab' });
    fireEvent.focusIn(keyboardTarget);
    expect(isSearchOpen()).toBe(false);
  });

  it('collapses and expands every linked-content group from the session header', async () => {
    const h = await createHarness({
      conversations: [
        conversation('linked', { linkedContentPath: 'Projects/Plan.md' }),
        conversation('unlinked'),
      ],
      settings: { sessionManagerOrganization: 'linked-content' },
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    const toggleButton = () => headerActions(container).querySelectorAll<HTMLElement>('button')[1];
    const groupHeader = (kind: string) => [...container.querySelectorAll<HTMLElement>('.claudian-session-group-header')]
      .find((header: HTMLElement) => header.getAttribute('data-group-kind') === kind)!;
    const collapsedBodies = () => [...container.querySelectorAll<HTMLElement>('.claudian-session-group-body')]
      .filter((body) => body.hasClass('claudian-session-group-body--collapsed'))
      .map((body) => body.getAttribute('data-group-key'))
      .sort();

    expect(headerActions(container).children).toHaveLength(2);
    const collapseIcon = toggleButton().querySelector<HTMLElement>('.claudian-session-header-icon')!;
    expect(toggleButton().getAttribute('aria-label')).toBe('Collapse all groups');
    expect(collapseIcon.dataset.iconState).toBe('collapse');
    expect(collapseIcon.children[0]?.tagName).toBe('svg');

    groupHeader('content').click();
    groupHeader('ungrouped').click();

    expect(collapsedBodies()).toEqual(['content:Projects/Plan.md', 'ungrouped']);
    expect(toggleButton().getAttribute('aria-label')).toBe('Expand all groups');
    expect(toggleButton().querySelector<HTMLElement>('.claudian-session-header-icon')!.dataset.iconState)
      .toBe('expand');

    toggleButton().click();

    expect(collapsedBodies()).toEqual([]);
    expect(toggleButton().getAttribute('aria-label')).toBe('Collapse all groups');
    expect(h.notifyOtherViews).toHaveBeenCalledTimes(1);

    toggleButton().click();

    expect(collapsedBodies()).toEqual(['content:Projects/Plan.md', 'ungrouped']);
    expect(toggleButton().getAttribute('aria-label')).toBe('Expand all groups');
    expect(h.notifyOtherViews).toHaveBeenCalledTimes(2);
  });

  it('updates the group toggle in place while search composition holds the column render', async () => {
    const h = await createHarness({
      conversations: [
        conversation('linked', { linkedContentPath: 'Projects/Plan.md' }),
        conversation('unlinked'),
      ],
      settings: { sessionManagerOrganization: 'linked-content' },
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    fireEvent.compositionStart(searchInput(container));
    const toggleButton = headerActions(container).querySelectorAll<HTMLElement>('button')[1];

    for (const header of [...container.querySelectorAll<HTMLElement>('.claudian-session-group-header')]) {
      header.click();
    }

    expect(headerActions(container).querySelectorAll<HTMLElement>('button')[1]).toBe(toggleButton);
    expect(toggleButton.getAttribute('aria-label')).toBe('Expand all groups');
    expect(toggleButton.querySelector<HTMLElement>('.claudian-session-header-icon')!.dataset.iconState)
      .toBe('expand');
  });

  it('persists linked-content pins through the feature host', async () => {
    const h = await createHarness({
      conversations: [conversation('linked', { linkedContentPath: 'Projects/Plan.md' })],
      settings: { sessionManagerOrganization: 'linked-content' },
    });
    h.surface.renderSidebar();
    const groupHeader = h.sessionSurfaceEl.querySelector<HTMLElement>('.claudian-session-group-header')!;

    fireEvent.contextMenu(groupHeader, {preventDefault: vi.fn(), stopPropagation: vi.fn()});
    menuInstances().at(-1)!.items
      .find(item => item.title === 'Pin Linked content')!.clickHandler!();
    await Promise.resolve();

    expect(h.plugin.setLinkedContentPinned).toHaveBeenCalledWith('Projects/Plan.md', true);
  });

  it('renders session options and persists the selected organization', async () => {
    const h = await createHarness({
      conversations: [
        conversation('linked', { linkedContentPath: 'Projects/Plan.md' }),
        conversation('unlinked'),
      ],
      settings: {
        sessionManagerOrganization: 'list',
        sessionManagerSort: 'last-updated',
      },
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;

    const actions = headerActions(container);
    expect(actions?.children).toHaveLength(1);
    const optionsButton = actions?.querySelectorAll<HTMLElement>('button')[0];
    expect(optionsButton?.getAttribute('aria-label')).toBe('Session options');
    expect(container.querySelector<HTMLElement>('.claudian-session-group-header')!).toBeNull();
    optionsButton?.click();

    const menu = menuInstances().at(-1)!;
    expect(menu.items.map(item => item.title)).toEqual([
      'Organize sessions',
      'In one list',
      'By linked content',
      'Sort sessions by',
      'Last activity',
      'Created',
    ]);
    expect(menu.items.find(item => item.title === 'In one list')!.checked).toBe(true);
    expect(menu.items.find(item => item.title === 'Last activity')!.checked).toBe(true);

    menu.items.find(item => item.title === 'By linked content')!.clickHandler!();
    await vi.mocked(h.plugin.mutateSettings).mock.results.at(-1)!.value;
    await nextAnimationFrame();

    expect(h.settings.sessionManagerOrganization).toBe('linked-content');
    expect(h.plugin.mutateSettings).toHaveBeenCalledTimes(1);
    expect([...container.querySelectorAll<HTMLElement>('.claudian-session-group-header')]).toHaveLength(2);
    expect(h.notifyOtherViews).toHaveBeenCalledTimes(1);
  });

  it('falls back to last activity when the stored sort setting is unrecognized', async () => {
    const h = await createHarness({
      conversations: [conversation('first')],
      settings: { sessionManagerSort: 'title' as never },
    });
    h.surface.renderSidebar();

    headerActions(h.sessionSurfaceEl).querySelectorAll<HTMLElement>('button')[0].click();

    const menu = menuInstances().at(-1)!;
    expect(menu.items.some(item => item.title === 'Title')).toBe(false);
    expect(menu.items.find(item => item.title === 'Last activity')!.checked).toBe(true);
  });
});

describe('SessionManagerSurface session column rendering', () => {
  it('refreshes the persistent session column once per frame while wide', async () => {
    const h = await createHarness({ conversations: [conversation('first')] });
    h.surface.renderSidebar();
    expect(renderedIds(h.sessionSurfaceEl)).toEqual(['first']);
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');

    h.conversations.push(conversation('second', { lastActivityAt: testDate().getTime() }));
    h.surface.invalidate();
    h.surface.invalidate();
    h.surface.invalidate();

    expect(render).not.toHaveBeenCalled();
    expect(renderedIds(h.sessionSurfaceEl)).toEqual(['first']);
    await nextAnimationFrame();
    expect(render).toHaveBeenCalledTimes(1);
    expect(renderedIds(h.sessionSurfaceEl)).toEqual(['second', 'first']);

    // Disposal drops a refresh still waiting for its frame.
    h.conversations.push(conversation('third', { lastActivityAt: testDate({ minutes: 1 }).getTime() }));
    h.surface.invalidate();
    h.surface.dispose();
    await nextAnimationFrame();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('patches session status in place and rebuilds only when status changes the list shape', async () => {
    const h = await createHarness({
      conversations: [
        conversation('first', { lastActivityAt: testDate().getTime() }),
        conversation('second'),
        conversation('parent', {
          lastActivityAt: testDate({ hours: -2 }).getTime(),
          chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: 'parent' },
        }),
        conversation('fork', {
          lastActivityAt: testDate({ hours: -3 }).getTime(),
          origin: { kind: 'fork', conversationId: 'parent' },
          chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: 'fork' },
        }),
        conversation('worker', {
          lastActivityAt: testDate({ hours: -4 }).getTime(),
          origin: { kind: 'session-tool', conversationId: 'parent' },
          chatMembership: { phase: 'ready', role: 'worker', orchestratorId: 'parent' },
        }),
      ],
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    const ui = within(container);
    const list = container.querySelector<HTMLElement>('.claudian-history-list')!;
    const firstRow = findItem(container, 'first');
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');
    expect(ui.getByRole('button', { name: /^second/ })).toBeTruthy();

    const statuses = new Map<string, HistoryConversationStatus>([
      ['second', { openState: 'current', isRunning: true }],
    ]);
    h.navigation.getConversationStatus.mockImplementation(
      (id: string) => statuses.get(id) ?? { openState: 'closed', isRunning: false },
    );
    h.surface.refreshStatus();
    await nextAnimationFrame();

    expect(render).not.toHaveBeenCalled();
    expect(container.querySelector('.claudian-history-list')).toBe(list);
    expect(findItem(container, 'first')).toBe(firstRow);
    const secondRow = findItem(container, 'second');
    expect(secondRow.classList.contains('active')).toBe(true);
    expect(secondRow.classList.contains('running')).toBe(true);
    // The current session is not offered for opening; the others still are.
    expect(ui.queryByRole('button', { name: /^second/ })).toBeNull();
    expect(ui.getByRole('button', { name: /^first/ })).toBeTruthy();
    expect(await axe(container)).toHaveNoViolations();

    // An independent fork already has a row. Selecting it only changes its status.
    expect(renderedIds(container)).toContain('fork');
    statuses.set('fork', { openState: 'current', isRunning: false });
    statuses.delete('second');
    h.surface.refreshStatus();
    await nextAnimationFrame();
    expect(render).not.toHaveBeenCalled();
    expect(container.querySelector('.claudian-history-list')).toBe(list);
    expect(findItem(container, 'fork').classList.contains('active')).toBe(true);

    // Selecting a hidden worker opens its group, which does change the list shape.
    expect(renderedIds(container)).not.toContain('worker');
    statuses.set('worker', { openState: 'current', isRunning: false });
    statuses.delete('fork');
    h.surface.refreshStatus();
    await nextAnimationFrame();
    expect(render).toHaveBeenCalledTimes(1);
    expect(findItem(container, 'worker').classList.contains('active')).toBe(true);
  });

  it('keeps focus on the single delegate group during a status refresh', async () => {
    const h = await createHarness({
      conversations: [
        conversation('parent'),
        conversation('child', { origin: { kind: 'session-tool', conversationId: 'parent' } }),
        conversation('nested', { origin: { kind: 'session-tool', conversationId: 'child' } }),
        conversation('other'),
      ],
    });
    h.surface.renderSidebar();
    const ui = within(h.sessionSurfaceEl);
    const toggle = ui.getByRole('button', { name: '2 Agent Sessions' });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    toggle.focus();
    fireEvent.click(toggle);
    expect(renderedIds(h.sessionSurfaceEl)).toEqual(expect.arrayContaining(['child', 'nested']));

    h.navigation.getConversationStatus.mockImplementation(id => ({ openState: 'closed', isRunning: id === 'other' }));
    h.surface.refreshStatus();
    await nextAnimationFrame();
    expect(findItem(h.sessionSurfaceEl, 'other').classList.contains('running')).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it('patches group headers in place when a group\'s first member starts and its last member stops', async () => {
    const h = await createHarness({
      conversations: [
        conversation('alpha', { projectId: 'launch' }),
        conversation('busy', { projectId: 'launch' }),
        conversation('shelved', { projectId: 'shelf' }),
        conversation('plan-a', { linkedContentPath: 'Projects/Plan.md' }),
        conversation('plan-b', { linkedContentPath: 'Projects/Plan.md' }),
        conversation('draft', { linkedContentPath: 'Projects/Draft.md' }),
      ],
      projects: [projectRecord({ id: 'launch', name: 'Launch' }), projectRecord({ id: 'shelf', name: 'Shelf' })],
      settings: { sessionManagerOrganization: 'linked-content', expandedProjectIds: ['launch'] },
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    const ui = within(container);
    const headers = {
      launch: () => ui.getByRole('button', { name: 'Launch' }).parentElement!,
      shelf: () => ui.getByRole('button', { name: 'Shelf' }).parentElement!,
      plan: () => ui.getByRole('button', { name: /^Plan/ }).parentElement!,
      draft: () => ui.getByRole('button', { name: /^Draft/ }).parentElement!,
    };
    // Linked content starts expanded and projects collapsed unless saved open; Draft is closed by the user.
    fireEvent.click(headers.draft());
    expect(within(headers.draft()).getByRole('button', { name: /^Draft/ }).getAttribute('aria-expanded')).toBe('false');
    expect(ui.getByRole('button', { name: 'Shelf' }).getAttribute('aria-expanded')).toBe('false');
    /** What a header shows: its indicator while visible (only collapsed), and its attention. */
    const shown = (header: HTMLElement) => {
      const indicator = within(header).queryByRole('img');
      const isVisible = !!indicator && ['running', 'status'].some(kind => (
        indicator.hasClass(`claudian-session-group-${kind}-indicator--visible`)
      ));
      return {
        indicator: isVisible ? indicator.getAttribute('aria-label') : null,
        attention: header.hasClass('claudian-session-group-header--attention'),
      };
    };
    const shownByGroup = () => Object.fromEntries(Object.entries(headers).map(([key, header]) => [key, shown(header())]));
    const statuses = new Map<string, HistoryConversationStatus>();
    h.navigation.getConversationStatus.mockImplementation(
      (id: string) => statuses.get(id) ?? { openState: 'closed', isRunning: false },
    );
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');

    const alpha = ui.getByRole('button', { name: /^alpha/ });
    alpha.focus();
    for (const id of ['busy', 'shelved', 'plan-b', 'draft']) statuses.set(id, { openState: 'open', isRunning: true });
    h.surface.refreshStatus();
    await nextAnimationFrame();

    expect(render).not.toHaveBeenCalled();
    expect(alpha.isConnected).toBe(true);
    expect(alpha.ownerDocument.activeElement).toBe(alpha);
    expect(shownByGroup()).toEqual({
      launch: { indicator: null, attention: false },
      shelf: { indicator: 'Running', attention: false },
      plan: { indicator: null, attention: false },
      draft: { indicator: 'Running', attention: false },
    });
    // A Linked content header is a button that nests its New chat control.
    expect(await axe(container, { rules: { 'nested-interactive': { enabled: false } } })).toHaveNoViolations();

    const planA = ui.getByRole('button', { name: /^plan-a/ });
    planA.focus();
    const completed = { kind: 'review', outcome: 'completed', since: testDate().getTime() } as const;
    statuses.set('busy', { openState: 'open', isRunning: false });
    statuses.set('shelved', { openState: 'open', isRunning: false });
    statuses.set('plan-b', { openState: 'open', isRunning: false, attention: completed });
    statuses.set('draft', { openState: 'open', isRunning: false, attention: completed });
    h.surface.refreshStatus();
    await nextAnimationFrame();

    expect(render).not.toHaveBeenCalled();
    expect(planA.isConnected).toBe(true);
    expect(planA.ownerDocument.activeElement).toBe(planA);
    expect(shownByGroup()).toEqual({
      launch: { indicator: null, attention: false },
      shelf: { indicator: null, attention: false },
      plan: { indicator: null, attention: false },
      draft: { indicator: 'Unread', attention: true },
    });

    // Patched twice, each header presents exactly what a rebuild does, including its hidden indicator.
    const headerMarkup = () => [...container.querySelectorAll<HTMLElement>('.claudian-session-group-header')]
      .map(header => header.outerHTML);
    const patched = headerMarkup();
    h.surface.invalidate();
    await nextAnimationFrame();
    expect(render).toHaveBeenCalledTimes(1);
    expect(headerMarkup()).toEqual(patched);
  });

  it('collapses a patched Linked content group in place with the status it now holds', async () => {
    const h = await createHarness({
      conversations: [
        conversation('plan-a', { linkedContentPath: 'Projects/Plan.md' }),
        conversation('plan-b', { linkedContentPath: 'Projects/Plan.md' }),
      ],
      settings: { sessionManagerOrganization: 'linked-content' },
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    const ui = within(container);
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    h.navigation.getConversationStatus.mockImplementation((id: string) => ({
      openState: id === 'plan-b' ? 'open' : 'closed',
      isRunning: id === 'plan-b',
    }));
    h.surface.refreshStatus();
    await nextAnimationFrame();

    // Composition holds the column render, so the header presents the collapse itself.
    fireEvent.compositionStart(searchInput(container));
    const header = ui.getByRole('button', { name: /^Plan/ });
    fireEvent.click(header);

    expect(header.isConnected).toBe(true);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    const indicator = within(header.parentElement!).getByRole('img', { name: 'Running' });
    expect(indicator.hasClass('claudian-session-group-running-indicator--visible')).toBe(true);
  });

  it('rebuilds on a status change once a session has aged into an older recency group', async () => {
    const clock = testClock();
    vi.spyOn(Date, 'now').mockImplementation(() => clock().getTime());
    const h = await createHarness({
      conversations: [
        conversation('fresh', { lastActivityAt: testDate().getTime() }),
        conversation('aging', { lastActivityAt: testDate({ days: -7, minutes: 1 }).getTime() }),
      ],
    });
    h.surface.renderSidebar();
    const groupOf = (id: string) => {
      let element: Element | null = findItem(h.sessionSurfaceEl, id);
      while (element && !element.classList.contains('claudian-session-recency-divider')) element = element.previousElementSibling;
      return element?.textContent;
    };
    expect(groupOf('aging')).toContain('Past week');

    clock.advance({ minutes: 2 });
    h.navigation.getConversationStatus.mockImplementation((id: string) => (
      id === 'fresh' ? { openState: 'current', isRunning: true } : { openState: 'closed', isRunning: false }
    ));
    h.surface.refreshStatus();
    await nextAnimationFrame();
    expect(groupOf('aging')).toContain('Past 2 weeks');
  });

  it('groups unlinked sessions of any age without date dividers when organized by task', async () => {
    const h = await createHarness({
      conversations: [
        ...[2, 10, 20, 60].map(days => (
          conversation(`${days}-days`, { lastActivityAt: testDate({ days: -days }).getTime() })
        )),
        conversation('planning', {
          lastActivityAt: testDate({ days: -15 }).getTime(),
          chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: 'planning', taskFolderPath: 'Trip' },
        }),
      ],
      settings: { enableExperimentalChat: true },
    });
    h.surface.renderSidebar();

    const unlinked = within(h.sessionSurfaceEl).getByRole('button', { name: 'Unlinked' }).parentElement!;
    const outline = Array.from(unlinked.parentElement!.children, element => (
      element.querySelector('.claudian-history-item') ? renderedIds(element as HTMLElement) : element.textContent
    ));
    expect(outline).toEqual([
      expect.stringContaining('Unlinked'), ['2-days', '10-days', '20-days', '60-days'],
      expect.stringContaining('Trip'), ['planning'],
    ]);
  });

  it('defers persistent session column refresh while search IME composition is active', async () => {
    const h = await createHarness({ conversations: [conversation('first')] });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    const input = searchInput(container);
    fireEvent.compositionStart(input);
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');

    h.conversations.push(conversation('second', { lastActivityAt: testDate().getTime() }));
    h.surface.invalidate();
    h.surface.renderSidebar();

    expect(render).not.toHaveBeenCalled();
    expect(searchInput(container)).toBe(input);
    expect(renderedIds(container)).toEqual(['first']);

    fireEvent.compositionEnd(input);

    expect(render).toHaveBeenCalledTimes(1);
    expect(renderedIds(container)).toEqual(['second', 'first']);
  });

  it('renders the existing history content into the persistent session column', async () => {
    const h = await createHarness({
      conversations: [
        conversation('roadmap', { title: 'Roadmap plan' }),
        conversation('groceries', { title: 'Groceries' }),
        conversation('old-roadmap', { title: 'Old roadmap', isArchived: true }),
      ],
    });
    const container = h.sessionSurfaceEl;
    const renderList = SessionBrowser.prototype.renderHistoryDropdown;
    const listsSeenByRender: unknown[] = [];
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown')
      .mockImplementation(function (this: SessionBrowser, target, options) {
        listsSeenByRender.push(target.querySelector<HTMLElement>('.claudian-history-list')!);
        renderList.call(this, target, options);
      });
    h.surface.renderSidebar();
    useSearchTimers();
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    typeSearch(container, 'roadmap');
    vi.useRealTimers();
    const previousList = container.querySelector<HTMLElement>('.claudian-history-list')!;
    const listHost = previousList.parentElement!;
    render.mockClear();
    listsSeenByRender.length = 0;

    h.surface.invalidate();
    await nextAnimationFrame();

    expect(render).toHaveBeenCalledTimes(1);
    expect(listsSeenByRender[0]).toBe(previousList);
    expect(render).toHaveBeenCalledWith(
      listHost,
      expect.objectContaining({
        getConversationStatus: expect.any(Function),
        isGroupCollapsed: expect.any(Function),
        onGroupCollapseChange: expect.any(Function),

        onSetLinkedContentPinned: expect.any(Function),
        onStartDraft: expect.any(Function),
        getProviderIcon: expect.any(Function),
        getModelLabel: expect.any(Function),
        onRerender: expect.any(Function),
        onRequestInlineRename: expect.any(Function),
        onSelectConversation: expect.any(Function),
        preserveListState: true,
        searchQuery: 'roadmap',
        showAttentionState: true,
        showInlinePinAction: true,
        showOpenStateActions: false,
        showOpenStateLabels: false,
        showMetadataPopover: true,
        showPinnedSection: true,
        pinnedLinkedContentPaths: expect.any(Set),
        sessionScope: 'active',
        sessionActionMode: 'active',
        allowConversationSelection: true,

        signal: expect.any(AbortSignal),
      }),
    );
    expect(render.mock.calls[0][1]).not.toHaveProperty('onOpenConversationInNewTab');
    expect(renderedIds(container)).toEqual(['roadmap']);
    // A clean column ignores render requests until something invalidates it.
    h.surface.renderSidebar();
    expect(render).toHaveBeenCalledTimes(1);

    const sessionOptions = render.mock.calls[0][1];
    const historicalProviderConversation = conversation('historical-provider-conversation', {
      providerId: 'removed-provider',
      selectedModel: 'removed-provider/opaque-model',
    });
    expect(sessionOptions.getProviderIcon!(historicalProviderConversation)).toBeUndefined();
    expect(sessionOptions.getModelLabel!(historicalProviderConversation))
      .toBe('removed-provider/opaque-model');
    sessionOptions.onGroupCollapseChange!('content:Projects/Plan.md', true);
    expect(sessionOptions.isGroupCollapsed!('content:Projects/Plan.md')).toBe(true);

    sessionOptions.onRerender!();
    expect(render).toHaveBeenCalledTimes(2);

    // Restored after the test, so later tests keep real frames.
    const ownerRequestAnimationFrame = vi.spyOn(container.ownerDocument.defaultView!, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const staleItem = findItem(container, 'roadmap');
    const beginRename = vi.fn();

    sessionOptions.onRequestInlineRename!({ beginRename, conversationId: 'roadmap' });

    expect(searchInput(container)).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.claudian-session-search-control')!).not.toBeNull();
    expect(ownerRequestAnimationFrame).toHaveBeenCalledTimes(1);
    const replacementItem = findItem(container, 'roadmap');
    expect(replacementItem).not.toBe(staleItem);
    expect(beginRename).toHaveBeenCalledWith(replacementItem);

    h.sidebarEl.querySelector<HTMLElement>('.claudian-session-archive-control')!.click();

    expect(render).toHaveBeenLastCalledWith(
      listHost,
      expect.objectContaining({
        organization: 'list',
        sort: 'last-updated',
        sessionScope: 'archived',
        sessionActionMode: 'archived',
        allowConversationSelection: false,
        isGroupCollapsed: expect.any(Function),
      }),
    );
    expect(renderedIds(container)).toEqual(['old-roadmap']);
  });

  it('formats persisted model metadata for the session hover card', async () => {
    registerChatTestProvider('codex', { models: [
      { value: 'gpt-5.1-codex', label: 'GPT-5.1 Codex' },
    ] });
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');
    const h = await createHarness({ conversations: [conversation('first')] });

    h.surface.renderSidebar();

    const { getModelLabel } = render.mock.calls[0][1];
    expect(getModelLabel!(conversation('first', { providerId: 'codex', selectedModel: 'gpt-5.1-codex' })))
      .toBe('GPT-5.1 Codex');
  });

  it('ignores malformed persisted model metadata in the session hover card', async () => {
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');
    const h = await createHarness({ conversations: [conversation('first')] });
    h.surface.renderSidebar();
    const getChatUIConfig = vi.spyOn(ProviderRegistry, 'getChatUIConfig');

    const { getModelLabel } = render.mock.calls[0][1];

    // Deliberately malformed persisted metadata exercises the legacy-data guard.
    const malformed = { ...conversation('first'), selectedModel: 42 } as unknown as ConversationMeta;
    expect(getModelLabel!(malformed)).toBe('');
    expect(getChatUIConfig).not.toHaveBeenCalled();
  });
});

describe('SessionManagerSurface New availability', () => {
  const newControl = (h: Awaited<ReturnType<typeof createHarness>>) => (
    h.sessionSurfaceEl.querySelector<HTMLElement>('.claudian-session-new-control')!
  );
  const availability = (control: HTMLElement) => ({
    hidden: control.hasClass('claudian-hidden'),
    ariaDisabled: control.getAttribute('aria-disabled'),
    ariaHidden: control.getAttribute('aria-hidden'),
  });
  const AVAILABLE = { hidden: false, ariaDisabled: null, ariaHidden: null };
  const UNAVAILABLE = { hidden: true, ariaDisabled: 'true', ariaHidden: 'true' };

  it('hides New at capacity and shows it once another tab can be created', async () => {
    const h = await createHarness({ canCreateTab: false });
    h.surface.renderSidebar();
    expect(availability(newControl(h))).toEqual(UNAVAILABLE);

    h.state.canCreateTab = true;
    h.surface.refreshNewAvailability();

    expect(availability(newControl(h))).toEqual(AVAILABLE);
  });

  it('leaves New untouched while the view has no tabs', async () => {
    const h = await createHarness({ canCreateTab: false });
    h.surface.renderSidebar();
    h.state.canCreateTab = null;

    h.surface.refreshNewAvailability();

    expect(availability(newControl(h))).toEqual(UNAVAILABLE);
  });
});

describe('SessionManagerSurface history dropdown', () => {
  it('keeps tab-aware navigation on the single-mode history surface', async () => {
    const popout = createPopoutDocument();
    const h = await createHarness({ doc: popout, conversations: [conversation('conversation-1')], wide: false });
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');
    const ownerRequestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    h.historyMenu.ownerDocument.defaultView!.requestAnimationFrame = ownerRequestAnimationFrame;
    const globalRequestAnimationFrame = vi.spyOn(window, 'requestAnimationFrame');

    h.historyButton.click();

    const options = render.mock.calls[0]?.[1];
    expect(options.showOpenStateLabels).toBe(true);
    expect(options.showOpenStateActions).toBe(true);
    expect(options.showInlinePinAction).toBe(false);
    expect(options.onRequestInlineRename).toEqual(expect.any(Function));
    expect(options.onOpenConversationInNewTab).toEqual(expect.any(Function));
    expect(options).not.toHaveProperty('organization');
    expect(options).not.toHaveProperty('showMetadataPopover');
    const item = findItem(h.historyMenu, 'conversation-1');
    expect(item.querySelector<HTMLElement>('.claudian-open-new-tab-btn')!).not.toBeNull();
    expect(item.querySelector<HTMLElement>('.claudian-pin-btn')!).toBeNull();

    // An outside press hides the menu without abandoning the rendered list.
    fireEvent.pointerDown(h.historyMenu.ownerDocument.body);
    expect(h.historyMenu.hasClass('visible')).toBe(false);
    const beginRename = vi.fn();
    globalRequestAnimationFrame.mockClear();
    options.onRequestInlineRename!({ beginRename, conversationId: 'conversation-1' });

    expect(h.historyMenu.hasClass('visible')).toBe(true);
    expect(beginRename).toHaveBeenCalledWith(item);
    expect(ownerRequestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(globalRequestAnimationFrame).not.toHaveBeenCalled();
  });

  it('refreshes the history menu lent to a pop-out on that window’s frames', async () => {
    const h = await createHarness({ conversations: [conversation('conversation-1')], wide: true });
    const popout = createPopoutDocument();
    // The main window can stop painting while the user works in the pop-out, with a refresh still pending there.
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    popout.defaultView!.requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    };
    h.conversations.unshift(conversation('conversation-2', { lastActivityAt: testDate().getTime() }));
    h.surface.invalidate();

    const release = h.surface.lendHistoryControl(popout.body.createDiv());
    onTestFinished(release);
    h.historyButton.click();
    expect(renderedIds(h.historyMenu)).toEqual(['conversation-2', 'conversation-1']);

    h.conversations.unshift(conversation('conversation-3', { lastActivityAt: testDate({ minutes: 1 }).getTime() }));
    h.surface.invalidate();

    expect(renderedIds(h.historyMenu)).toEqual(['conversation-3', 'conversation-2', 'conversation-1']);
  });

  it('opens history entries through navigation and closes the dropdown', async () => {
    const h = await createHarness({ conversations: [conversation('conversation-1')], wide: false });
    h.historyButton.click();
    expect(h.historyMenu.hasClass('visible')).toBe(true);
    const content = findItem(h.historyMenu, 'conversation-1')
      .querySelector<HTMLElement>('.claudian-history-item-content')!;

    fireEvent.click(content, {stopPropagation: vi.fn()});
    await new Promise(resolve => setImmediate(resolve));

    expect(h.navigation.openConversation).toHaveBeenCalledWith('conversation-1', undefined);
    expect(h.historyMenu.hasClass('visible')).toBe(false);
  });

  it.each([
    { composer: 'short', anchorTop: 600, cap: '420px' },
    { composer: 'tall', anchorTop: 250, cap: '232px' },
  ])('fits the history drop-up inside the view above a $composer composer', async ({ anchorTop, cap }) => {
    const h = await createHarness({ wide: false });
    // Layout jsdom cannot compute: a 700px view whose input footer anchors the drop-up at `anchorTop`. Obsidian
    // pads the view's top by 12px, so the chat panel, which clips the drop-up, starts below it.
    const viewEl = document.body.createDiv({ cls: 'claudian-container' });
    const chatPanelEl = viewEl.createDiv({ cls: 'claudian-chat-panel' });
    const footerEl = chatPanelEl.createDiv({ cls: 'claudian-input-footer' });
    const historyContainer = h.historyButton.parentElement!;
    footerEl.appendChild(historyContainer.parentElement!);
    Object.defineProperty(viewEl, 'clientHeight', { configurable: true, value: 700 });
    viewEl.getBoundingClientRect = () => new DOMRect(0, 0, 400, 700);
    chatPanelEl.getBoundingClientRect = () => new DOMRect(0, 12, 400, 688);
    footerEl.getBoundingClientRect = () => new DOMRect(0, anchorTop, 400, 700 - anchorTop);
    Object.defineProperty(historyContainer, 'offsetParent', { configurable: true, value: footerEl });
    // The stylesheet's gap above the anchor and 1px border.
    h.historyMenu.style.marginBottom = '4px';
    h.historyMenu.style.border = '1px solid';

    h.historyButton.click();

    expect(h.historyMenu.style.getPropertyValue('--claudian-history-menu-max-height')).toBe(cap);
  });

  it('switches the single-mode history menu between Sessions and Archived', async () => {
    const h = await createHarness({
      conversations: [conversation('active'), conversation('archived', { isArchived: true })],
      wide: false,
    });
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');

    h.historyButton.click();

    const listHost = h.historyMenu.querySelector<HTMLElement>('.claudian-history-menu-list')!;
    expect(render).toHaveBeenLastCalledWith(
      listHost,
      expect.objectContaining({
        preserveListState: true,
        sessionScope: 'active',
        sessionActionMode: 'active',
        allowConversationSelection: true,
        onOpenConversationInNewTab: expect.any(Function),
      }),
    );
    expect(renderedIds(h.historyMenu)).toEqual(['active']);
    archiveToggle(h.historyMenu, 'showArchive').click();

    expect(render).toHaveBeenLastCalledWith(
      listHost,
      expect.objectContaining({
        preserveListState: true,
        sessionScope: 'archived',
        sessionActionMode: 'archived',
        allowConversationSelection: false,
      }),
    );
    expect(render.mock.calls.at(-1)?.[1]).not.toHaveProperty('onOpenConversationInNewTab');
    expect(archiveToggle(h.historyMenu, 'showSessions')).toBeTruthy();
    expect(renderedIds(h.historyMenu)).toEqual(['archived']);
    expect(findItem(h.historyMenu, 'archived').hasClass('claudian-history-item--noninteractive'))
      .toBe(true);
  });

  it('defers hidden history rendering and coalesces invalidations until the dropdown opens', async () => {
    const h = await createHarness({ wide: false });
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');
    const signalOf = (call: number) => (render.mock.calls[call][1] as { signal: AbortSignal }).signal;

    h.surface.invalidate();
    h.surface.invalidate();
    await nextAnimationFrame();

    expect(render).not.toHaveBeenCalled();

    h.historyButton.click();

    expect(h.historyMenu.hasClass('visible')).toBe(true);
    expect(render).toHaveBeenCalledTimes(1);
    expect(signalOf(0).aborted).toBe(false);

    h.surface.invalidate();
    h.surface.invalidate();
    await nextAnimationFrame();

    expect(render).toHaveBeenCalledTimes(2);

    h.historyButton.click();
    expect(h.historyMenu.hasClass('visible')).toBe(false);
    expect(signalOf(0).aborted).toBe(true);
    expect(signalOf(1).aborted).toBe(true);
    h.surface.invalidate();
    await nextAnimationFrame();

    expect(render).toHaveBeenCalledTimes(2);

    h.historyButton.click();

    expect(render).toHaveBeenCalledTimes(3);
    expect(signalOf(2).aborted).toBe(false);

    // Dismissing keeps the current render, so reopening does not rebuild the list.
    fireEvent.pointerDown(h.historyMenu.ownerDocument.body);
    h.historyButton.click();
    expect(h.historyMenu.hasClass('visible')).toBe(true);
    expect(render).toHaveBeenCalledTimes(3);
    expect(signalOf(2).aborted).toBe(false);
  });

});

describe('SessionManagerSurface wide layout transitions', () => {
  const signalOf = (render: MockInstance, call: number) => (
    (render.mock.calls[call][1] as { signal: AbortSignal }).signal
  );

  it('hides the history dropdown and abandons its render when entering wide', async () => {
    const h = await createHarness({ conversations: [conversation('first')], wide: false });
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');
    h.historyButton.click();
    expect(h.historyMenu.hasClass('visible')).toBe(true);
    expect(signalOf(render, 0).aborted).toBe(false);

    h.state.wide = true;
    h.surface.closeHistoryMenu();

    expect(h.historyMenu.hasClass('visible')).toBe(false);
    expect(signalOf(render, 0).aborted).toBe(true);
    // The cancelled render left the list stale, so the next open renders it again.
    h.state.wide = false;
    h.historyButton.click();
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('carries the archive view between the sidebar and the history dropdown', async () => {
    const h = await createHarness({
      conversations: [conversation('active'), conversation('archived', { isArchived: true })],
    });
    h.surface.renderSidebar();
    h.sidebarEl.querySelector<HTMLElement>('.claudian-session-archive-control')!.click();
    expect(renderedIds(h.sessionSurfaceEl)).toEqual(['archived']);

    h.state.wide = false;
    h.surface.leaveWide();
    h.historyButton.click();

    expect(renderedIds(h.historyMenu)).toEqual(['archived']);
    expect(archiveToggle(h.historyMenu, 'showSessions')).toBeTruthy();

    archiveToggle(h.historyMenu, 'showSessions').click();
    expect(renderedIds(h.historyMenu)).toEqual(['active']);

    h.state.wide = true;
    h.surface.closeHistoryMenu();
    h.surface.renderSidebar();

    expect(renderedIds(h.sessionSurfaceEl)).toEqual(['active']);
    expect(h.sidebarEl.querySelector<HTMLElement>('.claudian-session-archive-control')!.getAttribute('aria-pressed'))
      .toBe('false');
  });

  it('keeps Load more working when the same sidebar returns after a compact layout', async () => {
    const conversations = Array.from({ length: 101 }, (_, i) => conversation(String(i)));
    const h = await createHarness({ conversations });
    h.surface.renderSidebar();
    expect(renderedIds(h.sessionSurfaceEl)).toHaveLength(100);

    h.state.wide = false;
    h.surface.leaveWide();
    h.state.wide = true;
    h.surface.closeHistoryMenu();
    h.surface.renderSidebar();
    h.sessionSurfaceEl.querySelector<HTMLButtonElement>('.claudian-history-load-more')!.click();
    expect(renderedIds(h.sessionSurfaceEl)).toHaveLength(conversations.length);
  });

  it('closes search and abandons the sidebar render when leaving wide', async () => {
    const h = await createHarness({
      conversations: [
        conversation('roadmap', { title: 'Roadmap' }),
        conversation('groceries', { title: 'Groceries' }),
      ],
    });
    h.surface.renderSidebar();
    const container = h.sessionSurfaceEl;
    useSearchTimers();
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    typeSearch(container, 'roadmap');
    vi.useRealTimers();
    expect(renderedIds(container)).toEqual(['roadmap']);
    const render = vi.spyOn(SessionBrowser.prototype, 'renderHistoryDropdown');

    h.surface.leaveWide();

    expect(searchInput(container)).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.claudian-session-search-control')!).not.toBeNull();
    // Search ended with its query: the unfiltered list renders, and that render is then abandoned.
    expect(renderedIds(container).sort()).toEqual(['groceries', 'roadmap']);
    expect(render).toHaveBeenCalledTimes(1);
    expect(signalOf(render, 0).aborted).toBe(true);
    // A new search starts empty rather than resuming the closed query.
    container.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(searchInput(container)).not.toBeNull();
    expect(searchInput(container).value).toBe('');
    expect(renderedIds(container).sort()).toEqual(['groceries', 'roadmap']);
  });
});

describe('SessionManagerSurface Escape handling', () => {
  async function createSearchingHarness() {
    const h = await createHarness({ conversations: [conversation('first')] });
    h.surface.renderSidebar();
    h.sessionSurfaceEl.querySelector<HTMLInputElement>('.claudian-session-search-control')!.click();
    expect(searchInput(h.sessionSurfaceEl)).not.toBeNull();
    return h;
  }

  it('exits inline rename before handling other scoped Escape actions', async () => {
    const h = await createSearchingHarness();
    const cancelInlineRename = vi.spyOn(SessionBrowser.prototype, 'cancelInlineRename')
      .mockReturnValue(true);

    expect(h.surface.handleEscape()).toBe(true);

    expect(cancelInlineRename).toHaveBeenCalledTimes(1);
    expect(searchInput(h.sessionSurfaceEl)).not.toBeNull();
  });

  it('closes session search from the scoped Escape handler', async () => {
    const h = await createSearchingHarness();

    expect(h.surface.handleEscape()).toBe(true);

    expect(searchInput(h.sessionSurfaceEl)).toBeNull();
    expect(h.sessionSurfaceEl.querySelector<HTMLInputElement>('.claudian-session-search-control')!).not.toBeNull();
    // With nothing left to dismiss, Escape falls through to the view.
    expect(h.surface.handleEscape()).toBe(false);
  });

  it('reports search IME composition so scoped Escape belongs to it', async () => {
    const h = await createSearchingHarness();
    const input = searchInput(h.sessionSurfaceEl);
    expect(h.surface.isComposing).toBe(false);

    fireEvent.compositionStart(input);
    expect(h.surface.isComposing).toBe(true);

    fireEvent.compositionEnd(input);
    expect(h.surface.isComposing).toBe(false);

    // IMEs can start the next composition before the committed one settles.
    fireEvent.compositionStart(searchInput(h.sessionSurfaceEl));
    // Queued after the commit's deferred settle, so it runs once that settle has.
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(h.surface.isComposing).toBe(true);
  });
});
