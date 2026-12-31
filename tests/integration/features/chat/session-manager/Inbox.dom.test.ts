/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { createObsidianWorkspace } from '@test/helpers/ObsidianWorkspace';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { App } from 'obsidian';

import type { InboxThread } from '@/core/messaging/InboxFiles';
import { SessionManagerSurface } from '@/features/chat/session-manager/SessionManagerSurface';
import type { HumanInbox } from '@/features/chat/session-messaging/ChatInbox';

async function setup(wide: boolean, deleted = false) {
  const agent = { kind: 'agent', sessionId: 'trip', title: 'Kyoto' } as const;
  const thread: InboxThread = {
    id: 'hotel', sessionId: 'trip', subject: 'Hotel choice', archived: false, unread: true,
    messages: [
      { id: 'a', author: agent, at: 1, text: 'Pick a station.' },
      { id: 'b', author: { kind: 'user' }, at: 2, text: 'Kyoto Station.' },
      { id: 'c', author: agent, at: 3, text: 'Choose a hotel.' },
    ],
  };
  const delivery = { sessionId: 'trip', status: 'queued', historySaved: true, threadId: 'hotel', messageId: 'sent' } as const;
  const threads = [thread];
  const inbox = {
    subscribe: vi.fn((_listener: () => void) => () => undefined),
    list: async () => ({ threads, unreadCount: 1, unavailableCount: 0 }),
    markRead: vi.fn(async () => undefined), markUnread: vi.fn(async () => undefined),
    setArchived: vi.fn(async () => undefined),
    reply: vi.fn(async () => delivery), forward: vi.fn(async () => delivery),
  } satisfies HumanInbox;
  const app = new App();
  Object.assign(app.workspace, createObsidianWorkspace(document.body));
  const { plugin } = await createSessionBrowserHost({
    conversations: deleted ? [] : [{ id: 'trip', title: 'Kyoto by train', providerId: 'claude', createdAt: 1, lastActivityAt: 1 }],
    host: { app, inbox },
  });
  const surface = new SessionManagerSurface({
    plugin, navigation: { getConversationStatus: () => ({ openState: 'closed', isRunning: false }),
      openConversation: vi.fn(), startDraft: vi.fn(), contentExists: () => true },
    getActiveTab: () => null, isWide: () => wide, isSidebarShown: () => wide, onRefreshed: vi.fn(),
    canCreateTab: () => true, requestNew: vi.fn(), requestQuickChat: vi.fn(), notifyOtherViews: vi.fn(),
  });
  const host = document.body.createDiv();
  onTestFinished(() => { surface.dispose(); document.body.replaceChildren(); });
  if (wide) { surface.mountSidebar(host); surface.renderSidebar(); }
  else surface.mountHistoryControl(host);
  const list = within(host);
  fireEvent.click(await list.findByRole('button', { name: /Inbox.*unread/i }));
  expect(inbox.markRead).not.toHaveBeenCalled();
  fireEvent.click(await list.findByRole('button', { name: /Hotel choice/ }));
  const modal = await within(document.body).findByRole('dialog', { name: 'Hotel choice' });
  const popup = within(modal);
  await popup.findByText('Choose a hotel.');
  return { inbox, modal, popup, threads };
}

it.each([true, false])('opens the inbox, quotes the latest message and archives after admission (wide %s)', async wide => {
  const { inbox, popup, modal } = await setup(wide);
  expect(inbox.markRead).toHaveBeenCalledWith('hotel', 'c');
  expect(popup.getByRole('button', { name: 'Kyoto by train' })).toBeTruthy();
  expect(popup.getByRole('separator')).toBeTruthy();
  const input = popup.getByRole('textbox', { name: 'Reply' });
  expect(document.activeElement).toBe(input);
  expect(await axe(modal)).toHaveNoViolations();
  fireEvent.input(input, { target: { value: 'Book it' } });
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  expect(popup.getByRole('textbox', { name: 'Forward' })).toHaveProperty('value', 'Book it');
  fireEvent.click(popup.getByRole('button', { name: 'Reply', pressed: false }));
  fireEvent.click(popup.getByRole('button', { name: 'Send and archive' }));
  await waitFor(() => expect(inbox.setArchived).toHaveBeenCalledWith('hotel', true));
  expect(inbox.reply).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Book it');
});

