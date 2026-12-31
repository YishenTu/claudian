/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Component, Notice } from 'obsidian';

import type { ChatMessage, Conversation, ToolCallInfo } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { ChatState } from '@/features/chat/state/ChatState';
import { ToolCallStream } from '@/features/chat/turns/ToolCallStream';
import { setLocale } from '@/i18n/i18n';

// Shapes follow a captured DeepSeek round trip (.context/local/e2e-deepseek), trimmed to three rows.
const CALLER = 'conv-1791947029595-tl6xjrbsd';
const RECIPIENT = 'conv-1791946999103-cb11o0a4z';
const listResult = (extra: Record<string, unknown> = {}) => JSON.stringify({
  sessions: [
    { sessionId: CALLER, title: 'list the recent sessions, send a test msg to the l...', provider: 'deepseek', status: 'running', active: true, self: true },
    { sessionId: RECIPIENT, title: 'hi', provider: 'deepseek', status: 'idle', active: false, archived: true },
    { sessionId: 'conv-1791775526480-y16u643yx', title: 'Fact-check four pipeline target clinical data c...', provider: 'claude', status: 'awaiting-user', active: false },
  ],
  truncated: true,
  ...extra,
});
const MESSAGE = 'Test message from another Claudian session.\nNo reply needed — this is just a delivery check.';

function setup(known: readonly string[] = [CALLER, RECIPIENT]) {
  document.body.replaceChildren();
  vi.mocked(Notice).mockClear();
  const messagesEl = document.body.createDiv();
  const openConversation = vi.fn(async (_id: string) => undefined);
  const records = new Map(known.map(id => [id, { id, providerId: 'deepseek', title: id } as Conversation]));
  const loaded: string[][] = [];
  const host = {
    app: {}, settings: {},
    ensureConversationMetadataLoaded: async (ids: readonly string[]) => { loaded.push([...ids]); },
    getConversationMetadata: (id: string) => records.get(id) ?? null,
    getConversationSummary: (id: string) => records.get(id) ?? null,
  };
  const renderer = new MessageRenderer(host as never, new Component(), messagesEl,
    undefined, undefined, undefined, undefined, openConversation);
  return { messagesEl, renderer, openConversation, loaded, records };
}

const assistant = (toolCalls: ToolCallInfo[]): ChatMessage => ({
  id: 'response', role: 'assistant', content: '', timestamp: testDate().getTime(), toolCalls,
});

function expand(container: HTMLElement, name: RegExp): HTMLElement {
  const header = within(container).getByRole('button', { name });
  fireEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  return header.closest<HTMLElement>('.claudian-tool-call')!;
}

it('displays the registered task folder, artifact files and backlink notes without raw context JSON', () => {
  const h = setup();
  try {
    h.renderer.renderMessages([assistant([
      { id: 'get', name: 'claudian_context', input: { action: 'get' }, status: 'completed',
        result: JSON.stringify({ title: 'Travel', folderPath: 'Trip', role: 'orchestrator', orchestratorId: CALLER }) },
      { id: 'artifacts', name: 'claudian_context', input: { action: 'artifacts' }, status: 'completed',
        result: JSON.stringify({ folderPath: 'Trip', files: ['Trip/Map.html'], backlinks: ['Today.md'] }) },
    ])], () => '');
    const overview = expand(h.messagesEl, /Chat context/);
    expect(within(overview).getByText('Travel')).toBeTruthy();
    expect(within(overview).getByText('Trip')).toBeTruthy();
    expect(overview.textContent).not.toContain(CALLER);
    const artifacts = expand(h.messagesEl, /List artifacts/);
    expect(within(artifacts).getByText('Trip/Map.html')).toBeTruthy();
    expect(within(artifacts).getByText('Backlinks')).toBeTruthy();
    expect(within(artifacts).getByText('Today.md')).toBeTruthy();
  } finally { h.renderer.dispose(); }
});

