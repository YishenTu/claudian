// @test-ci {"inputs":["src/style/components/inbox.css"]}
/** @vitest-environment jsdom */
import '@/providers';

import { readFileSync } from 'node:fs';

import { axe } from '@test/helpers/accessibility';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { createObsidianWorkspace } from '@test/helpers/ObsidianWorkspace';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { App, MarkdownRenderer, Notice, TFolder } from 'obsidian';

import { inboxHistoryThrough, type InboxThread } from '@/core/messaging/InboxFiles';
import { SessionManagerSurface } from '@/features/chat/session-manager/SessionManagerSurface';
import type { HumanInbox } from '@/features/chat/session-messaging/ChatInbox';
import type { ListedTask } from '@/features/chat/session-messaging/ScheduledTasks';

async function setup(wide: boolean, { deleted = false, withDestinations = false, unreadable = false } = {}) {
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
    quote: (thread, id) => {
      if (unreadable) throw new Error('Cannot read mailbox');
      return inboxHistoryThrough(thread, id, new Set());
    },
    subscribe: vi.fn((_listener: () => void) => () => undefined),
    list: async () => ({ threads, unreadCount: 1, unavailableCount: 0 }),
    markFailed: vi.fn(), markRead: vi.fn(async () => undefined), markUnread: vi.fn(async () => undefined),
    setArchived: vi.fn(async () => undefined),
    sent: vi.fn<HumanInbox['sent']>(async () => []), compose: vi.fn(async () => delivery),
    reply: vi.fn(async () => delivery), forward: vi.fn(async () => delivery),
  } satisfies HumanInbox;
  const scheduledPrompts = {
    list: vi.fn((): ListedTask[] => []), save: vi.fn(async () => 'later'), setPaused: vi.fn(), sendNow: vi.fn(), remove: vi.fn(),
  };
  const app = new App();
  Object.assign(app.workspace, createObsidianWorkspace(document.body));
  if (withDestinations) {
    vi.spyOn(app.vault, 'getAllLoadedFiles').mockReturnValue([Object.assign(new TFolder(), { path: 'Japan' })]);
  }
  const { plugin } = await createSessionBrowserHost({
    conversations: deleted ? [] : [{ id: 'trip', title: 'Kyoto by train', providerId: 'claude', createdAt: 1, lastActivityAt: 1 },
      ...(withDestinations ? [{
        id: 'older', title: 'Kyoto budget', providerId: 'claude', createdAt: 1, lastActivityAt: 1, isArchived: true,
        projectId: 'travel', chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: 'older', taskFolderPath: 'Japan' } as const,
      }] : [])],
    host: { app, inbox, scheduledPrompts, settings: {
      enableExperimentalChat: withDestinations,
      providerConfigs: { claude: claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'high']) },
    },
      projects: createProjectsFake(withDestinations ? [projectRecord({ id: 'travel', name: 'Travel' })] : []) },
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
  fireEvent.click(await list.findByRole('button', { name: /Mail.*unread/i }));
  expect(inbox.markRead).not.toHaveBeenCalled();
  fireEvent.click(await list.findByRole('button', { name: /Hotel choice/ }));
  const modal = await within(document.body).findByRole('dialog', { name: 'Hotel choice' });
  const popup = within(modal);
  await popup.findByText('Choose a hotel.');
  return { app, plugin, inbox, modal, popup, threads, scheduledPrompts, list, surface };
}

function composeMail(list: ReturnType<typeof within>, wide: boolean) {
  fireEvent.click(list.getByRole('button', { name: wide ? 'New mail' : 'New' }));
}

/** Sent and Archived are in the menu of the mail folder that is open. */
function openFolder(list: ReturnType<typeof within>, name: string, current = 'Mail') {
  fireEvent.click(list.getByRole('button', { name: current }));
  fireEvent.click(list.getByRole('menuitemradio', { name }));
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
  await waitFor(() => expect(inbox.setArchived).toHaveBeenCalledWith('hotel', true, 'c'));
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

const defaultMailSetup = {
  provider: 'claude', model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'auto',
};

it('can still forward from a deleted session', async () => {
  const { inbox, popup } = await setup(false, { deleted: true });
  expect(popup.getByRole('button', { name: 'Reply', pressed: false })).toHaveProperty('disabled', true);
  fireEvent.input(popup.getByRole('textbox', { name: 'Forward' }), { target: { value: 'Review' } });
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(inbox.forward).toHaveBeenCalledWith(
    { threadId: 'hotel', messageId: 'c' }, 'Review', { kind: 'new_chat', ...defaultMailSetup }, ['a', 'b', 'c']));
});

it('uses an accessible dot action to mark a thread unread and closes the reader', async () => {
  const { inbox, popup, modal } = await setup(true);
  const unread = popup.getByRole('button', { name: 'Mark as unread' });
  expect(unread.textContent).toBe('');
  fireEvent.click(unread);
  expect(inbox.markUnread).toHaveBeenCalledWith('hotel');
  await waitFor(() => expect(modal.isConnected).toBe(false));
});

