/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { holdResponse } from '@test/helpers/ConversationPorts';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { followsGrowth } from '@test/helpers/dom/transcriptGeometry';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { sessionMail } from '@test/helpers/features/chat/sessionMail';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { createHarness, releaseSideChatHarnesses } from '@test/helpers/features/chat/SideChatDOMHarness';
import { testDate } from '@test/helpers/testClock';
import { createEvent, fireEvent, getByRole, queryByRole, waitFor } from '@testing-library/dom';
import { App, Component, TFile } from 'obsidian';

import type { ChatMessage, Conversation } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { destroyTab } from '@/features/chat/tabs/TabLifecycle';
import { createTabRuntime } from '@/features/chat/tabs/TabRuntimeFactory';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

let tab: AssembledTabRuntime;
let plugin: ChatFeatureHost;
let harness: Awaited<ReturnType<typeof createHarness>>;
let releaseResponse: () => Promise<void>;

beforeEach(async () => {
  harness = await createHarness();
  const app = new App();
  Object.assign(app.vault.adapter, { basePath: '/vault' });
  const conversation = {
    id: 'conversation-1', providerId: 'claude', selectedModel: 'claude-sonnet-4-5',
    sessionId: 'main-session', messages: [],
  } as unknown as Conversation;
  const pool = createSessionRuntimePool(() => plugin);
  plugin = await createChatFeatureHost({
    providerHost: harness.plugin.providerHost, bindSessionTools: harness.plugin.bindSessionTools, projects: harness.plugin.projects, sessionRuntimes: pool, app,
    settings: {
      model: 'claude-sonnet-4-5', permissionMode: 'normal',
      keyboardNavigation: { focusInputKey: 'i', scrollUpKey: 'w', scrollDownKey: 's' },
      providerConfigs: { claude: { enabled: true, visibleModels: ['claude-sonnet-4-5'],
        discoveredModels: [{ value: 'claude-sonnet-4-5', label: 'Sonnet' }] } },
    },
    getActiveEnvironmentVariables: () => '',
    getConversationSummary: () => conversation,
    getConversationMetadata: () => conversation,
    getConversationById: async () => conversation,
    getConversationList: () => [{ ...conversation, messageCount: conversation.messages.length, preview: '' }],
    renameConversation: async () => undefined,
    updateConversation: async () => undefined,
    executionPersistence: {
      registerExecutionBinding: () => {}, releaseExecutionBinding: () => {},
      persistExecutionSnapshot: async () => true, assertConversationExecutionAuthority: async () => {},
      recordConversationActivity: async () => {},
    },
  });
  tab = await createTabRuntime({
    plugin, conversation, component: new Component(),
    containerEl: document.body.createDiv(),
    mentionDataProvider: new VaultMentionDataProvider(app),
    getProviderCatalogConfig: () => null, isRuntimeLive: () => true,
    openConversation: async () => {}, startNewConversation: async () => {},
  });
  await tab.session.runtime.model.hydrate();
  vi.useFakeTimers();
  releaseResponse = holdResponse(tab.session.runtime.turns);
  Object.defineProperties(tab.dom.messagesEl, {
    clientHeight: { configurable: true, value: 500 },
    scrollHeight: { configurable: true, writable: true, value: 1000 },
  });
  tab.dom.messagesEl.scrollTop = 500;
  fireEvent.scroll(tab.dom.messagesEl);
});

afterEach(async () => {
  await destroyTab(tab);
  vi.useRealTimers();
  await releaseSideChatHarnesses();
});

function setScrollHeight(height: number): void {
  Object.defineProperty(tab.dom.messagesEl, 'scrollHeight', { configurable: true, value: height });
}

/** Stands in for the browser layout pass that resizes the transcript's rows after content changes. */
function layout(): void {
  for (const child of Array.from(tab.dom.messagesEl.children)) {
    triggerResize(child, { contentRect: new DOMRectReadOnly(), contentBoxSize: [], borderBoxSize: [], devicePixelContentBoxSize: [] });
  }
}