it.each([false, true])('opens saved participant links and reports incomplete results when incomplete is %s', async incomplete => {
  const h = setup();
  try {
    h.renderer.renderMessages([assistant([
      { id: 'create', name: 'claudian_context', input: { action: 'create_task', name: 'Travel' }, status: 'completed',
        result: JSON.stringify({ folderPath: 'Claudian/Tasks/Travel' }) },
      { id: 'set', name: 'claudian_context', input: { action: 'set_folder', path: 'Trip' }, status: 'completed',
        result: JSON.stringify({ folderPath: 'Trip' }) },
      { id: 'read', name: 'claudian_context', input: { action: 'participants' }, status: 'completed',
        result: JSON.stringify({ ...(incomplete && { incomplete }), participants: [
          { sessionId: CALLER, title: 'Plan', role: 'orchestrator', self: true },
          { sessionId: RECIPIENT, title: 'Check prices', role: 'worker', parentSessionId: CALLER },
        ] }) },
    ])], () => '');
    expect(within(h.messagesEl).getByRole('button', { name: /Create task folder/ }).textContent).toContain('Travel');
    expect(within(h.messagesEl).getByRole('button', { name: /Set task folder/ }).textContent).toContain('Trip');
    const card = expand(h.messagesEl, /List participants/);
    expect(Boolean(within(card).queryByText('Some participants may be missing.'))).toBe(incomplete);
    expect(within(card).getByText('Orchestrator')).toBeTruthy();
    expect(within(card).getByText('Worker')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Plan' })).toBeNull();
    expect((await axe(h.messagesEl)).violations).toEqual([]);
    fireEvent.click(within(card).getByRole('button', { name: 'Check prices' }));
    await waitFor(() => expect(h.openConversation).toHaveBeenCalledWith(RECIPIENT));
  } finally { h.renderer.dispose(); }
});

it('replays a destination listing with status badges, self marker and session links', async () => {
  const h = setup();
  try {
    h.renderer.renderMessages([assistant([{
      id: 'list', name: 'claudian_list_destinations', input: { limit: 10 }, status: 'completed', result: listResult(),
    }])], () => '');
    const card = expand(h.messagesEl, /List destinations/);

    const rows = within(card).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    // The caller's own row is marked and is not a link to itself.
    expect(within(rows[0]).getByText('This session')).toBeTruthy();
    expect(within(rows[0]).queryByRole('button')).toBeNull();
    // Rows show only the title; provider and status stay in the tooltip and the agent's result.
    for (const row of rows.slice(1)) expect(row.textContent).not.toMatch(/Running|Awaiting input|This session|DeepSeek Harness|Claude Code/);
    expect(within(card).getByText('More sessions not shown')).toBeTruthy();

    expect(within(rows[1]).getByText('Archived')).toBeTruthy();
    const link = within(rows[1]).getByRole('button', { name: 'hi' });
    expect(link.getAttribute('type')).toBe('button');
    // List rows carry no hover labels: no tooltip on the link, the row, or the list.
    expect(card.querySelector('.claudian-session-tool [title], .claudian-session-tool [aria-label]')).toBeNull();
    fireEvent.click(link);
    await waitFor(() => expect(h.openConversation).toHaveBeenCalledWith(RECIPIENT));
    expect((await axe(h.messagesEl)).violations).toEqual([]);
  } finally { h.renderer.dispose(); }
});

it('notes the provider catalog without listing it, and tolerates listings without the newer row fields', () => {
  const h = setup();
  try {
    const legacy = JSON.stringify({
      sessions: [{ sessionId: RECIPIENT, title: 'hi', provider: 'deepseek' }],
      providers: [{ provider: 'claude', default: true, models: [
        { id: 'claude-sonnet-4-5', default: true, reasoning: { options: ['low', 'high'], default: 'high' } },
        { id: 'claude-haiku-4-5' },
      ] }],
    });
    h.renderer.renderMessages([assistant([{
      id: 'list', name: 'claudian_list_destinations', input: { includeProviders: true }, status: 'completed', result: legacy,
    }])], () => '');
    const card = expand(h.messagesEl, /List destinations/);
    expect(within(card).getByRole('button', { name: 'hi' })).toBeTruthy();
    expect(within(card).queryByText(/This session|Running|Awaiting input|not shown/)).toBeNull();
    // The agent receives the catalog; the user sees only that it was included.
    expect(within(card).getByText('Included available providers and models')).toBeTruthy();
    expect(within(card).queryByText(/claude-sonnet-4-5|Claude Code|Reasoning/)).toBeNull();
    expect(within(card).queryByRole('list', { name: 'Providers' })).toBeNull();
  } finally { h.renderer.dispose(); }
});

it.each([
  ['claudian_context', { action: 'rename', title: 'New name' }, /Rename chat/],
  ['claudian_list_destinations', { limit: 10 }, /List destinations/],
  ['claudian_send_message', { sessionId: RECIPIENT, text: MESSAGE }, /Message session/],
])('shows the error text of a failed %s call', (name, input, header) => {
  const h = setup();
  const error = 'Session tools are only available in Claudian main chat sessions with the default tool policy.';
  try {
    h.renderer.renderMessages([assistant([{ id: 'failed', name, input, status: 'error', result: error }])], () => '');
    const card = expand(h.messagesEl, header);
    expect(within(card).getByText(error)).toBeTruthy();
    expect(within(card).queryByRole('listitem')).toBeNull();
  } finally { h.renderer.dispose(); }
});

it.each([
  ['an existing session', { sessionId: RECIPIENT }, 'hi'],
  ['a legacy creation', {}, 'New session'],
] as const)('streams a send card for %s with the requested model and message', async (_kind, target, label) => {
  const h = setup();
  const state = new ChatState();
  const stream = new ToolCallStream({
    state, plugin: { app: {}, settings: {} } as never,
    indicator: { show: () => undefined }, getMessagesEl: () => h.messagesEl,
  });
  const message = assistant([]);
  const contentEl = h.renderer.addMessage(message).createDiv();
  state.currentContentEl = contentEl;
  try {
    stream.use({ type: 'tool_use', id: 'send', name: 'claudian_send_message', input: {
      ...target, text: MESSAGE, model: 'deepseek-pro', reasoning: 'low',
    } }, message);
    stream.flush();
    stream.complete({ type: 'tool_result', id: 'send', content: JSON.stringify({
      sessionId: RECIPIENT, title: 'hi', provider: 'deepseek', status: 'queued',
    }) }, message);

    const card = expand(h.messagesEl, /Message session/);
    // Delivery state and provider are not shown; the model string already names the provider.
    expect(within(card).queryByText(/Queued|Started|Delivery|DeepSeek Harness/)).toBeNull();
    expect(within(card).getByText('deepseek-pro')).toBeTruthy();
    expect(within(card).getByText('low')).toBeTruthy();
    // The full message keeps its line break as plain text.
    expect(within(card).getByText((_, el) => el?.textContent === MESSAGE && el.children.length === 0)).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: label }));
    await waitFor(() => expect(h.openConversation).toHaveBeenCalledWith(RECIPIENT));
    expect((await axe(h.messagesEl)).violations).toEqual([]);
  } finally { stream.cancelAll(); h.renderer.dispose(); }
});

