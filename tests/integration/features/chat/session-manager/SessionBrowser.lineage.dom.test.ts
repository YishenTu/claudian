/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { Menu } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import { SessionGroupCollapse } from '@/features/chat/session-manager/SessionGroupCollapse';
import type { HistoryConversationStatus } from '@/features/chat/session-manager/SessionStatusPresentation';
import { setLocale } from '@/i18n/i18n';

type MockMenuItem = { title: string; icon: string; clickHandler: ((event?: unknown) => void) | null };
type MockMenu = { items: MockMenuItem[] };
const menus = (): MockMenu[] => (Menu as unknown as { instances: MockMenu[] }).instances;
const titles = (menu: MockMenu): string[] => menu.items.map(item => item.title);

function session(id: string, hoursAgo: number, extra: Partial<ConversationMeta> = {}): ConversationMeta {
  return {
    id, providerId: 'claude', title: `${id} session`,
    createdAt: testDate({ days: -5 }).getTime(), lastActivityAt: testDate({ hours: -hoursAgo }).getTime(), ...extra,
  };
}

const NOTE = 'Notes/Plan.md';
const lineage = (): ConversationMeta[] => [
  session('parent', 3, { linkedContentPath: NOTE }),
  session('agent', 1, { origin: { kind: 'session-tool', conversationId: 'parent' } }),
  session('fork', 2, { linkedContentPath: NOTE, origin: { kind: 'fork', conversationId: 'parent' } }),
  session('orphan', 4, { origin: { kind: 'fork', conversationId: 'deleted' } }),
];

const orchestrator = { phase: 'ready', role: 'orchestrator', orchestratorId: 'parent' } as const;
const worker = { phase: 'ready', role: 'worker', orchestratorId: 'parent' } as const;
const task = (): ConversationMeta[] => [
  session('parent', 3, { chatMembership: orchestrator }),
  session('agent', 1, { chatMembership: worker, origin: { kind: 'session-tool', conversationId: 'parent' } }),
  session('fork', 2, { chatMembership: worker, origin: { kind: 'fork', conversationId: 'agent' } }),
  session('orphan', 4, { origin: { kind: 'fork', conversationId: 'deleted' } }),
];

async function setup(
  conversations = task(),
  renderOptions: Record<string, unknown> = {},
  currentId: string | null = null,
) {
  const { plugin, records } = await createSessionBrowserHost({
    conversations, host: { settings: { enableAutoTitleGeneration: false } },
  });
  const browser = new SessionBrowser({
    plugin, getCurrentConversationId: () => null, getTitleGenerationService: () => null, onListChanged: () => undefined,
  });
  onTestFinished(() => browser.dispose());
  const container = document.body.createDiv();
  const collapse = new SessionGroupCollapse();
  const onSelectConversation = vi.fn().mockResolvedValue(undefined);
  const render = (): void => browser.renderHistoryDropdown(container, {
    onSelectConversation,
    onRerender: render,
    showLineageFolds: true,
    showMetadataPopover: true,
    showOpenStateLabels: false,
    showPinnedSection: true,
    sessionScope: 'active',
    sessionActionMode: 'active',
    organization: 'linked-content',
    language: 'en',
    contentExists: () => true,
    contentIsNote: () => true,
    isGroupCollapsed: (key, defaultCollapsed) => collapse.isCollapsed(key, defaultCollapsed),
    onGroupCollapseChange: (key, collapsed) => collapse.setCollapsed(key, collapsed),
    getConversationStatus: (id: string): HistoryConversationStatus => ({
      openState: id === currentId ? 'current' : 'closed', isRunning: id === 'agent',
    }),
    ...renderOptions,
  });
  render();
  return { browser, container, onSelectConversation, records, render, view: within(container) };
}

const row = (view: ReturnType<typeof within>, title: string) => view.getByRole('button', { name: title });

afterEach(() => {
  document.body.replaceChildren();
  menus().length = 0;
});