async function streamText(): Promise<void> {
  tab.state.currentContentEl ??= tab.dom.messagesEl.createDiv();
  await tab.controllers.streamController.handleStreamChunk(
    { type: 'text', content: 'continued' },
    { content: '', role: 'assistant' } as ChatMessage,
  );
}

it('routes Escape through the selected main session for published jobs-only work', async () => {
  await releaseResponse();
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  const native = harness.backend.latest;
  let working = true;
  Object.assign(native, { hasBackgroundWork: () => working });
  native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
  expect(tab.state.isStreaming).toBe(false);
  expect(tab.session.runtime.isWorking).toBe(true);
  expect(tab.session.hasMainBackgroundWork).toBe(true);
  const input = getByRole(tab.dom.inputComposerEl, 'textbox');
  expect(tab.controllers.sideChatController.destination).toBe('main');
  expect(tab.ui.composerDropdown.isVisible()).toBe(false);
  // A previous consumer can mark Escape handled without stopping propagation.
  const consumeEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') event.preventDefault(); };
  window.addEventListener('keydown', consumeEscape, true);
  try {
    fireEvent.keyDown(input, { key: 'Escape' });
  } finally {
    window.removeEventListener('keydown', consumeEscape, true);
  }
  expect(native.cancelCalls).toBe(0);
  expect(tab.session.hasMainBackgroundWork).toBe(true);
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(native.cancelCalls).toBe(1);
  working = false;
  native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(native.cancelCalls).toBe(1);
});

it('shows a composer Stop button only while the selected work can be stopped', async () => {
  // The fixture holds a reply in flight, which Stop can end.
  const stop = getByRole(tab.dom.inputComposerEl, 'button', { name: 'Stop', hidden: true });
  expect(stop.hidden).toBe(false);
  await releaseResponse();
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  expect(stop.hidden).toBe(true);
  const native = harness.backend.latest;
  let working = true;
  Object.assign(native, { hasBackgroundWork: () => working });
  native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
  expect(stop.hidden).toBe(false);
  vi.useRealTimers(); // axe schedules its own timers.
  expect((await axe(stop)).violations).toEqual([]);

  fireEvent.click(stop);
  expect(native.cancelCalls).toBe(1);

  working = false;
  native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
  expect(stop.hidden).toBe(true);
});

it('stays in step with the turn across repeated sends and Stops, including double clicks', async () => {
  await releaseResponse();
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  vi.useRealTimers();
  const composer = tab.dom.inputComposerEl;
  const input = getByRole(composer, 'textbox');
  const stopShown = () => queryByRole(composer, 'button', { name: 'Stop' });
  const requests = () => harness.backend.sessions.flatMap(session => session.requests);
  const cancels = () => harness.backend.sessions.reduce((sum, session) => sum + session.cancelCalls, 0);
  expect(stopShown()).toBeNull();

  for (let round = 1; round <= 10; round += 1) {
    tab.dom.inputEl.value = `Prompt ${round}`;
    const reached = harness.backend.nextRequest(() => true);
    fireEvent.keyDown(input, { key: 'Enter' });
    await reached;
    const stop = getByRole(composer, 'button', { name: 'Stop' });

    fireEvent.click(stop);
    fireEvent.click(stop); // A second click while stopping must not cancel twice or throw.
    await tab.session.runtime.turns.drain();

    expect(cancels()).toBe(round);
    expect(tab.state.isStreaming).toBe(false);
    expect(stopShown()).toBeNull();
  }
  expect(requests()).toHaveLength(10);

  // A Stop pressed before the provider receives the prompt ends the turn without sending it.
  tab.dom.inputEl.value = 'Stopped before dispatch';
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.click(getByRole(composer, 'button', { name: 'Stop' }));
  await tab.session.runtime.turns.drain();
  expect(stopShown()).toBeNull();
  expect(requests()).toHaveLength(10);

  // The tab still sends and completes normally afterwards.
  tab.dom.inputEl.value = 'Final prompt';
  const reached = harness.backend.nextRequest(() => true);
  fireEvent.keyDown(input, { key: 'Enter' });
  await reached;
  expect(stopShown()).not.toBeNull();
  harness.backend.latest.complete();
  await tab.session.runtime.turns.drain();
  expect(stopShown()).toBeNull();
  expect(requests()).toHaveLength(11);
  expect(cancels()).toBe(10);
});

