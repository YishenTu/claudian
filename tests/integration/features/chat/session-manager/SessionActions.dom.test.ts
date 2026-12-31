/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { lastMenu, type MockMenu, renderList, selectedCount, session } from '@test/helpers/features/chat/SessionSelectionFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Menu } from 'obsidian';
import type { Mock } from 'vitest';

import type { ConversationMeta } from '@/core/types';
import { SessionActions } from '@/features/chat/session-manager/SessionActions';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import type { HistoryConversationStatus } from '@/features/chat/session-manager/SessionStatusPresentation';
import { setLocale } from '@/i18n/i18n';

const inTask = (id: string) => ({
  chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: id, taskFolderPath: 'Trip' },
} as const);

describe('SessionActions selection menu', () => {
  afterEach(() => {
    setLocale('en');
    document.body.replaceChildren();
    (Menu as unknown as { instances: MockMenu[] }).instances.length = 0;
  });

  it('skips running sessions in the selection', async () => {
    const { button, onSetConversationsArchived } = await renderList();

    fireEvent.click(button('Alpha session'), { altKey: true });
    fireEvent.click(button('Running session'), { altKey: true });
    fireEvent.contextMenu(button('Alpha session'));
    const menu = lastMenu();
    expect(menu.items.map(menuItem => menuItem.title)).toEqual(['Pin 2 sessions', 'Move 2 sessions to project…', 'Archive 1 session']);
    menu.items[2].clickHandler?.();

    expect(onSetConversationsArchived).toHaveBeenCalledWith(['alpha']);
  });

  it('names selections and actions in the UI language', async () => {
    setLocale('de');
    const { container, button } = await renderList();

    fireEvent.click(button('Alpha session'), { altKey: true });
    fireEvent.click(button('Running session'), { altKey: true });
    expect(within(container).getAllByText('Ausgewählt')).toHaveLength(2);
    fireEvent.contextMenu(button('Alpha session'));
    expect(lastMenu().items.map(menuItem => menuItem.title)).toEqual([
      '2 Sitzungen anheften', '2 Sitzungen in Projekt verschieben…', '1 Sitzung archivieren',
    ]);
  });

  it('pins the unpinned sessions in a mixed selection', async () => {
    const { container, button, onSetConversationsPinned } = await renderList();

    fireEvent.click(button('Alpha session'), { altKey: true });
    fireEvent.click(button('Pinned session'), { altKey: true });
    fireEvent.click(button('Running session'), { altKey: true });
    expect(selectedCount(container)).toBe(3);
    fireEvent.contextMenu(button('Alpha session'));
    const menu = lastMenu();
    expect(menu.items[0].title).toBe('Pin 2 sessions');
    menu.items[0].clickHandler?.();

    expect(onSetConversationsPinned).toHaveBeenCalledWith(['alpha', 'running'], true);
    expect(selectedCount(container)).toBe(0);
  });

  it('unpins the selection when every selected session is pinned', async () => {
    const { button, onSetConversationsPinned } = await renderList();

    fireEvent.click(button('Pinned session'), { altKey: true });
    fireEvent.click(button('Second pinned session'), { altKey: true });
    fireEvent.contextMenu(button('Pinned session'));
    const menu = lastMenu();
    expect(menu.items[0].title).toBe('Unpin 2 sessions');
    menu.items[0].clickHandler?.();

    expect(onSetConversationsPinned).toHaveBeenCalledWith(['pinned', 'pinned-too'], false);
  });
});