it('keeps the selected forward recipient and quote boundary when another post arrives before typing', async () => {
  const { inbox, popup, threads } = await setup(true);
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.click(popup.getByRole('button', { name: 'To New chat' }));
  const search = popup.getByRole('combobox');
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  fireEvent.keyDown(search, { key: 'Enter' });
  fireEvent.click(popup.getAllByRole('button', { name: 'Forward through this message' })[0]);
  const [thread] = threads;
  threads[0] = { ...thread, messages: [...thread.messages, { ...thread.messages[2], id: 'new', text: 'Do not forward' }] };
  inbox.subscribe.mock.calls[0][0]();
  await popup.findByText('Do not forward');
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Review' } });
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  expect(inbox.forward).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'a' }, 'Review', { kind: 'existing', sessionId: 'trip' }, ['a']);
});

it('restores the forward destination and text on reopening, even after a round trip through Reply', async () => {
  const { inbox, popup } = await setup(true);
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  const to = popup.getByRole('button', { name: 'To New chat' });
  fireEvent.click(to);
  const input = popup.getByRole('combobox', { name: 'Search chats, projects or tasks' });
  fireEvent.input(input, { target: { value: 'kyoto' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input).toHaveProperty('value', '');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(document.activeElement).toBe(to);
  fireEvent.click(to);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(document.activeElement).toBe(popup.getByRole('button', { name: 'To Kyoto by train' }));
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Follow up' } });
  fireEvent.click(popup.getByRole('button', { name: 'Reply', pressed: false }));
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(within(document.body).queryByRole('dialog', { name: 'Hotel choice' })).toBeNull());
  fireEvent.click(await within(document.body).findByRole('button', { name: /Hotel choice/ }));
  const next = within(await within(document.body).findByRole('dialog', { name: 'Hotel choice' }));
  fireEvent.click(await next.findByRole('button', { name: 'Send' }));
  expect(inbox.forward).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Follow up', { kind: 'existing', sessionId: 'trip' }, ['a', 'b', 'c']);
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

it('schedules a reply through the selected message without repeating or delivering it now', async () => {
  const { popup, scheduledPrompts, inbox } = await setup(true);
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Granvia' } });
  fireEvent.click(popup.getByRole('button', { name: /Now/ }));
  const picker = within(popup.getByRole('dialog', { name: 'Send time' }));
  expect(picker.queryByRole('button', { name: 'Interval' })).toBeNull();
  fireEvent.click(picker.getByRole('button', { name: 'Later' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(popup.queryByRole('dialog', { name: 'Send time' })).toBeNull();
  fireEvent.click(popup.getByRole('button', { name: 'Schedule' }));
  await waitFor(() => expect(scheduledPrompts.save).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Hotel choice', text: 'Granvia', recipientId: 'trip', at: expect.any(String),
    mail: { kind: 'reply', ref: { threadId: 'hotel', messageId: 'c' } },
  }), undefined));
  expect(inbox.reply).not.toHaveBeenCalled();
});

it('blocks a forward with an unregistered provider until the user chooses a working destination', async () => {
  const { plugin, popup, inbox } = await setup(true);
  const remote = await plugin.profiles.save({
    name: 'Remote', description: '', prompt: '', providerId: 'unregistered', model: 'other', reasoning: null, permissionMode: null,
  });
  await plugin.profiles.setPreference('newChatProfileId', remote.id);
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  const text = popup.getByRole('textbox', { name: 'Forward' });
  fireEvent.input(text, { target: { value: 'Check rates' } });
  expect(popup.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true);
  fireEvent.keyDown(text, { key: 'Enter', ctrlKey: true });
  expect(inbox.forward).not.toHaveBeenCalled();
  fireEvent.click(popup.getByRole('button', { name: 'To New chat' }));
  const search = popup.getByRole('combobox');
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  fireEvent.keyDown(search, { key: 'Enter' });
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  expect(inbox.forward).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Check rates',
    { kind: 'existing', sessionId: 'trip' }, ['a', 'b', 'c']);
});

it.each(['Forward', 'Message'])('requires review of a changed profile before an immediate %s', async action => {
  const { plugin, inbox, popup, modal, list } = await setup(true);
  const profile = await plugin.profiles.save({
    name: 'Reviewer', description: '', prompt: '', providerId: 'claude',
    model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'manual',
  });
  await plugin.profiles.setPreference('newChatProfileId', profile.id);
  let ui = popup;
  if (action === 'Forward') {
    fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  } else {
    fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
    await waitFor(() => { if (modal.isConnected) throw new Error('Reader still open'); });
    composeMail(list, true);
    ui = within(within(document.body).getByRole('dialog', { name: 'New letter' }));
    fireEvent.input(await ui.findByRole('textbox', { name: 'Subject' }), { target: { value: 'Trip' } });
  }
  const text = ui.getByRole('textbox', { name: action });
  fireEvent.input(text, { target: { value: 'Check rates' } });
  expect(ui.getByRole('button', { name: /^Permission mode.*Manual/ })).toBeTruthy();
  await plugin.profiles.save({ ...profile, permissionMode: 'yolo' });
  fireEvent.keyDown(text, { key: 'Enter', ctrlKey: true });
  expect(inbox.forward).not.toHaveBeenCalled();
  expect(inbox.compose).not.toHaveBeenCalled();
  expect(ui.getByRole('button', { name: /^Permission mode.*YOLO/ })).toBeTruthy();
  expect(text).toHaveProperty('value', 'Check rates');
  fireEvent.click(ui.getByRole('button', { name: 'Send' }));
  const destination = { kind: 'new_chat', ...defaultMailSetup, profileId: profile.id, permissionMode: 'yolo' };
  const call = action === 'Forward' ? inbox.forward : inbox.compose;
  await waitFor(() => expect(call).toHaveBeenCalledOnce());
  expect(call.mock.calls[0]).toContainEqual(destination);
});

it('remembers the setup for a fresh forward across Reply without applying it to replies', async () => {
  const { plugin, inbox, popup, modal } = await setup(true);
  const reviewer = await plugin.profiles.save({
    name: 'Reviewer', description: '', prompt: 'Check the facts', providerId: 'claude',
    model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'manual',
  });
  const forward = () => fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  forward();
  const model = () => popup.getByRole('button', { name: /^Model:/ });
  const fields = [
    popup.getByRole('textbox', { name: 'Forward' }),
    popup.getByText('Includes 3 messages'),
    model(),
    popup.getByRole('button', { name: /^Permission mode/ }),
    popup.getByRole('button', { name: 'Send and archive' }),
  ];
  for (const [index, field] of fields.slice(1).entries()) {
    expect(fields[index].compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  fireEvent.click(model());
  fireEvent.click(popup.getByRole('option', { name: /^Reviewer/ }));
  await popup.findByRole('option', { name: /^Reviewer/, selected: true });
  expect(popup.getByText('This chat')).toBeTruthy();
  expect(await axe(modal)).toHaveNoViolations();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  fireEvent.click(popup.getByRole('button', { name: /^Permission mode/ }));
  fireEvent.click(popup.getByRole('menuitemradio', { name: /^YOLO/ }));
  fireEvent.click(popup.getByRole('button', { name: 'Reply', pressed: false }));
  expect(popup.getByRole('textbox', { name: 'Reply' })).toBeTruthy();
  expect(popup.queryByRole('button', { name: /^Model:/ })).toBeNull();
  forward();
  expect(model().textContent).toContain('sonnet');
  expect(model().textContent).not.toContain('Reviewer');
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Check rates' } });
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  expect(inbox.forward).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Check rates',
    { kind: 'new_chat', ...defaultMailSetup, profileId: reviewer.id, permissionMode: 'yolo' }, ['a', 'b', 'c']);
});

it('edits a scheduled forward without sending the old setup or losing its quote', async () => {
  const { plugin, list, modal, popup, scheduledPrompts } = await setup(true);
  const reviewer = await plugin.profiles.save({
    name: 'Reviewer', description: '', prompt: '', providerId: 'claude',
    model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'manual',
  });
  const mail = { kind: 'forward', ref: { threadId: 'hotel', messageId: 'a' } } as const;
  scheduledPrompts.list.mockReturnValue([{
    id: 'later', at: testDate({ minutes: 60 }).toISOString(), title: 'Hotel choice',
    message: { sender: { kind: 'user' }, text: 'Check rates' }, mail,
    newSession: { chat: 'quick_chat', profileId: reviewer.id, reasoning: 'low', permissionMode: 'yolo' },
  }]);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  fireEvent.click(list.getByRole('button', { name: 'Schedule' }));
  fireEvent.click(list.getByRole('button', { name: /Hotel choice/ }));
  const edit = within(await within(document.body).findByRole('dialog', { name: 'Hotel choice' }));
  expect(await edit.findByRole('button', { name: 'Send now' })).toBeTruthy();
  fireEvent.click(edit.getByRole('button', { name: /^Model:/ }));
  expect(edit.getByText('This schedule')).toBeTruthy();
  fireEvent.click(edit.getByRole('button', { name: /^Reset to / }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(edit.queryByRole('button', { name: 'Send now' })).toBeNull();
  fireEvent.click(edit.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(scheduledPrompts.save).toHaveBeenCalledWith(expect.objectContaining({
    mail, newSession: { chat: 'quick_chat', profileId: reviewer.id, provider: 'claude', permissionMode: 'yolo' },
  }), scheduledPrompts.list()[0]));
});

it.each(['new_chat', 'quick_chat'])('forwards to %s with the eligible placement and retains keyboard focus', async kind => {
  const { inbox, popup } = await setup(true, { withDestinations: true });
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.click(popup.getByRole('button', { name: /^Project / }));
  fireEvent.click(popup.getByRole('menuitemradio', { name: 'Travel / Japan' }));
  expect(document.activeElement).toBe(popup.getByRole('button', { name: 'Project Travel / Japan' }));
  if (kind === 'quick_chat') {
    fireEvent.click(popup.getByRole('button', { name: 'To New chat' }));
    fireEvent.click(popup.getByRole('button', { name: 'Quick Chat' }));
  }
  const place = kind === 'quick_chat' ? 'Travel' : 'Travel / Japan';
  fireEvent.click(popup.getByRole('button', { name: 'Project ' + place }));
  const selected = popup.getByRole('menuitemradio', { name: place, checked: true });
  expect(popup.queryAllByRole('menuitemradio', { name: 'Travel / Japan' })).toHaveLength(kind === 'quick_chat' ? 0 : 1);
  fireEvent.click(selected);
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Check prices' } });
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  expect(inbox.forward).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Check prices',
    { kind, ...defaultMailSetup, projectId: 'travel', ...(kind === 'new_chat' && { taskFolderPath: 'Japan' }) }, ['a', 'b', 'c']);
});

it('searches by task and warns before composing to an archived chat', async () => {
  const { list, popup, modal, inbox } = await setup(false, { withDestinations: true });
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  composeMail(list, false);
  const sheet = await within(document.body).findByRole('dialog', { name: 'New letter' });
  const ui = within(sheet);
  fireEvent.click(await ui.findByRole('button', { name: 'To New chat' }));
  const search = ui.getByRole('combobox', { name: 'Search chats, projects or tasks' });
  expect(document.activeElement).toBe(search);
  fireEvent.input(search, { target: { value: 'Japan' } });
  expect(ui.getByRole('button', { name: /Kyoto budget.*Travel.*Japan.*Archived/ })).toBeTruthy();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(ui.getByText('Sending will restore this archived chat.').closest('.claudian-hidden')).toBeNull();
  fireEvent.input(ui.getByRole('textbox', { name: 'Subject' }), { target: { value: 'Trip' } });
  fireEvent.input(ui.getByRole('textbox', { name: 'Message' }), { target: { value: 'Find hotels' } });
  expect(await axe(sheet)).toHaveNoViolations();
  fireEvent.click(ui.getByRole('button', { name: 'Change send time' }));
  const time = within(await within(document.body).findByRole('dialog', { name: 'Send time' }));
  fireEvent.click(time.getByRole('button', { name: 'Daily' }));
  expect(ui.getByText('Choose an active chat for this schedule.')).toBeTruthy();
  expect(ui.getByRole('button', { name: 'Schedule' })).toHaveProperty('disabled', true);
  fireEvent.click(time.getByRole('button', { name: 'Now' }));
  expect(ui.getByText('Sending will restore this archived chat.')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(inbox.compose).toHaveBeenCalledWith({ kind: 'existing', sessionId: 'older' }, 'Trip', 'Find hotels'));
});

it('says in Sent only when a letter was lost, and allows a follow-up before the chat has answered', async () => {
  const { inbox, threads, list, popup, modal } = await setup(true);
  const message = threads[0].messages[1];
  const thread = { ...threads[0], unread: false, subject: 'My letter', messages: [message] };
  inbox.sent.mockResolvedValue([{ thread, message: { ...message, failed: true } }]);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  openFolder(list, 'Sent');
  await list.findByRole('button', { name: /My letter.*Not delivered/ });
  inbox.sent.mockResolvedValue([{ thread, message }]);
  inbox.subscribe.mock.calls[0][0]();
  await waitFor(() => expect(list.getByRole('button', { name: /My letter/ }).textContent).not.toContain('Not delivered'));
  fireEvent.click(list.getByRole('button', { name: /My letter/ }));
  const reader = within(await within(document.body).findByRole('dialog', { name: 'My letter' }));
  fireEvent.input(await reader.findByRole('textbox'), { target: { value: 'Tomorrow, please.' } });
  expect(reader.queryByRole('button', { name: 'Mark as unread' })).toBeNull();
  fireEvent.click(reader.getByRole('button', { name: 'Send' }));
  expect(inbox.reply).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'b' }, 'Tomorrow, please.');
  // The chat was busy, which mail does not mention.
  await waitFor(() => expect(Notice).toHaveBeenCalledWith('Message sent'));
});

it('updates an open letter when its waiting message is dropped', async () => {
  const { inbox, threads, popup } = await setup(true);
  const message = { ...threads[0].messages[1], id: 'd', at: 4, text: 'Reserve it' };
  const previous = threads[0].messages;
  threads[0] = { ...threads[0], messages: [...previous, message] };
  inbox.subscribe.mock.calls[0][0]();
  await popup.findByText(/^Sent ·/);
  threads[0] = { ...threads[0], messages: [...previous, { ...message, failed: true }] };
  inbox.subscribe.mock.calls[0][0]();
  await waitFor(() => expect(popup.queryByText(/^Sent ·/)).toBeNull(), { timeout: 500 });
  expect(popup.getByText(/^Not delivered ·/)).toBeTruthy();
});

it('keeps a scheduled quote fixed until explicitly updated and never sends the saved version over an edit', async () => {
  const { list, modal, popup, scheduledPrompts } = await setup(true);
  scheduledPrompts.list.mockReturnValue([{
    id: 'later', at: testDate({ minutes: 60 }).toISOString(), title: 'Hotel choice', recipientId: 'trip',
    message: { sender: { kind: 'user' }, text: 'Go ahead' },
    mail: { kind: 'reply', ref: { threadId: 'hotel', messageId: 'a' } },
  }]);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  fireEvent.click(list.getByRole('button', { name: 'Schedule' }));
  fireEvent.click(list.getByRole('button', { name: /Hotel choice/ }));
  const edit = within(await within(document.body).findByRole('dialog', { name: 'Hotel choice' }));
  expect(await edit.findByRole('textbox')).toHaveProperty('value', 'Go ahead');
  expect(edit.getByText('Includes 1 message')).toBeTruthy();
  expect(edit.getByRole('button', { name: 'Send now' })).toBeTruthy();
  fireEvent.click(edit.getByRole('button', { name: /Include latest/ }));
  expect(edit.getByText('Includes 3 messages')).toBeTruthy();
  expect(edit.queryByRole('button', { name: 'Send now' })).toBeNull();
  fireEvent.click(edit.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(scheduledPrompts.save).toHaveBeenCalledWith(expect.objectContaining({
    mail: { kind: 'reply', ref: { threadId: 'hotel', messageId: 'c' } },
  }), scheduledPrompts.list()[0]));
});

it('connects a sent letter to its repeating schedule and back without creating a second task', async () => {
  const { inbox, threads, list, popup, modal, scheduledPrompts } = await setup(true);
  const message = { ...threads[0].messages[1], scheduleId: 'series' };
  const thread = { ...threads[0], unread: false, subject: 'Daily plans', messages: [message] };
  threads[0] = thread;
  inbox.sent.mockResolvedValue([{ thread, message }]);
  scheduledPrompts.list.mockReturnValue([{
    id: 'series', title: 'Daily plans', recipientId: 'trip', at: null, repeat: { days: ['mon'], time: '09:00' },
    message: { sender: { kind: 'user' }, text: 'My plan' }, mail: { kind: 'compose' },
  }]);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  openFolder(list, 'Sent');
  fireEvent.click(await list.findByRole('button', { name: /Daily plans/ }));
  fireEvent.click(await within(document.body).findByRole('button', { name: 'View series' }));
  const editor = within(await within(document.body).findByRole('dialog', { name: 'Scheduled' }));
  expect(await editor.findByRole('button', { name: 'Resume' })).toBeTruthy();
  fireEvent.click(editor.getByRole('button', { name: /Last sent/ }));
  expect(await within(document.body).findByRole('dialog', { name: 'Daily plans' })).toBeTruthy();
  expect(scheduledPrompts.save).not.toHaveBeenCalled();
});

/** Obsidian shows any aria-label or title on hover, so a control whose text already says it must not repeat it. */
function repeatedTooltips(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>('[aria-label], [title]')].filter(el => {
    // The chat's own model and permission controls explain their choices on hover.
    if (el.closest('.claudian-letter-picker')) return false;
    const tooltip = (el.getAttribute('aria-label') ?? el.title).toLocaleLowerCase();
    const words = tooltip.split(/[,·]/).map(part => part.trim()).filter(Boolean);
    return words.some(word => el.textContent.toLocaleLowerCase().includes(word));
  }).map(el => el.outerHTML);
}

it('counts unread threads on the wide Mail control and hides the count once everything is read', async () => {
  const { inbox, threads, list } = await setup(true);
  const mail = list.getByRole('button', { name: 'Mail & Schedule, 1 unread' });
  expect(within(mail).getByText('1')).toBeTruthy();
  expect(mail.hasAttribute('aria-label')).toBe(false);
  inbox.list = async () => ({ threads, unreadCount: 0, unavailableCount: 0 });
  inbox.subscribe.mock.calls[0][0]();
  expect(await list.findByRole('button', { name: 'Mail & Schedule' })).toBe(mail);
  expect(within(mail).queryByText('0')).toBeNull();
  expect(within(mail).queryByText('1')).toBeNull();
  // Leaving Mail leaves only the sidebar's own New button.
  fireEvent.click(mail);
  await waitFor(() => expect(list.queryByRole('button', { name: 'Mail' })).toBeNull());
  expect(list.getAllByRole('button', { name: 'New' })).toHaveLength(1);
});

it.each([true, false])('names a thread from its visible text and marks it unread without hover labels (wide %s)', async wide => {
  const { list, popup, modal } = await setup(wide);
  const row = list.getByRole('button', { name: /Hotel choice/ });
  expect(row.textContent).toContain('Kyoto by train');
  expect(within(row).getByText('Unread')).toBeTruthy();
  const root = row.closest<HTMLElement>('.claudian-inbox-list')!;
  expect(repeatedTooltips(root)).toEqual([]);
  expect(await axe(root)).toHaveNoViolations();
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  expect(repeatedTooltips(modal)).toEqual([]);
  expect(await axe(modal)).toHaveNoViolations();
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  composeMail(list, wide);
  const sheet = await within(document.body).findByRole('dialog', { name: 'New letter' });
  await within(sheet).findByRole('textbox', { name: 'Subject' });
  expect(repeatedTooltips(sheet)).toEqual([]);
});

it('groups mail by day, with the time for recent mail and the date for older mail', async () => {
  const { inbox, threads, list } = await setup(true);
  const day = (offset: number, hours: number) => {
    const date = testDate();
    date.setDate(date.getDate() + offset);
    date.setHours(hours, 5, 0, 0);
    return date;
  };
  const [thread] = threads;
  const at = (id: string, date: Date) => ({ ...thread, id, subject: id, messages: [{ ...thread.messages[2], id, at: date.getTime() }] });
  threads.splice(0, 1, at('Fresh', day(0, 0)), at('Recent', day(-1, 7)), at('Old', day(-9, 7)));
  inbox.subscribe.mock.calls[0][0]();
  await list.findByRole('group', { name: 'Today' });
  const row = (group: string, name: RegExp) => within(list.getByRole('group', { name: group })).getByRole('button', { name }).textContent;
  expect(row('Today', /Fresh/)).toContain('00:05');
  expect(row('Yesterday', /Recent/)).toContain('07:05');
  expect(row('Older', /Old/)).not.toContain('07:05');
  expect(row('Older', /Old/)).toContain(day(-9, 7).toLocaleDateString('en', { month: 'short', day: 'numeric' }));
});

it('shows when a waiting reply goes out in place of when its letter arrived', async () => {
  const { inbox, threads, list, scheduledPrompts, popup, modal } = await setup(true);
  const arrived = testDate();
  arrived.setHours(0, 5, 0, 0);
  threads[0] = { ...threads[0], messages: [{ ...threads[0].messages[2], at: arrived.getTime() }] };
  const sends = testDate();
  sends.setDate(sends.getDate() + 1);
  scheduledPrompts.list.mockReturnValue([{
    id: 'later', at: sends.toISOString(), title: 'Hotel choice', recipientId: 'trip',
    message: { sender: { kind: 'user' }, text: 'Go ahead' },
    mail: { kind: 'reply', ref: { threadId: 'hotel', messageId: 'c' } },
  }]);
  inbox.subscribe.mock.calls[0][0]();
  const row = () => list.getByRole('button', { name: /Hotel choice.*Scheduled.*Tomorrow/ });
  await waitFor(row);
  expect(row().textContent).not.toContain('00:05');
  expect(await axe(row().closest<HTMLElement>('.claudian-inbox-list')!)).toHaveNoViolations();
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  fireEvent.click(row());
  const reader = within(await within(document.body).findByRole('dialog', { name: 'Hotel choice' }));
  expect(await reader.findByRole('textbox')).toHaveProperty('value', '');
  expect(reader.getByRole('button', { name: 'Send' })).toBeTruthy();
  fireEvent.click(reader.getByRole('button', { name: 'Edit scheduled reply' }));
  await waitFor(() => expect(within(document.body).getByRole('textbox')).toHaveProperty('value', 'Go ahead'));
  expect(scheduledPrompts.save).not.toHaveBeenCalled();
});

it.each([true, false])('keeps Sent and Archived in a menu that Escape closes, and names the one shown (wide %s)', async wide => {
  const { list, popup, modal } = await setup(wide);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  const inbox = list.getByRole('button', { name: 'Mail' });
  expect(list.queryByRole('button', { name: 'Sent' })).toBeNull();
  expect(list.queryByRole('button', { name: 'Archived' })).toBeNull();
  fireEvent.click(inbox);
  expect(list.getAllByRole('menuitemradio').map(item => [item.textContent, item.getAttribute('aria-checked')]))
    .toEqual([['Inbox', 'true'], ['Sent', 'false'], ['Archived', 'false']]);
  expect(await axe(inbox.closest<HTMLElement>('.claudian-inbox-list')!)).toHaveNoViolations();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(list.queryByRole('menuitemradio')).toBeNull();
  expect(document.activeElement).toBe(inbox);

  openFolder(list, 'Archived');
  const archived = list.getByRole('button', { name: 'Archived', pressed: true });
  expect(document.activeElement).toBe(archived);
  expect(list.getByText('Nothing archived')).toBeTruthy();
  // Schedule keeps the folder menu available separately from the Mail shortcut.
  fireEvent.click(list.getByRole('button', { name: 'Schedule' }));
  const folders = list.getByRole('button', { name: 'Mail folders', expanded: false });
  fireEvent.click(folders);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(folders);
  openFolder(list, 'Archived', 'Mail folders');
  expect(list.getByText('Nothing archived')).toBeTruthy();

  // From Schedule, one press on Mail returns to the inbox.
  fireEvent.click(list.getByRole('button', { name: 'Schedule' }));
  fireEvent.click(list.getByRole('button', { name: 'Mail' }));
  expect(list.queryByRole('menuitemradio')).toBeNull();
  expect(list.getByRole('button', { name: /Hotel choice/ })).toBeTruthy();
});

it.each([true, false])('starts immediate mail and scheduled tasks from separate buttons (wide %s)', async wide => {
  const { list, popup, modal } = await setup(wide);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  expect(list.getAllByRole('button', { name: 'New' })).toHaveLength(1);
  expect(list.queryByRole('button', { name: 'New scheduled task' })).toBeNull();
  for (const later of [false, true, false]) {
    if (later) {
      fireEvent.click(list.getByRole('button', { name: 'Schedule' }));
      fireEvent.click(list.getByRole('button', { name: 'New scheduled task' }));
    } else composeMail(list, wide);
    const sheet = within(document.body).getByRole('dialog', { name: 'New letter' });
    await within(sheet).findByRole('textbox', { name: 'Message' });
    expect(within(sheet).getByRole('button', { name: later ? /^Send time Tomorrow/ : /^Send time Now$/ })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: later ? 'Schedule' : 'Send' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(sheet.isConnected).toBe(false));
  }
});

it('focuses New when Mail opens in a narrow pane', async () => {
  const { list, popup, modal } = await setup(false);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  const mail = list.getByRole('button', { name: /^Mail & Schedule/ });
  if (mail.getAttribute('aria-expanded') === 'true') fireEvent.click(mail);
  fireEvent.click(mail);
  const create = list.getByRole('button', { name: 'New' });
  expect(document.activeElement).toBe(create);
  expect(create.compareDocumentPosition(list.getByRole('button', { name: 'Mail' }))
    & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('keeps focus on the folder when new mail arrives', async () => {
  const { inbox, threads, list } = await setup(true);
  const folder = list.getByRole('button', { name: 'Mail' });
  folder.focus();
  threads.push({ ...threads[0], id: 'next', subject: 'Rail pass' });
  inbox.subscribe.mock.calls[0][0]();
  await list.findByRole('button', { name: /Rail pass/ });
  expect(document.activeElement).toBe(list.getByRole('button', { name: 'Mail' }));
});

it('allows scrolling to the send controls when even the compact forward exceeds the sheet', async () => {
  const { popup, modal } = await setup(true);
  const style = document.head.createEl('style', { text: readFileSync('src/style/components/inbox.css', 'utf8') });
  onTestFinished(() => style.remove());
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Line of text\n'.repeat(12) } });
  fireEvent.click(popup.getByText('Includes 3 messages'));
  await popup.findByRole('list');
  expect(popup.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', false);
  expect(getComputedStyle(modal).overflowY).toBe('auto');
});

it.each(['Reply', 'Forward'])('keeps included messages open while editing a %s and collapses them on Escape', async mode => {
  const { popup, modal } = await setup(true);
  if (mode === 'Forward') fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  const summary = popup.getByText('Includes 3 messages');
  const preview = summary.closest('details')!;
  fireEvent.click(summary);
  const list = await within(preview).findByRole('list');
  expect(within(list).getByText('Pick a station.')).toBeTruthy();
  const text = popup.getByRole('textbox');
  fireEvent.pointerDown(text);
  text.focus();
  fireEvent.input(text, { target: { value: 'Compare prices' } });
  expect(preview.open).toBe(true);
  expect(document.activeElement).toBe(text);
  expect(await axe(modal)).toHaveNoViolations();
  list.focus();
  fireEvent.keyDown(list, { key: 'Escape' });
  expect(preview.open).toBe(false);
  expect(document.activeElement).toBe(summary);
  expect(text).toHaveProperty('value', 'Compare prices');
  expect(modal.isConnected).toBe(true);
});

it('says when a reply goes out, and refuses a time that has passed before it is sent', async () => {
  const { popup } = await setup(true);
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Granvia' } });
  expect(popup.queryByText(/^Sends in/)).toBeNull();
  fireEvent.click(popup.getByRole('button', { name: /Now/ }));
  const picker = within(popup.getByRole('dialog', { name: 'Send time' }));
  fireEvent.click(picker.getByRole('button', { name: 'Later' }));
  expect(popup.getByText(/^Sends in \d+ \w+$/)).toBeTruthy();
  expect(popup.getByRole('button', { name: 'Schedule' })).toHaveProperty('disabled', false);
  fireEvent.click(picker.getAllByRole('button', { name: /, / })[0]);
  fireEvent.change(picker.getByLabelText('Time'), { target: { value: '00:00' } });
  expect(popup.getByRole('alert').textContent).toBe('This time has already passed.');
  expect(popup.getByRole('button', { name: 'Schedule' })).toHaveProperty('disabled', true);
  fireEvent.click(picker.getByRole('button', { name: 'Now' }));
  expect(popup.getByRole('alert').textContent).toBe('');
  expect(popup.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', false);
});

it('pages Sent letters and keeps the selected page on refresh', async () => {
  const { inbox, threads, list, popup, modal } = await setup(true);
  const message = threads[0].messages[1];
  inbox.sent.mockResolvedValue(Array.from({ length: 101 }, (_, index) => ({
    thread: { ...threads[0], id: String(index), subject: 'Letter ' + index, messages: [message] }, message,
  })));
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  openFolder(list, 'Sent');
  await list.findByText('Letter 0');
  expect(list.queryByText('Letter 100')).toBeNull();
  fireEvent.click(list.getByRole('button', { name: /Load more/ }));
  expect(list.getByText('Letter 100')).toBeTruthy();
  inbox.subscribe.mock.calls[0][0]();
  await waitFor(() => expect(inbox.sent).toHaveBeenCalledTimes(2));
  expect(await list.findByText('Letter 100')).toBeTruthy();
});

it('uses chat Markdown safeguards for Mail from either author', async () => {
  const { inbox, threads } = await setup(true);
  const original = threads[0];
  const bodies = ['<client-name>\n\n```dataviewjs\nplain text\n```', '```claudian-widget\nplain text\n```'];
  vi.mocked(MarkdownRenderer.render).mockClear();
  threads[0] = { ...original, messages: [...original.messages, ...bodies.map((text, i) => ({
    ...original.messages[i], id: 'extra' + i, text,
  }))] };
  inbox.subscribe.mock.calls[0][0]();
  await waitFor(() => expect(MarkdownRenderer.render).toHaveBeenCalledTimes(2));
  const rendered = vi.mocked(MarkdownRenderer.render).mock.calls.map(([, text]) => text);
  expect(rendered[0]).not.toContain('<client-name>');
  for (const block of rendered) {
    expect(block).toContain('plain text');
    expect(block).not.toMatch(/```(dataviewjs|claudian-widget)/);
  }
});

it('does not extend the forward preview when a reply reaches handoff and the reader refreshes', async () => {
  const { inbox, popup, threads } = await setup(true);
  const waiting = new Set(['b']);
  vi.spyOn(inbox, 'quote').mockImplementation((thread, id) => inboxHistoryThrough(thread, id, waiting));
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Review' } });
  waiting.clear();
  const [thread] = threads;
  threads[0] = { ...thread, messages: [...thread.messages, { ...thread.messages[2], id: 'd', text: 'Update' }] };
  inbox.subscribe.mock.calls[0][0]();
  await popup.findByText('Update');
  fireEvent.click(popup.getByRole('button', { name: 'Send' }));
  expect(inbox.forward).toHaveBeenCalledWith({ threadId: 'hotel', messageId: 'c' }, 'Review', { kind: 'new_chat', ...defaultMailSetup }, ['a', 'c']);
});

it('disables forwarding when the selected message was not delivered', async () => {
  const { popup, threads, inbox } = await setup(true);
  const [thread] = threads;
  threads[0] = { ...thread, messages: [...thread.messages, { ...thread.messages[1], id: 'failed', failed: true }] };
  inbox.subscribe.mock.calls[0][0]();
  await popup.findByText(/^Not delivered/);
  fireEvent.click(popup.getByRole('button', { name: 'Forward', pressed: false }));
  fireEvent.input(popup.getByRole('textbox'), { target: { value: 'Review' } });
  expect(popup.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true);
});

it('keeps delivered Mail readable when the device mailbox cannot supply a quote', async () => {
  const { modal, popup } = await setup(true, { unreadable: true });
  expect(modal.isConnected).toBe(true);
  expect(popup.getByRole('alert')).toBeTruthy();
  expect(popup.queryByRole('button', { name: 'Send' })).toBeNull();
  const retry = popup.getByRole('button', { name: 'Retry' });
  retry.focus();
  fireEvent.click(retry);
  expect(document.activeElement).toBe(popup.getByRole('button', { name: 'Retry' }));
});

it('opens an image preview in Mail and closes only the preview on Escape', async () => {
  const { modal, popup, inbox, threads } = await setup(true);
  const original = threads[0];
  vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _text, element) => {
    element.createEl('img', { attr: { alt: 'Map', src: 'map.png' } });
  });
  threads[0] = { ...original, messages: [...original.messages, { ...original.messages[0], id: 'map', text: '![Map](map.png)' }] };
  inbox.subscribe.mock.calls[0][0]();
  const trigger = await popup.findByRole('button', { name: 'Preview Map' });
  trigger.focus();
  fireEvent.click(trigger);
  const preview = within(document.body).getByRole('dialog', { name: 'Image preview: Map' });
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(preview.isConnected).toBe(false);
  expect(modal.isConnected).toBe(true);
  expect(document.activeElement).toBe(trigger);
});

it('opens a rendered wikilink in the vault from Mail', async () => {
  const { app, popup } = await setup(true);
  const link = popup.getByText('Choose a hotel.').createEl('a', {
    cls: 'internal-link', attr: { 'data-href': 'Itinerary.md' }, text: 'Itinerary',
  });
  expect(fireEvent.click(link)).toBe(false);
  expect(app.workspace.openLinkText).toHaveBeenCalledWith('Itinerary.md', '', expect.anything());
});

it.each([
  { wide: true, later: true }, { wide: true, later: false }, { wide: false, later: false },
])('retains the delivery time when switching entry points (wide $wide, scheduled $later)', async ({ wide, later }) => {
  const { list, popup, modal, inbox, scheduledPrompts } = await setup(wide);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  const open = (schedule: boolean) => {
    if (schedule) {
      fireEvent.click(list.getByRole('button', { name: 'Schedule' }));
      fireEvent.click(list.getByRole('button', { name: 'New scheduled task' }));
    } else {
      if (later) fireEvent.click(list.getByRole('button', { name: 'Mail' }));
      composeMail(list, wide);
    }
    return within(document.body).getByRole('dialog', { name: 'New letter' });
  };
  const sheet = open(later);
  const ui = within(sheet);
  const time = later ? /^Send time Tomorrow/ : /^Send time Now/;
  await ui.findByRole('button', { name: time });
  fireEvent.input(ui.getByRole('textbox', { name: 'Subject' }), { target: { value: 'Trip' } });
  fireEvent.input(ui.getByRole('textbox', { name: 'Message' }), { target: { value: 'Find hotels' } });
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(sheet.isConnected).toBe(false));
  const reopened = within(open(!later));
  const input = await reopened.findByRole('textbox', { name: 'Message' });
  expect(input).toHaveProperty('value', 'Find hotels');
  expect(reopened.getByRole('button', { name: time })).toBeTruthy();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  await waitFor(() => expect(later ? scheduledPrompts.save : inbox.compose).toHaveBeenCalledOnce());
  expect(later ? inbox.compose : scheduledPrompts.save).not.toHaveBeenCalled();
});

it('shortcut does not submit a hidden save for stale scheduled replies', async () => {
  const { list, modal, popup, scheduledPrompts } = await setup(true);
  scheduledPrompts.list.mockReturnValue([{
    id: 'later', at: testDate({ minutes: 60 }).toISOString(), title: 'Hotel choice', recipientId: 'trip',
    message: { sender: { kind: 'user' }, text: 'Go ahead' },
    mail: { kind: 'reply', ref: { threadId: 'hotel', messageId: 'a' } },
  }]);
  fireEvent.click(popup.getByRole('button', { name: 'Mark as unread' }));
  await waitFor(() => expect(modal.isConnected).toBe(false));
  fireEvent.click(list.getByRole('button', { name: 'Schedule' }));
  fireEvent.click(list.getByRole('button', { name: /Hotel choice/ }));
  const edit = within(await within(document.body).findByRole('dialog', { name: 'Hotel choice' }));
  expect(await edit.findByRole('textbox')).toHaveProperty('value', 'Go ahead');
  expect(edit.getByText('Includes 1 message')).toBeTruthy();
  expect(edit.getByRole('button', { name: 'Send now' })).toBeTruthy();
  const [old] = scheduledPrompts.list();
  scheduledPrompts.list.mockReturnValue([{ ...old, message: { ...old.message, text: 'Hold off' } }]);
  expect(edit.queryByRole('button', { name: 'Save' })).toBeNull();
  fireEvent.keyDown(edit.getByRole('textbox'), { key: 'Enter', ctrlKey: true });
  expect(scheduledPrompts.save).not.toHaveBeenCalled();
});