it('stops main background work with Escape without aborting a settling foreground turn', async () => {
  await releaseResponse();
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  const native = harness.backend.latest;
  Object.assign(native, { hasBackgroundWork: () => true });
  native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
  let releaseSettlement!: () => void;
  let settlementSignal!: AbortSignal;
  const settling = tab.session.runtime.turns.run(async signal => {
    settlementSignal = signal;
    tab.session.runtime.turns.beginResponse();
    tab.session.runtime.turns.settle();
    await new Promise<void>(resolve => { releaseSettlement = resolve; });
  });
  try {
    expect(tab.session.runtime.turns.isActive).toBe(true);
    expect(tab.session.runtime.turns.isInFlight).toBe(false);
    expect(tab.session.hasMainBackgroundWork).toBe(true);

    fireEvent.keyDown(getByRole(tab.dom.inputComposerEl, 'textbox'), { key: 'Escape' });

    expect(native.cancelCalls).toBe(1);
    expect(settlementSignal.aborted).toBe(false);
    expect(tab.session.runtime.turns.cancelRequested).toBe(false);
  } finally {
    releaseSettlement();
    await settling;
  }
});

it.each([false, true])('routes Escape to a working side chat when main background work is %s', async (mainBackground) => {
  await releaseResponse();
  vi.useRealTimers();
  // A completed main reply is the fork point the side chat starts from.
  tab.state.messages = [
    { id: 'u1', role: 'user', content: 'Remember A', timestamp: 1 },
    { id: 'a1', role: 'assistant', content: 'Noted A', timestamp: 2, assistantMessageId: 'checkpoint-1' },
  ];
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  const mainNative = harness.backend.latest;
  Object.assign(mainNative, { hasBackgroundWork: () => mainBackground });
  mainNative.emitSessionEvent({ type: 'session_state_changed', snapshot: mainNative.getSnapshot() });
  expect(tab.session.hasMainBackgroundWork).toBe(mainBackground);
  const sideChat = tab.controllers.sideChatController;
  const started = sideChat.handleCommandSubmission('Explore B', []);
  await waitFor(() => expect(harness.backend.latest).not.toBe(mainNative));
  const sideNative = harness.backend.latest;
  await waitFor(() => expect(sideNative.requests).toHaveLength(1));
  expect(sideChat.destination).toBe('side');
  expect(sideChat.runtime?.isWorking).toBe(true);
  expect(tab.state.isStreaming).toBe(false);
  const input = getByRole(tab.dom.inputComposerEl, 'textbox');

  fireEvent.keyDown(input, { key: 'Escape' });

  expect(sideNative.cancelCalls).toBe(1);
  expect(mainNative.cancelCalls).toBe(0);
  await started;
});

it.each([
  { name: 'tool block', growth: 36, movement: 1 },
  { name: 'large code block', growth: 1529, movement: 8 },
  { name: 'shrink and grow', growth: 23, movement: -18 },
  { name: 'shrink and grow while scrolling code', growth: 23, movement: -18, nested: true },
  { name: '20px boundary', growth: 21, movement: 1 },
  { name: 'small adjustment while a line wraps', growth: 16, movement: -2 },
])('keeps following through a layout scroll: $name', async ({ growth, movement, nested = false }) => {
  expect(tab.state.isStreaming).toBe(true);
  expect(followsGrowth(tab.dom.messagesEl)).toBe(true);
  if (nested) {
    const code = tab.dom.messagesEl.createEl('pre');
    code.style.overflowY = 'auto';
    code.scrollTop = 80;
    fireEvent.wheel(code, { deltaY: -30 });
    code.scrollTop -= 30;
    fireEvent.scroll(code);
  }
  // jsdom has no layout engine; supply the geometry observed when the browser delivers scroll.
  setScrollHeight(1000 + growth);
  tab.dom.messagesEl.scrollTop += movement;
  await streamText();
  fireEvent.scroll(tab.dom.messagesEl);
  layout();
  await vi.advanceTimersByTimeAsync(200);

  expect(followsGrowth(tab.dom.messagesEl)).toBe(true);
  expect(tab.dom.messagesEl.scrollTop).toBe(500 + growth);

  // Later frames must continue following, not only the frame already queued before scroll.
  setScrollHeight(1200 + growth);
  await streamText();
  layout();
  await vi.advanceTimersByTimeAsync(200);
  expect(tab.dom.messagesEl.scrollTop).toBe(700 + growth);
});