it('shows when a scheduled message will be sent', () => {
  const h = setup();
  const at = testDate({ days: 1 });
  try {
    h.renderer.renderMessages([assistant([{
      id: 'later', name: 'claudian_send_message', status: 'completed', input: { sessionId: RECIPIENT, text: MESSAGE, at: 'as the agent wrote it' },
      result: JSON.stringify({ sessionId: RECIPIENT, title: 'hi', provider: 'deepseek', status: 'scheduled', at: at.toISOString() }),
    }])], () => '');
    const card = expand(h.messagesEl, /Message session/);
    expect(within(card).getByRole('button', { name: 'hi' })).toBeTruthy();
    expect(within(card).getByText('Send at').nextElementSibling?.textContent)
      .toBe(at.toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }));
  } finally { h.renderer.dispose(); }
});

it('shows mail an agent sends, lists and reads without raw JSON', async () => {
  const h = setup();
  const call = (id: string, input: Record<string, unknown>, result: object): ToolCallInfo =>
    ({ id, name: 'claudian_inbox', status: 'completed', input, result: JSON.stringify(result) });
  const thread = { threadId: 'thread', subject: 'Hotel choice' };
  const at = testDate().getTime();
  try {
    h.renderer.renderMessages([assistant([
      call('send', { action: 'send', subject: 'Hotel choice', text: 'Both have rooms.' }, { threadId: 'thread', messageId: 'a' }),
      call('list', { action: 'list' }, { threads: [{ ...thread, messageCount: 2, lastMessageAt: at, lastAuthor: 'user', preview: 'Closer' }] }),
      call('read', { action: 'read', threadId: 'thread' }, { ...thread, messages: [
        { messageId: 'a', author: 'agent', at, text: 'Both have rooms.' }, { messageId: 'b', author: 'user', at, text: 'Closer, please.' },
      ] }),
    ])], () => '');
    const sent = expand(h.messagesEl, /Send to inbox/);
    expect(within(sent).getByText('Hotel choice')).toBeTruthy();
    expect(within(sent).getByText('Both have rooms.')).toBeTruthy();
    expect(within(expand(h.messagesEl, /Check inbox/)).getByText('Hotel choice')).toBeTruthy();
    expect(within(expand(h.messagesEl, /Read inbox thread/)).getByText('Closer, please.')).toBeTruthy();
    expect(h.messagesEl.textContent).not.toContain('"threadId"');
    expect((await axe(h.messagesEl)).violations).toEqual([]);
  } finally { h.renderer.dispose(); }
});