describe('SessionActions recency divider groups', () => {
  afterEach(() => { document.body.replaceChildren(); });

  async function render(
    groupByRecency: boolean,
    items: ConversationMeta[],
    extra: Partial<Parameters<SessionBrowser['renderHistoryDropdown']>[1]> & { archive?: (ids: readonly string[]) => Promise<void> } = {},
    enableExperimentalChat = false,
  ): Promise<HTMLElement> {
    const { plugin } = await createSessionBrowserHost({
      conversations: items,
      host: { settings: { enableExperimentalChat } },
      store: extra.archive ? { archiveConversationsIf: async ids => {
        await extra.archive?.(ids);
        return ids.length;
      } } : undefined,
    });
    const controller = new SessionBrowser({
      plugin,
      getCurrentConversationId: () => null,
      getTitleGenerationService: () => null,
      onListChanged: () => undefined,
    });
    onTestFinished(() => controller.dispose());
    const container = document.createElement('div');
    document.body.append(container);
    controller.renderHistoryDropdown(container, {
      onSelectConversation: vi.fn().mockResolvedValue(undefined),
      showMetadataPopover: true,
      showPinnedSection: true,
      groupByRecency,
      ...extra,
    });
    return container;
  }

  /** Divider labels and session titles in document order. */
  const visibleSequence = (container: HTMLElement): string[] => within(container)
    .getAllByText(/^(Past week|Past 2 weeks|Past month|Older|.+ session)$/)
    .map(element => element.textContent ?? '');

  const recent = (id: string, days: number, extra: Partial<ConversationMeta> = {}): ConversationMeta => ({
    ...session(id, `${id} session`, extra),
    lastActivityAt: testDate({ days: -days }).getTime(),
  });

  const firstTaskPage = (collapsed: boolean) => render(false, [recent('new', 1), recent('old', 60, inTask('old'))], {
    organization: 'linked-content', sessionActionMode: 'active', pageSize: 1,
    isGroupCollapsed: key => collapsed && key === 'task:Trip',
  }, true);

  it('keeps a task header visible while its sessions wait for the next page', async () => {
    const view = within(await firstTaskPage(false));
    expect(view.getByText('Trip')).toBeTruthy();
    expect(view.queryByText('old session')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: /Load more/ }));
    expect(view.getByText('old session')).toBeTruthy();
  });

  it('keeps trailing collapsed tasks reachable when no more pages remain', async () => {
    const view = within(await firstTaskPage(true));
    expect(view.queryByRole('button', { name: /Load more/ })).toBeNull();
    expect(view.getByText('Trip')).toBeTruthy();
  });

  it('groups the scheduled recipient picker by task without chat creation actions', async () => {
    const container = await render(false, [recent('plan', 1, inTask('plan'))], {
      organization: 'linked-content', isPicker: true, sessionScope: 'active',
    }, true);
    expect(within(container).getByText('Trip')).toBeTruthy();
    expect(within(container).queryByRole('button', { name: 'New chat in Trip' })).toBeNull();
  });

  it('labels the unpinned list by last activity without dividing pinned sessions', async () => {
    const container = await render(true, [
      recent('fresh', 2), recent('week', 10), recent('month', 20), recent('stale', 60),
      recent('pinned-stale', 60, { isPinned: true }),
    ]);
    expect(visibleSequence(container)).toEqual([
      'pinned-stale session',
      'Past week', 'fresh session', 'Past 2 weeks', 'week session',
      'Past month', 'month session', 'Older', 'stale session',
    ]);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('renders no dividers unless recency grouping is requested', async () => {
    const container = await render(false, [recent('fresh', 2), recent('stale', 60)]);

    expect(visibleSequence(container)).toEqual(['fresh session', 'stale session']);
  });

  it('opens a divider group menu from a focusable native button', async () => {
    const onSetConversationsArchived = vi.fn().mockResolvedValue(undefined);
    const container = await render(true, [recent('fresh', 2), recent('stale', 60)], {
      sessionActionMode: 'active',
      archive: onSetConversationsArchived,
    });
    const actions = within(container).getByRole('button', { name: 'Actions for Older' });

    expect(actions.tagName).toBe('BUTTON');
    expect(actions.getAttribute('type')).toBe('button');
    actions.focus();
    expect(actions.ownerDocument.activeElement).toBe(actions);
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.click(actions);
    const menu = lastMenu() as MockMenu & { showAtPosition: Mock };
    // Under the button, in the window that shows it, which may be a popout.
    expect(menu.showAtPosition).toHaveBeenCalledWith(expect.anything(), actions.ownerDocument);
    expect(menu.items.map(item => item.title)).toEqual(['Archive all sessions']);
    menu.items[0].clickHandler?.();
    await waitFor(() => expect(onSetConversationsArchived).toHaveBeenCalledWith(['stale']));
  });

  it('archives every non-running session in a group from its divider menu', async () => {
    const onSetConversationsArchived = vi.fn().mockResolvedValue(undefined);
    const container = await render(true, [
      recent('fresh', 2), recent('stale', 60), recent('stale-running', 70), recent('ancient', 400),
    ], {
      sessionActionMode: 'active',
      archive: onSetConversationsArchived,
      getConversationStatus: (id: string): HistoryConversationStatus => ({
        openState: 'closed', isRunning: id === 'stale-running',
      }),
    });
    fireEvent.contextMenu(within(container).getByText('Older'));
    const menu = lastMenu();
    expect(menu.items.map(item => item.title)).toEqual(['Archive all sessions']);
    menu.items[0].clickHandler?.();

    await waitFor(() => expect(onSetConversationsArchived).toHaveBeenCalledWith(['stale', 'ancient']));
  });
});