it('honors a deliberate upward scroll even when a new chunk grows in the same frame', async () => {
  const { messagesEl } = tab.dom;
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop -= 100;
  setScrollHeight(1250);
  await streamText();
  fireEvent.scroll(messagesEl);
  layout();
  expect(messagesEl.scrollTop).toBe(400);
});

it('honors one keyboard step even if the reply grows before the browser sends scroll', async () => {
  const { messagesEl } = tab.dom;
  fireEvent.keyDown(messagesEl, { key: 'w' });
  fireEvent.keyUp(messagesEl, { key: 'w' });
  const reading = messagesEl.scrollTop;
  expect(reading).toBeLessThan(500);
  setScrollHeight(1018);
  await streamText();
  layout();
  fireEvent.scroll(messagesEl);
  await vi.advanceTimersByTimeAsync(200);
  expect(messagesEl.scrollTop).toBe(reading);
});

it.each(['ArrowUp', 'PageUp', 'Home'])('pauses for native %s before its smooth scroll finishes', async key => {
  const { messagesEl } = tab.dom;
  const event = createEvent.keyDown(messagesEl, { key });
  fireEvent(messagesEl, event);
  expect(event.defaultPrevented).toBe(false);
  messagesEl.scrollTop -= 2;
  fireEvent.scroll(messagesEl);
  setScrollHeight(1100);
  await streamText();
  layout();
  expect(messagesEl.scrollTop).toBe(498);
});

it('keeps following paused after a manual scroll back to the bottom', async () => {
  const { messagesEl } = tab.dom;
  messagesEl.scrollTop = 250;
  fireEvent.scroll(messagesEl);
  setScrollHeight(1200);
  await streamText();
  layout();
  await vi.advanceTimersByTimeAsync(200);
  expect(messagesEl.scrollTop).toBe(250);

  messagesEl.scrollTop = 700;
  fireEvent.scroll(messagesEl);
  setScrollHeight(1400);
  await streamText();
  layout();
  await vi.advanceTimersByTimeAsync(200);
  expect(messagesEl.scrollTop).toBe(700);
});

it('jumps to the bottom once after Next at the last prompt without resuming', async () => {
  const messagesEl = tab.dom.messagesEl;
  messagesEl.createDiv({ cls: 'claudian-message claudian-message-user', attr: { 'data-toc-title': 'Prompt' } });
  messagesEl.scrollTo = vi.fn();
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = 250;
  fireEvent.scroll(messagesEl);

  fireEvent.click(getByRole(tab.dom.messagesWrapperEl, 'button', { name: 'Next message' }));
  expect(messagesEl.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'smooth' });
  // The smooth scroll arrives at the bottom.
  messagesEl.scrollTop = 500;
  fireEvent.scroll(messagesEl);
  setScrollHeight(1200);
  await streamText();
  layout();
  await vi.advanceTimersByTimeAsync(200);

  expect(messagesEl.scrollTop).toBe(500);
});