it('shows a managed task as it is now, whether it starts or continues a session', async () => {
  const h = setup();
  h.records.set(RECIPIENT, { id: RECIPIENT, providerId: 'deepseek', title: 'hi' } as Conversation);
  const at = testDate({ days: 1 });
  const task = { taskId: 'task', title: 'Morning digest', text: MESSAGE, at: at.toISOString() };
  const call = (id: string, input: Record<string, unknown>, result: object): ToolCallInfo =>
    ({ id, name: 'claudian_schedule', status: 'completed', input: { action: input.taskId ? 'update' : 'create', ...input }, result: JSON.stringify(result) });
  try {
    h.renderer.renderMessages([assistant([
      call('new', { title: 'Morning digest', text: MESSAGE, at: 'as the agent wrote it', profile: 'reviewer' }, { ...task, state: 'active', profile: 'Reviewer' }),
      call('repeat', { taskId: 'task', repeatDays: 'mon,wed', permissionMode: 'yolo' }, { ...task, state: 'active', repeatDays: 'mon,wed', model: 'sonnet', permissionMode: 'yolo' }),
      call('interval', { taskId: 'task', repeatMinutes: 360 }, { ...task, state: 'active', repeatMinutes: 360, sessionId: RECIPIENT }),
      call('change', { taskId: 'task', state: 'paused' }, { ...task, state: 'paused', repeatDays: 'mon', sessionId: RECIPIENT }),
      call('delete', { taskId: 'task', action: 'delete' }, { taskId: 'task', title: 'Morning digest', state: 'deleted' }),
    ])], () => '');
    const value = (card: HTMLElement, label: string) => within(card).getByText(label).nextElementSibling?.textContent;
    const created = expand(h.messagesEl, /Schedule task/);
    expect(value(created, 'Title')).toBe('Morning digest');
    expect(value(created, 'Recipient')).toBe('New session');
    expect(value(created, 'Send at')).toBe(at.toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }));
    expect(value(created, 'Profile')).toBe('Reviewer');
    const [repeating, interval, paused] = within(h.messagesEl).getAllByRole('button', { name: /Update task/ }).map(header => {
      fireEvent.click(header);
      return header.closest<HTMLElement>('.claudian-tool-call')!;
    });
    expect(value(repeating, 'Repeat')).toBe('Mon and Wed');
    expect(value(interval, 'Repeat')).toBe('Every 6 hours');
    expect(value(repeating, 'Permission mode')).toBe('yolo');
    expect(value(paused, 'Send at')).toBe('Paused');
    expect(within(paused).getByRole('button', { name: 'hi' })).toBeTruthy();
    const deleted = expand(h.messagesEl, /Delete task/);
    expect(value(deleted, 'Title')).toBe('Morning digest');
    expect(within(deleted).queryByText('Recipient')).toBeNull();
    expect((await axe(h.messagesEl)).violations).toEqual([]);
  } finally { h.renderer.dispose(); }
});