it('uses the earlier reply target and retains input on failed delivery', async () => {
  const { inbox, popup } = await setup(true);
  inbox.reply.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(popup.getByRole('button', { name: 'Reply to this message' }));
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Nara' } });
  fireEvent.click(popup.getByRole('button', { name: 'Send and archive' }));
  await waitFor(() => expect(popup.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', false));
  expect(inbox.reply).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'a' }, 'Nara');
  expect(popup.getByRole('textbox')).toHaveProperty('value', 'Nara');
  expect(inbox.setArchived).not.toHaveBeenCalled();
});

it('can still forward from a deleted session', async () => {
  const { inbox, popup } = await setup(false, true);
  expect(popup.getByRole('button', { name: 'Reply', pressed: false })).toHaveProperty('disabled', true);
  fireEvent.input(popup.getByRole('textbox', { name: 'Forward' }), { target: { value: 'Review' } });
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(inbox.forward).toHaveBeenCalledWith(
    { threadId: 'hotel', messageId: 'c' }, 'Review', { kind: 'new_chat' }));
});

it('uses an accessible dot action to mark a thread unread and closes the reader', async () => {
  const { inbox, popup, modal } = await setup(true);
  const unread = popup.getByRole('button', { name: 'Mark as unread' });
  expect(unread.textContent).toBe('');
  fireEvent.click(unread);
  expect(inbox.markUnread).toHaveBeenCalledWith('hotel');
  await waitFor(() => expect(modal.isConnected).toBe(false));
});

it('restores the forward destination and text on reopening, even after a round trip through Reply', async () => {
  const { inbox, popup } = await setup(true);
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.click(popup.getByText('New chat'));
  const input = await popup.findByRole('searchbox');
  fireEvent.input(input, { target: { value: 'kyoto' } });
  fireEvent.click(popup.getAllByRole('button', { name: 'Kyoto by train' }).at(-1)!);
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Follow up' } });
  fireEvent.click(popup.getByRole('button', { name: 'Reply', pressed: false }));
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(within(document.body).queryByRole('dialog', { name: 'Hotel choice' })).toBeNull());
  fireEvent.click(await within(document.body).findByRole('button', { name: /Hotel choice/ }));
  const next = within(await within(document.body).findByRole('dialog', { name: 'Hotel choice' }));
  fireEvent.click(await next.findByRole('button', { name: 'Send' }));
  expect(inbox.forward).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Follow up', { kind: 'existing', sessionId: 'trip' });
});

it('shows a link to the forwarded chat in the original thread without treating it as a reply', async () => {
  const { inbox, threads, popup } = await setup(true);
  const [source] = threads;
  threads.push({ ...source, id: 'forward', unread: false,
    source: { threadId: 'hotel', messageId: 'a', history: [source.messages[0]] },
    messages: [{ id: 'd', author: { kind: 'user' }, text: 'Check this', at: 4 }],
  });
  inbox.subscribe.mock.calls[0][0]();
  expect(await popup.findByRole('button', { name: 'Forwarded to Kyoto by train' }, { timeout: 1000 })).toBeTruthy();
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Book it' } });
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  expect(inbox.reply).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Book it');
});

it('preserves the quoted message and text when a follow-up arrives during typing', async () => {
  const { inbox, threads, popup } = await setup(true);
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'That one' } });
  const [thread] = threads;
  threads[0] = { ...thread, messages: [...thread.messages, { ...thread.messages[2], id: 'new', text: 'One more choice' }] };
  inbox.subscribe.mock.calls[0][0]();
  await popup.findByText('One more choice');
  expect(popup.getByRole('textbox')).toHaveProperty('value', 'That one');
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  expect(inbox.reply).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'That one');
});