it('folds workers while keeping a saved worker fork visible outside the group', async () => {
  const { container, view } = await setup();
  const toggle = view.getByRole('button', { name: /^1 Agent Session$/ });

  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  const running = within(toggle).getByLabelText('Running');
  expect(running.hasClass('claudian-session-group-running-indicator--visible')).toBe(true);
  expect(view.queryByText('agent session')).toBeNull();
  expect(row(view, 'fork session')).toBeTruthy();
  // A child whose parent is gone keeps its own row in Unlinked.
  expect(row(view, 'orphan session').closest('.claudian-session-group-body')?.previousElementSibling?.textContent)
    .toContain('Unlinked');
  expect(row(view, 'parent session').compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  fireEvent.click(toggle);
  const expanded = view.getByRole('button', { name: /^1 Agent Session$/ });
  expect(expanded.getAttribute('aria-expanded')).toBe('true');
  // The rows show their own status once open.
  expect(running.hasClass('claudian-session-group-running-indicator--visible')).toBe(false);
  const child = row(view, 'agent session');
  expect(expanded.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(child.closest('.claudian-session-group-body')).toBe(row(view, 'parent session').closest('.claudian-session-group-body'));
  expect(row(view, 'fork session')).toBeTruthy();
  expect(await axe(container)).toHaveNoViolations();

  fireEvent.click(expanded);
  expect(view.queryByText('agent session')).toBeNull();
});

it.each(['Quick Chat', 'Experimental Chat'])('opens all %s delegates together while preserving the immediate parent for navigation', async kind => {
  const isTask = kind === 'Experimental Chat';
  const sessions = [
    session('parent', 3, { chatMembership: isTask ? orchestrator : undefined }),
    session('review', 2, { chatMembership: isTask ? worker : undefined, origin: { kind: 'session-tool', conversationId: 'parent' } }),
    session('agent', 1, { chatMembership: isTask ? worker : undefined, origin: { kind: 'session-tool', conversationId: 'review' } }),
  ];
  const { container, view, onSelectConversation } = await setup(sessions);
  const toggle = view.getByRole('button', { name: /^2 Agent Sessions/ });
  expect(toggle.textContent).toBe('2');
  expect(toggle.getAttribute('aria-description')).toBe('parent session · Running');
  expect(within(toggle).getByLabelText('Running')).toBeTruthy();
  expect(view.queryByText('review session')).toBeNull();
  expect(view.queryByText('agent session')).toBeNull();

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-description')).toBe('parent session');
  expect(view.getAllByRole('button', { name: /Agent Session/ })).toEqual([toggle]);
  expect(row(view, 'review session')).toBeTruthy();
  const delegate = row(view, 'agent session');
  expect(await axe(container)).toHaveNoViolations();

  fireEvent.contextMenu(delegate);
  menus().at(-1)!.items.find(item => item.title === 'Open parent session')!.clickHandler!();
  await vi.waitFor(() => expect(onSelectConversation).toHaveBeenCalledWith('review'));

  fireEvent.click(toggle);
  expect(view.queryByText('review session')).toBeNull();
  expect(view.queryByText('agent session')).toBeNull();
});

it('reveals a selected indirect delegate and includes the full group in the root action', async () => {
  const { view, records } = await setup([
    session('parent', 3, { linkedContentPath: NOTE }),
    session('review', 2, { origin: { kind: 'session-tool', conversationId: 'parent' } }),
    session('deep', 1, { origin: { kind: 'session-tool', conversationId: 'review' } }),
  ], {}, 'deep');
  expect(view.getByRole('button', { name: '2 Agent Sessions', expanded: true })).toBeTruthy();
  expect(view.getByText('deep session')).toBeTruthy();
  fireEvent.contextMenu(row(view, 'parent session'));
  menus().at(-1)!.items.find(item => item.title === 'Archive with 2 folded sessions')!.clickHandler!();
  await vi.waitFor(() => expect(records.filter(item => item.isArchived).map(item => item.id)).toEqual(['parent', 'review', 'deep']));
});

it('names a worker group even if the creation record is missing', async () => {
  const { view } = await setup([
    session('parent', 3, { chatMembership: orchestrator }),
    session('helper', 1, { chatMembership: worker }),
  ]);
  fireEvent.click(view.getByRole('button', { name: /^1 Agent Session$/ }));
  expect(row(view, 'helper session')).toBeTruthy();
});

it('keeps keyboard focus on the disclosure while it opens and closes in place', async () => {
  const { view } = await setup();
  const toggle = view.getByRole('button', { name: /^1 Agent Session$/ });
  toggle.focus();

  fireEvent.click(toggle);
  expect(toggle.isConnected).toBe(true);
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(row(view, 'agent session')).toBeTruthy();

  fireEvent.click(toggle);
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(view.queryByText('agent session')).toBeNull();
});

it('keeps the count when a collapsed group would repeat the running status on the parent', async () => {
  const { view } = await setup(task(), {
    getConversationStatus: (id: string): HistoryConversationStatus => ({
      openState: 'closed', isRunning: id === 'parent' || id === 'agent',
    }),
  });
  const toggle = view.getByRole('button', { name: '1 Agent Session', expanded: false });
  expect(toggle.textContent).toBe('1');
  expect(within(toggle).queryByLabelText('Running')).toBeNull();
  // The delegates' status stays available without the second icon.
  expect(toggle.getAttribute('aria-description')).toBe('parent session · Running');
  fireEvent.click(toggle);
  expect(row(view, 'agent session').closest('.claudian-history-item')!.querySelector('[aria-label="Running"]')).toBeTruthy();
});

it('restores the delegate status and the focused disclosure when the parent stops running first', async () => {
  const running = new Set(['parent', 'agent']);
  const { browser, container, render, view } = await setup(task(), {
    getConversationStatus: (id: string): HistoryConversationStatus => ({ openState: 'closed', isRunning: running.has(id) }),
  });
  const toggle = () => view.getByRole('button', { name: '1 Agent Session' });
  toggle().focus();

  running.delete('parent');
  // The count must give way to the status, which only a rebuild presents.
  expect(browser.refreshStatus(container)).toBe(false);
  render();

  expect(within(toggle()).getByLabelText('Running')).toBeTruthy();
  expect(document.activeElement).toBe(toggle());
});

it('shows a running worker on the collapsed group containing its orchestrator', async () => {
  const { view } = await setup();
  const groupHeader = view.getByText('Unlinked').closest<HTMLElement>('.claudian-session-group-header')!;

  fireEvent.click(groupHeader);

  expect(within(groupHeader).getByRole('button', { name: 'Unlinked' }).getAttribute('aria-expanded')).toBe('false');
  expect(within(groupHeader).getByLabelText('Running')).toBeTruthy();
});

it('nests a Quick Chat delegate, keeping its parent link and the independent fork row', async () => {
  const { view } = await setup(lineage());
  const toggle = view.getByRole('button', { name: /^1 Agent Session$/ });
  expect(toggle.textContent).toBe('1');
  expect(view.queryByText('agent session')).toBeNull();
  expect(row(view, 'fork session')).toBeTruthy();
  fireEvent.click(toggle);
  expect(row(view, 'agent session')).toBeTruthy();
  // The popover is reused across rows, so only its shown rows describe the focused one.
  const popoverText = (title: string): string => {
    fireEvent.focusIn(row(view, title));
    const popover = document.getElementById(row(view, title).getAttribute('aria-describedby')!)!;
    return [...popover.querySelectorAll<HTMLElement>('.claudian-session-metadata-row:not(.claudian-hidden)')]
      .map(shown => shown.textContent).join('\n');
  };

  expect(popoverText('agent session')).toContain('Started byparent session');
  expect(popoverText('fork session')).toContain('Forked fromparent session');
  expect(popoverText('parent session')).toContain('Started1 agent session');
  expect(popoverText('parent session')).toContain('Forked1 session');
  const orphan = popoverText('orphan session');
  expect(orphan).not.toContain('Forked from');
  expect(orphan).not.toContain('Started');
});

it('uses the active locale and its plural forms for session lineage', async () => {
  expect(setLocale('ru')).toBe(true);
  onTestFinished(() => { setLocale('en'); });
  const { view } = await setup([
    ...task(),
    session('sibling', 1, { chatMembership: worker, origin: { kind: 'session-tool', conversationId: 'parent' } }),
    ...Array.from({ length: 4 }, (_, index) => session(`other-${index}`, 2, {
      chatMembership: worker, origin: { kind: 'fork', conversationId: 'agent' },
    })),
  ]);
  fireEvent.click(view.getByRole('button', { name: /^2 сеанса агента$/ }));
  const metadata = (title: string) => {
    const item = row(view, title);
    fireEvent.focusIn(item);
    return within(document.getElementById(item.getAttribute('aria-describedby')!)!);
  };
  const parent = metadata('parent session');
  expect(parent.getByText('2 сеанса агента')).toBeTruthy();
  expect(metadata('agent session').getByText('5 сеансов')).toBeTruthy();
  expect(parent.getByText('Создан')).toBeTruthy();
  expect(metadata('agent session').getByText('Запущен из')).toBeTruthy();
  expect(metadata('fork session').getByText('Ответвление от')).toBeTruthy();
});

it('opens the parent session from a child row menu, and offers it only while the parent exists', async () => {
  const { onSelectConversation, view } = await setup(lineage());
  fireEvent.click(view.getByRole('button', { name: /^1 Agent Session$/ }));

  fireEvent.contextMenu(row(view, 'agent session'));
  const menu = menus().at(-1)!;
  const openParent = menu.items.find(item => item.title === 'Open parent session')!;
  expect(openParent.icon).toBe('corner-left-up');
  openParent.clickHandler!();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(onSelectConversation).toHaveBeenCalledWith('parent');

  fireEvent.contextMenu(row(view, 'orphan session'));
  expect(titles(menus().at(-1)!)).not.toContain('Open parent session');
  fireEvent.contextMenu(row(view, 'parent session'));
  expect(titles(menus().at(-1)!)).not.toContain('Open parent session');
});

it('archives the sessions folded into a recency group with the group', async () => {
  const conversations = [
    session('parent', 3, { chatMembership: orchestrator }),
    session('child', 24 * 40, { chatMembership: worker, origin: { kind: 'session-tool', conversationId: 'parent' } }),
    session('older', 24 * 40),
  ];
  const { records, view } = await setup(conversations, { organization: 'list', groupByRecency: true });
  expect(view.queryByText('child session')).toBeNull();

  fireEvent.click(view.getByRole('button', { name: 'Actions for Past week' }));
  menus().at(-1)!.items.find(item => item.title === 'Archive all sessions')!.clickHandler!();
  await vi.waitFor(() => expect(records.find(({ id }) => id === 'parent')!.isArchived).toBe(true));

  expect(records.find(({ id }) => id === 'child')!.isArchived).toBe(true);
  expect(records.find(({ id }) => id === 'older')!.isArchived).toBeFalsy();
});

it('archives a Quick Chat and its idle delegate while leaving the independent fork visible', async () => {
  const { records, view } = await setup(lineage(), {
    getConversationStatus: (): HistoryConversationStatus => ({ openState: 'closed', isRunning: false }),
  });
  expect(view.getByRole('button', { name: '1 Agent Session' }).getAttribute('aria-expanded')).toBe('false');
  expect(row(view, 'fork session')).toBeTruthy();
  fireEvent.contextMenu(row(view, 'parent session'));
  menus().at(-1)!.items.find(item => item.title === 'Archive with 1 folded session')!.clickHandler!();
  await vi.waitFor(() => expect(records.filter(item => item.isArchived).map(item => item.id)).toEqual(['parent', 'agent']));
});

it.each(['', 'parent'])('archives only idle delegates with the parent for search %j', async searchQuery => {
  const conversations = [
    ...task(), session('loose', 5),
    session('idle', 1, { chatMembership: worker, origin: { kind: 'session-tool', conversationId: 'agent' } }),
  ];
  const { records, view } = await setup(conversations, { searchQuery });

  expect(view.queryAllByRole('button', { name: /Agent Session/ })).toHaveLength(searchQuery ? 0 : 1);
  // Neither the running delegate nor the standalone fork is archived with the parent.
  expect(view.getByRole('button', { name: 'Archive with 1 folded session' })).toBeTruthy();
  fireEvent.contextMenu(row(view, 'parent session'));
  menus().at(-1)!.items.find(item => item.title === 'Archive with 1 folded session')!.clickHandler!();
  await vi.waitFor(() => expect(records.find(({ id }) => id === 'parent')!.isArchived).toBe(true));

  const archived = Object.fromEntries(records.map(({ id, isArchived }) => [id, !!isArchived]));
  expect(archived).toEqual({ parent: true, fork: false, agent: false, orphan: false, loose: false, idle: true });
});

it('refreshes the inline archive action when a delegate finishes during search', async () => {
  let running = true;
  const { browser, container, records, view } = await setup(task(), {
    searchQuery: 'parent',
    getConversationStatus: (id: string): HistoryConversationStatus => ({
      openState: 'closed', isRunning: id === 'agent' && running,
    }),
  });
  expect(view.queryByRole('button', { name: 'Archive with 1 folded session' })).toBeNull();
  running = false;
  expect(browser.refreshStatus(container)).toBe(true);
  fireEvent.click(view.getByRole('button', { name: 'Archive with 1 folded session' }));
  await vi.waitFor(() => expect(records.filter(item => item.isArchived).map(item => item.id)).toEqual(['parent', 'agent']));
});

it.each(['', 'parent'])('restores archived delegates with the parent for search %j', async searchQuery => {
  const conversations = task().map(conversation => ({ ...conversation, isArchived: conversation.id !== 'orphan' }));
  const { records, view } = await setup(conversations, {
    searchQuery, sessionScope: 'archived', sessionActionMode: 'archived', showArchivedSection: true, showPinnedSection: false,
  });

  fireEvent.contextMenu(row(view, 'parent session'));
  menus().at(-1)!.items.find(item => item.title === 'Restore with 1 folded session')!.clickHandler!();
  await vi.waitFor(() => expect(records.find(({ id }) => id === 'parent')!.isArchived).toBe(false));

  const archived = Object.fromEntries(records.map(({ id, isArchived }) => [id, !!isArchived]));
  expect(archived).toEqual({ parent: false, agent: false, fork: true, orphan: false });
});

it('opens a fold that holds the current session until the user collapses it', async () => {
  const { render, view } = await setup(task(), {}, 'agent');
  const toggle = () => view.getByRole('button', { name: /^1 Agent Session$/ });

  expect(toggle().getAttribute('aria-expanded')).toBe('true');
  // The current session's row is not a selectable button.
  expect(view.getByText('agent session')).toBeTruthy();
  fireEvent.click(toggle());
  render();

  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  expect(view.queryByText('agent session')).toBeNull();
});

it('lists every session as its own row on a surface that does not fold lineage', async () => {
  const { view } = await setup(task(), { showLineageFolds: false });

  expect(view.queryByRole('button', { name: /^1 Agent Session$/ })).toBeNull();
  for (const title of ['parent session', 'agent session', 'fork session', 'orphan session']) {
    expect(row(view, title)).toBeTruthy();
  }
});

it.each(['', 'parent'])('includes a nested delegate in Archive all for a linked note with search %j', async searchQuery => {
  const conversations = lineage().map(conversation => ({ ...conversation, isArchived: false }));
  const { records, view } = await setup(conversations, {
    searchQuery,
    getConversationStatus: (): HistoryConversationStatus => ({ openState: 'closed', isRunning: false }),
  });

  fireEvent.contextMenu(view.getByText('Plan').closest<HTMLElement>('.claudian-session-group-header')!);
  menus().at(-1)!.items.find(item => item.title === 'Archive all sessions')!.clickHandler!();
  await vi.waitFor(() => expect(records.find(({ id }) => id === 'parent')!.isArchived).toBe(true));

  const archived = Object.fromEntries(records.map(({ id, isArchived }) => [id, !!isArchived]));
  expect(archived).toEqual({ parent: true, agent: true, fork: true, orphan: false });
});

it('offers the parent only while it is active, and never in the archive', async () => {
  const archivedParent = lineage().map(conversation => (
    conversation.id === 'parent' ? { ...conversation, isArchived: true } : conversation
  ));
  const active = await setup(archivedParent);
  fireEvent.contextMenu(row(active.view, 'agent session'));
  expect(titles(menus().at(-1)!)).not.toContain('Open parent session');
  document.body.replaceChildren();

  const archive = await setup(lineage().map(conversation => ({ ...conversation, isArchived: true })), {
    sessionScope: 'archived', sessionActionMode: 'archived', showArchivedSection: true, showPinnedSection: false,
  });
  fireEvent.click(archive.view.getByRole('button', { name: /^1 Agent Session$/ }));
  fireEvent.contextMenu(row(archive.view, 'agent session'));
  expect(titles(menus().at(-1)!)).toEqual(expect.arrayContaining(['Restore']));
  expect(titles(menus().at(-1)!)).not.toContain('Open parent session');
});

it('counts only the children of the shown scope in the parent popover', async () => {
  const { view } = await setup([
    ...lineage(),
    session('archived-agent', 5, { isArchived: true, origin: { kind: 'session-tool', conversationId: 'parent' } }),
  ]);

  fireEvent.focusIn(row(view, 'parent session'));
  const popover = document.getElementById(row(view, 'parent session').getAttribute('aria-describedby')!)!;
  const shown = [...popover.querySelectorAll<HTMLElement>('.claudian-session-metadata-row:not(.claudian-hidden)')]
    .map(entry => entry.textContent);
  expect(shown).toEqual(expect.arrayContaining(['Started1 agent session', 'Forked1 session']));
});