it('writes when a task runs in the language of the card', () => {
  const h = setup();
  const at = testDate({ days: 1 });
  setLocale('de');
  try {
    h.renderer.renderMessages([assistant([{
      id: 'list', name: 'claudian_schedule', status: 'completed', input: { action: 'list' },
      result: JSON.stringify({ tasks: [{ taskId: 'a', title: 'Digest', state: 'active', at: at.toISOString() }] }),
    }])], () => '');
    fireEvent.click(h.messagesEl.querySelector('.claudian-tool-header')!);
    expect(within(h.messagesEl).getByRole('listitem').lastElementChild?.textContent)
      .toBe(at.toLocaleString('de', { dateStyle: 'medium', timeStyle: 'short' }));
  } finally {
    setLocale('en');
    h.renderer.dispose();
  }
});

it('lists tasks with their next run, or as paused', () => {
  const h = setup();
  const at = testDate({ days: 1 });
  const list = (id: string, tasks: object[]): ToolCallInfo =>
    ({ id, name: 'claudian_list_tasks', status: 'completed', input: {}, result: JSON.stringify({ tasks }) });
  try {
    h.renderer.renderMessages([assistant([list('list', [
      { taskId: 'a', title: 'Digest', state: 'active', at: at.toISOString() }, { taskId: 'b', title: 'Backup', state: 'paused', at: at.toISOString() },
    ])])], () => '');
    const card = expand(h.messagesEl, /List tasks/);
    expect(within(card).getAllByRole('listitem').map(row => [...row.children].map(part => part.textContent)))
      .toEqual([['Digest', at.toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })], ['Backup', 'Paused']]);
  } finally { h.renderer.dispose(); }
});

it('names the recipient by its current title when an older send result lacks one, and by id when unknown', () => {
  const h = setup();
  h.records.set(RECIPIENT, { id: RECIPIENT, providerId: 'deepseek', title: 'hi' } as Conversation);
  try {
    h.renderer.renderMessages([assistant([
      {
        id: 'send', name: 'claudian_send_message', input: { sessionId: RECIPIENT, text: 'Hello' }, status: 'completed',
        result: JSON.stringify({ sessionId: RECIPIENT, status: 'started' }),
      },
      {
        id: 'send-gone', name: 'claudian_send_message', input: { sessionId: 'conv-gone', text: 'Hello' }, status: 'completed',
        result: JSON.stringify({ sessionId: 'conv-gone', status: 'started' }),
      },
    ])], () => '');
    const [card, goneCard] = within(h.messagesEl).getAllByRole('button', { name: /Message session/ }).map(header => {
      fireEvent.click(header);
      return header.closest<HTMLElement>('.claudian-tool-call')!;
    });
    // A message that started immediately needs no delivery line.
    expect(within(card).queryByText(/Started|Delivery/)).toBeNull();
    expect(within(card).getByRole('button', { name: 'hi' })).toBeTruthy();
    expect(within(card).queryByText(RECIPIENT)).toBeNull();
    expect(within(goneCard).getByRole('button', { name: 'conv-gone' })).toBeTruthy();
  } finally { h.renderer.dispose(); }
});