it.each([
  ['owns a new turn', false],
  // A queued message whose continuation could not start leaves no turn in flight.
  ['waits behind an unstarted queued message', true],
])('cancels reference preparation that %s with Escape while leaving existing background work running', async (_name, queueFirst) => {
  const queued = 'queued follow-up';
  if (queueFirst) {
    tab.dom.inputEl.value = queued;
    await tab.controllers.inputController.sendMessage();
  }
  expect(tab.dom.inputEl.value).toBe('');
  await releaseResponse();
  vi.useRealTimers();
  expect(tab.session.runtime.turns.isActive).toBe(false);
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  const native = harness.backend.latest;
  Object.assign(native, { hasBackgroundWork: () => true });
  native.emitSessionEvent({ type: 'session_state_changed', snapshot: native.getSnapshot() });
  let finishLoad!: () => void;
  const metadataLoad = new Promise<void>(resolve => { finishLoad = resolve; });
  const load = vi.fn(() => metadataLoad);
  Object.assign(plugin, { ensureConversationMetadataLoaded: load });
  const draft = '@[Source](claudian-session:conv-1-source)';
  const input = getByRole(tab.dom.inputComposerEl, 'textbox');
  tab.dom.inputEl.value = draft;
  const sending = tab.controllers.inputController.sendMessage();
  try {
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(tab.controllers.inputController.isPreparingMainTurn).toBe(true);
    expect(tab.session.runtime.turns.isInFlight).toBe(!queueFirst);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(native.cancelCalls).toBe(0);
    finishLoad(); await sending;
    expect(tab.dom.inputEl.value).toContain(draft);
    // Withdrawing the unstarted queued message returns it to the composer too.
    expect(tab.dom.inputEl.value.includes(queued)).toBe(queueFirst);
    expect(tab.session.hasMainBackgroundWork).toBe(true);
    // Once preparation has ended, the same user action reaches background Stop.
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(native.cancelCalls).toBe(1);
  } finally { finishLoad(); await sending; }
});


it('lets Escape Stop discard a pending mailbox while no response is active', async () => {
  await releaseResponse();
  vi.useRealTimers();
  const mailbox = tab.session.runtime.mailbox!;
  // Navigation blocks dispatch without publishing a running response.
  let finishNavigation!: () => void;
  const navigation = tab.session.runtime.runConversationNavigation(() => new Promise<void>(resolve => { finishNavigation = resolve; }));
  expect(await mailbox.deliver({ message: sessionMail({ from: 'Other session', sessionId: 'other', text: 'Pending request' }), signal: new AbortController().signal })).toBe('queued');
  expect(tab.session.runtime.isWorking).toBe(false);
  expect(mailbox.hasPending).toBe(true);
  const input = getByRole(tab.dom.inputComposerEl, 'textbox');
  expect(await axe(input)).toHaveNoViolations();
  fireEvent.keyDown(input, { key: 'Escape' });
  try {
    expect(mailbox.hasPending).toBe(false);
    expect(harness.backend.sessions.every(session => session.requests.length === 0)).toBe(true);
  } finally { mailbox.clear(); finishNavigation(); await navigation; }
});


it('dispatches pending mailbox work after the last busy-main reference preparation releases admission', async () => {
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  const mailbox = tab.session.runtime.mailbox!;
  let failLoad!: (error: Error) => void;
  const metadataLoad = new Promise<void>((_resolve, reject) => { failLoad = reject; });
  const load = vi.fn(() => metadataLoad);
  // Mailbox delivery reads the recipient's history.
  Object.assign(plugin, { ensureConversationMetadataLoaded: load, getConversationById: async (id: string) => plugin.getConversationMetadata(id) });
  tab.dom.inputEl.value = '@[Source](claudian-session:conv-1-source)';
  const preparing = tab.controllers.inputController.sendMessage();
  expect(load).toHaveBeenCalledWith(['conv-1-source']);
  expect(tab.controllers.inputController.isPreparingMainTurn).toBe(true);
  expect(await mailbox.deliver({ message: sessionMail({ from: 'Other session', sessionId: 'other', text: 'Mailbox request' }), signal: new AbortController().signal })).toBe('queued');
  await releaseResponse();
  vi.useRealTimers();
  expect(tab.session.runtime.turns.isActive).toBe(false);
  expect(mailbox.hasPending).toBe(true);
  failLoad(new Error('Reference unavailable'));
  await preparing;
  try {
    await waitFor(() => expect(harness.backend.sessions.flatMap(session => session.requests)).toHaveLength(1), { onTimeout: error => error });
    expect(mailbox.hasPending).toBe(false);
    expect(tab.dom.inputEl.value).toBe('@[Source](claudian-session:conv-1-source)');
  } finally {
    mailbox.clear();
    harness.backend.sessions.forEach(session => session.complete());
    await tab.session.runtime.turns.drain();
  }
});