describe('SessionActions archived bulk actions', () => {
  afterEach(() => {
    document.body.replaceChildren();
    (Menu as unknown as { instances: MockMenu[] }).instances.length = 0;
  });

  async function renderArchived() {
    const archived = [
      session('one', 'First archived', { isArchived: true }),
      session('two', 'Second archived', { isArchived: true }),
      session('three', 'Third archived', { isArchived: true }),
    ];
    const { plugin, lifecycle } = await createSessionBrowserHost({ conversations: archived });
    const onRestoreConversations = vi.spyOn(lifecycle, 'restore');
    const deleteConversation = vi.spyOn(lifecycle, 'deleteArchived');
    const controller = new SessionBrowser({
      plugin,
      getCurrentConversationId: () => null,
      getTitleGenerationService: () => null,
      onListChanged: () => undefined,
    });
    onTestFinished(() => controller.dispose());
  const container = document.createElement('div');
    document.body.append(container);
    const onRerender = vi.fn();
    controller.renderHistoryDropdown(container, {
      onSelectConversation: vi.fn().mockResolvedValue(undefined),


      onRerender,
      showMetadataPopover: true,
      sessionScope: 'archived',
      sessionActionMode: 'archived',
      allowConversationSelection: false,
    });
    const item = (title: string): HTMLElement => within(container).getByText(title);
    return { container, item, onRestoreConversations, onRerender, deleteConversation, archived };
  }

  it('restores the Option-clicked archived sessions in one batch', async () => {
    const { container, item, onRestoreConversations } = await renderArchived();

    fireEvent.click(item('First archived'), { altKey: true });
    fireEvent.keyDown(item('Third archived'), { key: 'Enter', altKey: true });
    expect(selectedCount(container)).toBe(2);
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.contextMenu(item('Third archived'));
    const menu = lastMenu();
    expect(menu.items.map(menuItem => menuItem.title)).toEqual(['Restore 2 sessions', 'Delete 2 sessions']);
    expect(menu.items.map(menuItem => menuItem.icon)).toEqual(['undo-2', 'trash-2']);
    menu.items[0].clickHandler?.();

    expect(onRestoreConversations).toHaveBeenCalledWith(['one', 'three']);
    expect(selectedCount(container)).toBe(0);
  });

  it.each([true, false])('deletes the selected archived sessions only after confirmation (%s)', async (confirmed) => {
    const { item, onRerender, deleteConversation, archived } = await renderArchived();
    const deletion = vi.spyOn(SessionActions.prototype, 'deleteSessions');
    onTestFinished(() => deletion.mockRestore());

    fireEvent.click(item('First archived'), { altKey: true });
    fireEvent.click(item('Second archived'), { altKey: true });
    fireEvent.contextMenu(item('First archived'));
    expect(lastMenu().items[1].title).toBe('Delete 2 sessions');
    lastMenu().items[1].clickHandler?.();
    const dialog = within(document.body).getByRole('dialog', { name: 'Confirm' });
    expect(dialog.textContent).toContain('Permanently delete 2 sessions?');
    fireEvent.click(within(dialog).getByRole('button', { name: confirmed ? 'Delete' : 'Cancel' }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    await deletion.mock.results.at(-1)!.value;
    expect(deleteConversation.mock.calls.map(([ids]) => ids)).toEqual(confirmed ? [['one', 'two']] : []);
    expect(onRerender.mock.calls.length > 0).toBe(confirmed);
    expect(archived.map(record => record.id)).toEqual(confirmed ? ['three'] : ['one', 'two', 'three']);
  });

  it('offers restoring or deleting every archived session of a Linked content group', async () => {
    const archived = [
      session('plan-a', 'Plan draft', { isArchived: true, linkedContentPath: 'Projects/Plan.md' }),
      session('plan-b', 'Plan review', { isArchived: true, linkedContentPath: 'Projects/Plan.md' }),
      session('other', 'Other archived', { isArchived: true, linkedContentPath: 'Projects/Other.md' }),
    ];
    const { plugin, lifecycle } = await createSessionBrowserHost({ conversations: archived });
    const onRestoreConversations = vi.spyOn(lifecycle, 'restore');
    const deleteConversation = vi.spyOn(lifecycle, 'deleteArchived');
    const controller = new SessionBrowser({
      plugin,
      getCurrentConversationId: () => null,
      getTitleGenerationService: () => null,
      onListChanged: () => undefined,
    });
    onTestFinished(() => controller.dispose());
  const container = document.createElement('div');
    document.body.append(container);
    controller.renderHistoryDropdown(container, {
      onSelectConversation: vi.fn().mockResolvedValue(undefined),
      onSetLinkedContentPinned: vi.fn().mockResolvedValue(undefined),
      onStartDraft: vi.fn().mockResolvedValue(undefined),

      onRerender: vi.fn(),
      organization: 'linked-content',
      contentExists: () => true,
      contentIsNote: () => true,
      sessionScope: 'archived',
      sessionActionMode: 'archived',
      allowConversationSelection: false,
      searchQuery: 'draft',
    });

    expect(within(container).queryByRole('button', { name: /^New chat for/ })).toBeNull();
    fireEvent.contextMenu(within(container).getByText('Plan'));
    const menu = lastMenu();
    expect(menu.items.map(item => item.title)).toEqual(['Restore all sessions', 'Delete all sessions']);
    expect(menu.items.map(item => item.icon)).toEqual(['undo-2', 'trash-2']);
    menu.items[0].clickHandler?.();
    expect(onRestoreConversations).toHaveBeenCalledWith(['plan-a', 'plan-b']);
    menu.items[1].clickHandler?.();
    const dialog = within(document.body).getByRole('dialog', { name: 'Confirm' });
    expect(dialog.textContent).toContain('Permanently delete 2 sessions?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteConversation).toHaveBeenCalled());
    expect(deleteConversation.mock.calls.map(([ids]) => ids)).toEqual([['plan-a', 'plan-b']]);
  });

  it.each(['Restore', 'Delete'] as const)('%ss a whole archived task, but not the same folder\'s task in another project', async action => {
    const archived = [
      session('plan', 'Plan archived', { isArchived: true, ...inTask('plan') }),
      session('book', 'Book archived', { isArchived: true, ...inTask('book') }),
      session('launch', 'Launch archived', { isArchived: true, projectId: 'launch', ...inTask('launch') }),
      session('loose', 'Plan elsewhere', { isArchived: true }),
    ];
    const { plugin } = await createSessionBrowserHost({
      conversations: archived,
      host: { settings: { enableExperimentalChat: true }, projects: createProjectsFake([projectRecord({ id: 'launch' })]) },
    });
    const controller = new SessionBrowser({
      plugin, getCurrentConversationId: () => null, getTitleGenerationService: () => null, onListChanged: () => undefined,
    });
    onTestFinished(() => controller.dispose());
    const container = document.body.createDiv();
    controller.renderHistoryDropdown(container, {
      onSelectConversation: vi.fn().mockResolvedValue(undefined),
      onRerender: vi.fn(),
      organization: 'linked-content',
      searchQuery: 'plan',
      sessionScope: 'archived',
      sessionActionMode: 'archived',
      allowConversationSelection: false,
    });
    expect(within(container).queryByText('Book archived')).toBeNull();
    fireEvent.contextMenu(within(container).getByText('Trip'));
    const menu = lastMenu();
    expect(menu.items.map(item => item.title)).toEqual(['Restore all sessions', 'Delete all sessions']);
    menu.items[action === 'Restore' ? 0 : 1].clickHandler?.();
    if (action === 'Delete') {
      const dialog = await within(document.body).findByRole('dialog', { name: 'Confirm' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    }
    await waitFor(() => expect(archived.filter(record => record.isArchived).map(({ id }) => id)).toEqual(['launch', 'loose']));
    expect(archived.map(({ id }) => id)).toEqual([...(action === 'Restore' ? ['plan', 'book'] : []), 'launch', 'loose']);
  });

  it.each(['', 'archived'])('restores or deletes only sessions under the chosen date divider with search %j', async searchQuery => {
    const archived = [
      {
        ...session('fresh', 'Fresh archived', { isArchived: true }),
        origin: { kind: 'session-tool', conversationId: 'stale' } as const,
        lastActivityAt: testDate({ days: -2 }).getTime(),
      },
      { ...session('stale', 'Stale archived', { isArchived: true }), lastActivityAt: testDate({ days: -60 }).getTime() },
      { ...session('ancient', 'Ancient archived', { isArchived: true }), lastActivityAt: testDate({ days: -400 }).getTime() },
    ];
    const { plugin, lifecycle } = await createSessionBrowserHost({ conversations: archived });
    const onRestoreConversations = vi.spyOn(lifecycle, 'restore');
    const deleteConversation = vi.spyOn(lifecycle, 'deleteArchived');
    const controller = new SessionBrowser({
      plugin,
      getCurrentConversationId: () => null,
      getTitleGenerationService: () => null,
      onListChanged: () => undefined,
    });
    onTestFinished(() => controller.dispose());
    const container = document.createElement('div');
    document.body.append(container);
    controller.renderHistoryDropdown(container, {
      onSelectConversation: vi.fn().mockResolvedValue(undefined),

      onRerender: vi.fn(),
      groupByRecency: true,
      organization: 'list',
      showLineageFolds: true,
      searchQuery,
      sessionScope: 'archived',
      sessionActionMode: 'archived',
      allowConversationSelection: false,
    });

    fireEvent.contextMenu(within(container).getByText('Older'));
    const menu = lastMenu();
    expect(menu.items.map(item => item.title)).toEqual(['Restore all sessions', 'Delete all sessions']);
    menu.items[0].clickHandler?.();
    const expected = searchQuery ? ['stale', 'ancient'] : ['ancient'];
    expect(onRestoreConversations).toHaveBeenCalledWith(expected);
    menu.items[1].clickHandler?.();
    fireEvent.click(within(within(document.body).getByRole('dialog', { name: 'Confirm' })).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteConversation).toHaveBeenCalled());

    expect(deleteConversation.mock.calls.map(([ids]) => ids)).toEqual([expected]);
  });
});