it('labels a recipient the send created as a new session, not by its placeholder title', async () => {
  const h = setup();
  try {
    h.renderer.renderMessages([assistant([{
      id: 'send-new', name: 'claudian_send_message', status: 'completed',
      input: { text: MESSAGE, provider: 'deepseek', model: 'deepseek:deepseek-official/deepseek-flash' },
      result: JSON.stringify({ sessionId: RECIPIENT, title: 'Oct 14, 11:33 AM', provider: 'deepseek', status: 'started' }),
    }])], () => '');
    const card = expand(h.messagesEl, /Message session/);
    expect(within(card).queryByText('Oct 14, 11:33 AM')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(h.openConversation).toHaveBeenCalledWith(RECIPIENT));
    expect(within(card).getByText('deepseek:deepseek-official/deepseek-flash')).toBeTruthy();
  } finally { h.renderer.dispose(); }
});

it('reports a session that no longer exists instead of opening it', async () => {
  const h = setup([CALLER]);
  try {
    h.renderer.renderMessages([assistant([{
      id: 'list', name: 'claudian_list_destinations', input: {}, status: 'completed', result: listResult(),
    }])], () => '');
    const card = expand(h.messagesEl, /List destinations/);
    fireEvent.click(within(card).getByRole('button', { name: 'hi' }));
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('That session no longer exists.'));
    // The lookup loads the record before deciding it is gone.
    expect(h.loaded).toEqual([[RECIPIENT]]);
    expect(h.openConversation).not.toHaveBeenCalled();
  } finally { h.renderer.dispose(); }
});

it('shows which session and turns a read returned, not the transcript, and names a pending read by its current title', async () => {
  const h = setup();
  h.records.set(RECIPIENT, { id: RECIPIENT, providerId: 'deepseek', title: 'hi' } as Conversation);
  try {
    h.renderer.renderMessages([assistant([
      {
        id: 'read', name: 'claudian_read_session', input: { sessionId: RECIPIENT, beforeTurn: 6 }, status: 'completed',
        result: JSON.stringify({
          sessionId: RECIPIENT, title: 'hi', provider: 'deepseek', status: 'idle',
          content: '# hi\n\n## T2 user\nsecret prompt', fromTurn: 2, toTurn: 5, totalTurns: 7,
        }),
      },
      { id: 'read-pending', name: 'claudian_read_session', input: { sessionId: RECIPIENT }, status: 'running' },
      {
        id: 'read-empty', name: 'claudian_read_session', input: { sessionId: RECIPIENT }, status: 'completed',
        result: JSON.stringify({ sessionId: RECIPIENT, title: 'hi', provider: 'deepseek', status: 'running', content: '# hi\n', fromTurn: 0, toTurn: 0, totalTurns: 0 }),
      },
    ])], () => '');
    const [card, pending, empty] = within(h.messagesEl).getAllByRole('button', { name: /Read session/ }).map(header => {
      fireEvent.click(header);
      return header.closest<HTMLElement>('.claudian-tool-call')!;
    });
    expect(within(card).getByText('2–5 of 7')).toBeTruthy();
    expect(card.textContent).not.toContain('secret prompt');
    fireEvent.click(within(card).getByRole('button', { name: 'hi' }));
    await waitFor(() => expect(h.openConversation).toHaveBeenCalledWith(RECIPIENT));
    expect(within(pending).getByRole('button', { name: 'hi' })).toBeTruthy();
    expect(within(empty).getByText('None yet')).toBeTruthy();
    expect((await axe(h.messagesEl)).violations).toEqual([]);
  } finally { h.renderer.dispose(); }
});