it('wakes the mailbox when the user withdraws their queued input', async () => {
  await tab.executionCoordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'claude' });
  await tab.executionCoordinator.prepare();
  Object.assign(plugin, { getConversationById: async (id: string) => plugin.getConversationMetadata(id) });
  tab.dom.inputEl.value = 'User follow-up';
  await tab.controllers.inputController.sendMessage();
  const mailbox = tab.session.runtime.mailbox!;
  expect(await mailbox.deliver({ message: sessionMail({ from: 'Other session', sessionId: 'other', text: 'Mailbox request' }), signal: new AbortController().signal })).toBe('queued');
  await releaseResponse();
  vi.useRealTimers();
  expect(tab.session.runtime.turns.isActive).toBe(false);
  expect(mailbox.hasPending).toBe(true);
  expect(harness.backend.sessions.flatMap(session => session.requests)).toHaveLength(0);
  tab.controllers.inputController.queue.withdrawToComposer();
  try {
    await waitFor(() => expect(harness.backend.sessions.flatMap(session => session.requests)).toHaveLength(1));
    expect(mailbox.hasPending).toBe(false);
    expect(tab.dom.inputEl.value).toBe('User follow-up');
  } finally {
    mailbox.clear();
    harness.backend.sessions.forEach(session => session.complete());
    await tab.session.runtime.turns.drain();
  }
});


it.each([
  { name: 'caret before the trigger', start: 2, end: 2, click: false },
  { name: 'caret inside the query', start: 9, end: 9, click: false },
  { name: 'selected query text', start: 8, end: 10, click: false },
  { name: 'clicked suggestion after moving the caret', start: 2, end: 2, click: true },
  { name: 'unchanged completion caret', start: 10, end: 10, click: false },
  { name: 'clicked suggestion with unchanged caret', start: 10, end: 10, click: true },
])('admits a mention only for its current completion range: $name', async ({ start, end, click }) => {
  vi.useRealTimers();
  const note = Object.assign(new TFile(), { path: 'Notes/A.md', name: 'A.md', basename: 'A', extension: 'md', stat: { mtime: testDate().getTime() } });
  vi.spyOn(plugin.app.vault, 'getFiles').mockReturnValue([note]);
  const draft = 'Discuss @A';
  const input = tab.dom.inputEl;
  input.value = draft;
  input.selectionStart = input.selectionEnd = draft.length;
  input.focus();
  fireEvent.input(input);
  const option = await waitFor(() => getByRole(tab.dom.inputComposerEl, 'option', { name: 'Notes/A.md' }));
  const textbox = getByRole(tab.dom.inputComposerEl, 'textbox', { name: 'Message' });
  expect(textbox.getAttribute('aria-activedescendant')).toBe(option.id);
  // These setters dispatch real CodeMirror selection transactions, which do not emit input.
  input.selectionStart = start;
  input.selectionEnd = end;
  const valid = start === draft.length && end === draft.length;
  const key = createEvent.keyDown(textbox, { key: 'Tab', code: 'Tab' });
  if (click) {
    fireEvent.click(option);
  } else {
    fireEvent(textbox, key);
  }
  expect(key.defaultPrevented).toBe(!click && valid);
  expect(input.value).toBe(valid ? 'Discuss [[Notes/A.md|A]] ' : draft);
  expect(tab.ui.composerDropdown.isVisible()).toBe(false);
  expect(textbox.getAttribute('aria-activedescendant')).toBeNull();
  expect(document.activeElement).toBe(textbox);
  expect(await axe(textbox)).toHaveNoViolations();
  expect(tab.state.messages).toEqual([]);
});