it('shows how a send was delivered, and names an interrupt without a message as a stop', () => {
  const h = setup();
  const result = (status: string) => JSON.stringify({ sessionId: RECIPIENT, title: 'hi', provider: 'deepseek', status });
  try {
    h.renderer.renderMessages([assistant([
      { id: 'steer', name: 'claudian_send_message', status: 'completed', input: { sessionId: RECIPIENT, text: 'Also check X', mode: 'steer' }, result: result('steered') },
      { id: 'redirect', name: 'claudian_send_message', status: 'completed', input: { sessionId: RECIPIENT, text: 'Do Y instead', mode: 'interrupt' }, result: result('interrupted') },
      { id: 'stop', name: 'claudian_send_message', status: 'completed', input: { sessionId: RECIPIENT, mode: 'interrupt' }, result: result('interrupted') },
      { id: 'queue', name: 'claudian_send_message', status: 'completed', input: { sessionId: RECIPIENT, text: 'Plain' }, result: result('queued') },
    ])], () => '');
    const headers = within(h.messagesEl).getAllByRole('button', { name: /Message session|Stop session/ });
    expect(headers.map(header => header.textContent?.match(/Message session|Stop session/)?.[0])).toEqual(['Message session', 'Message session', 'Stop session', 'Message session']);
    const cards = headers.map(header => { fireEvent.click(header); return header.closest<HTMLElement>('.claudian-tool-call')!; });
    expect(within(cards[0]).getByText('Steer into running turn')).toBeTruthy();
    expect(within(cards[1]).getByText('Interrupt current work')).toBeTruthy();
    expect(within(cards[2]).getByText('Interrupt current work')).toBeTruthy();
    expect(within(cards[2]).queryByText('Message')).toBeNull();
    // A plain send stays as before: no delivery line.
    expect(within(cards[3]).queryByText(/Steer|Interrupt|Mode/)).toBeNull();
  } finally { h.renderer.dispose(); }
});

it.each(['live', 'history'])('renders profile choices and the created session in %s cards', async surface => {
  const h = setup();
  const calls: ToolCallInfo[] = [
    { id: 'profiles', name: 'claudian_list_profiles', input: {}, status: 'completed', result: JSON.stringify({
      profiles: [{ name: 'Reviewer', description: 'Reviews notes' }, { name: 'Writer', unavailable: 'Disabled provider' }],
    }) },
    { id: 'create', name: 'claudian_create_session', input: { profile: 'Reviewer', text: 'Check the note' },
      status: 'completed', result: JSON.stringify({ sessionId: RECIPIENT, title: 'Untitled', provider: 'claude', status: 'started' }) },
  ];
  const state = new ChatState();
  const stream = new ToolCallStream({
    state, plugin: await createChatFeatureHost(),
    indicator: { show: () => undefined }, getMessagesEl: () => h.messagesEl,
  });
  try {
    if (surface === 'history') h.renderer.renderMessages([assistant(calls)], () => '');
    else {
      const message = assistant([]);
      state.currentContentEl = h.renderer.addMessage(message).createDiv();
      for (const { id, name, input, result } of calls) {
        stream.use({ type: 'tool_use', id, name, input }, message);
        stream.flush();
        stream.complete({ type: 'tool_result', id, content: result! }, message);
      }
    }
    const profiles = within(expand(h.messagesEl, /List profiles/)).getAllByRole('listitem');
    expect(profiles[0].textContent).toMatch(/Reviewer.*Reviews notes/);
    expect(profiles[1].textContent).toMatch(/Writer.*Disabled provider/);
    const card = within(expand(h.messagesEl, /Create session/));
    expect(card.getByText('Reviewer')).toBeTruthy();
    expect(card.getByText('Check the note')).toBeTruthy();
    fireEvent.click(card.getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(h.openConversation).toHaveBeenCalledWith(RECIPIENT));
    expect((await axe(h.messagesEl)).violations).toEqual([]);
  } finally { stream.cancelAll(); h.renderer.dispose(); }
});
