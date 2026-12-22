/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { firePointer } from '@test/helpers/dom/pointer';
import { ControlledResizeObserver, triggerResize } from '@test/helpers/dom/ResizeObserver';
import { followsGrowth, useTranscriptGeometry } from '@test/helpers/dom/transcriptGeometry';
import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import {
  cleanups,
  createChatWorkspaceFixture,
  installChatWorkspaceHooks,
  type Leaf,
  waitFor,
  zenPanel,
} from '@test/helpers/features/chat/ChatWorkspaceFixture';
import type { FakeSideSession } from '@test/helpers/features/chat/SideChatSessionHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, screen, within } from '@testing-library/dom';
import { Scope, setIcon } from 'obsidian';

import { BUILT_IN_COMMANDS } from '@/core/commands/builtInCommands';
import type { ProviderCapabilities } from '@/core/providers/types';
import { getToolIcon } from '@/core/tools/toolIcons';
import type { StreamChunk } from '@/core/types';
import { ChatState } from '@/features/chat/state/ChatState';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { FLAVOR_TEXT_KEYS } from '@/features/chat/turns/flavorTexts';
import type { ZenPresentationPort } from '@/features/chat/zen/types';
import { ZenModePanel } from '@/features/chat/zen/ZenModePanel';
import { t } from '@/i18n/i18n';
import { adaptCodexStreamChunk } from '@/providers/codex/execution/CodexExecutionEventNormalizer';
import { CodexNotificationRouter } from '@/providers/codex/runtime/CodexNotificationRouter';

const { Scope: HostScope } = await vi.importActual<typeof import('@test/__mocks__/obsidian')>('obsidian');

installChatWorkspaceHooks();

function preview(): string {
  return zenPanel()?.querySelector('.claudian-zen-preview')?.textContent ?? '';
}

function seedHistory(tab: AssembledTabRuntime): void {
  tab.state.messages = [
    { id: 'u1', role: 'user', content: 'Earlier question', timestamp: 1 },
    { id: 'a1', role: 'assistant', content: 'Earlier answer', timestamp: 2 },
  ];
}

async function sendFromZen(tab: AssembledTabRuntime, sessions: FakeSideSession[], text: string) {
  tab.dom.inputEl.value = text;
  fireEvent.keyDown(tab.dom.inputEl as unknown as HTMLElement, { key: 'Enter' });
  await waitFor(() => expect(sessions.at(-1)?.requests.at(-1)?.input).toEqual([{ text, type: 'text' }]));
  return sessions.at(-1)!;
}

it('moves the existing composer and transcript into the central workspace while the sidebar is collapsed', async () => {
  const { tab, rootEl, rightSplit, setCollapsed, activeInputSlotEl } = await createChatWorkspaceFixture();
  const composer = tab.dom.inputComposerEl;
  const transcript = tab.dom.messagesWrapperEl;
  expect(zenPanel()).toBeNull();

  setCollapsed(rightSplit, true);

  const panel = zenPanel();
  expect(panel?.parentElement).toBe(rootEl);
  expect(panel!.contains(composer)).toBe(true);
  expect(panel!.contains(transcript)).toBe(true);
  expect(rootEl.classList.contains('claudian-zen-host')).toBe(true);

  setCollapsed(rightSplit, false);

  expect(zenPanel()).toBeNull();
  expect(rootEl.classList.contains('claudian-zen-host')).toBe(false);
  expect(composer.parentElement).toBe(activeInputSlotEl);
  expect(transcript.parentElement).toBe(tab.dom.contentEl);
  expect(tab.dom.contentEl.firstElementChild).toBe(transcript);
});

it('follows the window of the focused note into a pop-out and back, keeping the draft and running turn', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab, sessions, rootEl } = fixture;
  const composer = tab.dom.inputComposerEl;
  const transcript = tab.dom.messagesWrapperEl;
  fixture.setCollapsed(fixture.rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Keep working');
  tab.dom.inputEl.value = 'Unsent draft';

  const popout = fixture.openPopout();
  const popoutPanel = () => popout.doc.querySelector<HTMLElement>('.claudian-zen');

  expect(popoutPanel()?.parentElement).toBe(popout.rootEl);
  expect(popoutPanel()!.contains(composer)).toBe(true);
  expect(popoutPanel()!.contains(transcript)).toBe(true);
  expect(zenPanel()).toBeNull();
  expect(rootEl.classList.contains('claudian-zen-host')).toBe(false);

  fixture.focusLeaf(fixture.noteLeaf);

  expect(popoutPanel()).toBeNull();
  expect(popout.rootEl.classList.contains('claudian-zen-host')).toBe(false);
  expect(zenPanel()?.parentElement).toBe(rootEl);
  expect(zenPanel()!.contains(composer)).toBe(true);

  // Closing the pop-out that hosts the panel returns it to the main window, and a reply render
  // still pending in the closed window finishes there before the turn ends.
  fixture.focusLeaf(popout.leaf);
  expect(popoutPanel()!.contains(composer)).toBe(true);
  // Hold the pop-out's frames so the reply's render is still pending when it closes.
  const popoutFrame = vi.spyOn(popout.doc.defaultView!, 'requestAnimationFrame').mockReturnValue(1);
  session.emitText('Streamed while away');
  await waitFor(() => expect(tab.state.messages.at(-1)?.content).toContain('Streamed while away'));
  expect(popoutFrame).toHaveBeenCalled();
  expect(transcript.textContent).not.toContain('Streamed while away');
  popout.close();

  expect(zenPanel()?.parentElement).toBe(rootEl);
  await waitFor(() => expect(transcript.textContent).toContain('Streamed while away'));
  expect(zenPanel()!.contains(composer)).toBe(true);
  expect(zenPanel()!.contains(transcript)).toBe(true);
  expect(tab.dom.inputEl.value).toBe('Unsent draft');
  expect(tab.state.isStreaming).toBe(true);
  expect(sessions).toHaveLength(1);
  expect(session.cancelCalls).toBe(0);
  session.complete();
});

it('dismisses composer suggestions on an outside click in whichever window hosts the panel', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab } = fixture;
  const dropdown = tab.ui.composerDropdown;
  fixture.setCollapsed(fixture.rightSplit, true);
  const openSuggestions = async () => {
    tab.dom.inputEl.value = '/';
    tab.dom.inputEl.selectionStart = 1;
    dropdown.handleInputChange();
    await waitFor(() => expect(dropdown.isVisible()).toBe(true));
  };

  await openSuggestions();
  fireEvent.click(fixture.noteEditor);
  expect(dropdown.isVisible()).toBe(false);

  // Moving to another window closes them first, since the click that focused it may arrive
  // before the composer's listeners follow.
  await openSuggestions();
  const popout = fixture.openPopout();
  expect(dropdown.isVisible()).toBe(false);

  await openSuggestions();
  (tab.dom.inputEl as unknown as HTMLElement).focus();
  const textbox = within(popout.doc.body).getByRole('textbox', { name: 'Message' });
  // The mounted editor's text, not its host, receives the click.
  expect(textbox).not.toBe(tab.dom.inputEl);
  fireEvent.click(textbox);
  expect(dropdown.isVisible()).toBe(true);
  fireEvent.click(popout.noteEditor);
  expect(dropdown.isVisible()).toBe(false);
});

it('lends the view history control to the zen composer and returns it closed', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { app, view, tab, conversations } = fixture;
  view['wireEventHandlers']();
  // The focused note keeps the window's base scope; only zen's own scope can route Escape to the menu.
  const appEscape = vi.fn(() => false);
  app.keymap.getRootScope().register([], 'Escape', appEscape);
  conversations.push({ ...conversations[0], id: 'conversation-earlier', title: 'Earlier conversation', sessionId: 'session-earlier' });
  const navActions = view.containerEl.querySelector<HTMLElement>('.claudian-input-nav-actions')!;
  const historyButton = within(navActions).getByRole('button', { name: 'Chat history' });
  const isOpen = () => historyButton.getAttribute('aria-expanded') === 'true';
  fireEvent.click(historyButton);
  expect(isOpen()).toBe(true);

  fixture.setCollapsed(fixture.rightSplit, true);

  const panel = zenPanel()!;
  expect(within(panel).getByRole('button', { name: 'Chat history' })).toBe(historyButton);
  // Moving closes the menu it had open in the sidebar.
  expect(isOpen()).toBe(false);
  // Keyboard order follows its place at the composer's leading edge.
  expect(historyButton.compareDocumentPosition(tab.dom.inputEl as unknown as Node) & Node.DOCUMENT_POSITION_FOLLOWING)
    .toBeTruthy();

  // A note selection survives focus moving into the lent control, as it does at home.
  expect(view.getSharedSelectionFocusScopeEls().some(scopeEl => scopeEl.contains(historyButton))).toBe(true);

  // The short floating panel is not the view the menu sizes itself against; zen's stylesheet caps it.
  Object.defineProperty(panel, 'clientHeight', { configurable: true, value: 100 });
  fireEvent.click(historyButton);
  expect(isOpen()).toBe(true);
  expect(panel.querySelector<HTMLElement>('.claudian-history-menu')!.style.getPropertyValue('--claudian-history-menu-max-height'))
    .toBe('');
  const search = within(panel).getByRole('combobox', { name: t('chat.sessions.search') });
  expect(document.activeElement).toBe(search);
  expect((await axe(panel)).violations).toEqual([]);
  // Escape reaches the menu through the zen scope, which inherits the view's.
  expect(fireEvent.keyDown(search, { key: 'Escape' })).toBe(false);
  expect(isOpen()).toBe(false);
  expect(document.activeElement).toBe(historyButton);
  expect(appEscape).not.toHaveBeenCalled();

  const openConversation = vi.spyOn(view['tabManager']!, 'openConversation').mockResolvedValue();
  fireEvent.click(historyButton);
  fireEvent.click(within(panel).getByText('Earlier conversation'));
  await waitFor(() => expect(openConversation).toHaveBeenCalledWith('conversation-earlier', undefined));
  await waitFor(() => expect(isOpen()).toBe(false));

  fireEvent.click(historyButton);
  fixture.setCollapsed(fixture.rightSplit, false);

  expect(zenPanel()).toBeNull();
  expect(navActions.contains(historyButton)).toBe(true);
  expect(isOpen()).toBe(false);
});

it('keeps zen when navigation shows the view zen already presents', async () => {
  const fixture = await createChatWorkspaceFixture();
  fixture.setCollapsed(fixture.rightSplit, true);
  const panel = zenPanel();

  // Switching to a session open in another tab of this view shows the view first.
  await fixture.view.reveal();

  expect(fixture.rightSplit.collapsed).toBe(true);
  expect(zenPanel()).toBe(panel);

  // Once hidden, zen no longer shows the view, so showing it opens the sidebar.
  await fixture.toggleChat();
  expect(zenPanel()).toBeNull();
  await fixture.view.reveal();
  expect(fixture.rightSplit.collapsed).toBe(false);
});

it('dismisses the lent history menu on an outside press in whichever window hosts the panel', async () => {
  const fixture = await createChatWorkspaceFixture();
  fixture.view['wireEventHandlers']();
  fixture.setCollapsed(fixture.rightSplit, true);
  const popout = fixture.openPopout();
  const panel = popout.doc.querySelector<HTMLElement>('.claudian-zen')!;
  const historyButton = within(panel).getByRole('button', { name: 'Chat history' });
  const isOpen = () => historyButton.getAttribute('aria-expanded') === 'true';

  fireEvent.click(historyButton);
  expect(isOpen()).toBe(true);
  fireEvent.pointerDown(within(panel).getByRole('combobox', { name: t('chat.sessions.search') }));
  expect(isOpen()).toBe(true);
  // A press is enough, as for zen's transcript: some host surfaces keep even the press from bubbling.
  const swallow = (event: Event) => event.stopPropagation();
  popout.noteEditor.addEventListener('pointerdown', swallow);
  fireEvent.pointerDown(popout.noteEditor);
  popout.noteEditor.removeEventListener('pointerdown', swallow);
  expect(isOpen()).toBe(false);

  // Focus moving to the pop-out's note closes it too.
  fireEvent.click(historyButton);
  expect(isOpen()).toBe(true);
  popout.noteEditor.focus();
  expect(isOpen()).toBe(false);

  // Opening it dismisses the composer's suggestions, which would otherwise cover it.
  const dropdown = fixture.tab.ui.composerDropdown;
  fixture.tab.dom.inputEl.value = '/';
  fixture.tab.dom.inputEl.selectionStart = 1;
  dropdown.handleInputChange();
  await waitFor(() => expect(dropdown.isVisible()).toBe(true));
  fireEvent.click(historyButton);
  expect(isOpen()).toBe(true);
  expect(dropdown.isVisible()).toBe(false);
});

it('closes the lent history menu when focus leaves it, except for its overlays and other windows', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab, noteEditor } = fixture;
  fixture.setCollapsed(fixture.rightSplit, true);
  const panel = zenPanel()!;
  const historyButton = within(panel).getByRole('button', { name: 'Chat history' });
  const isOpen = () => historyButton.getAttribute('aria-expanded') === 'true';
  const search = () => within(panel).getByRole('combobox', { name: t('chat.sessions.search') });
  const open = () => {
    fireEvent.click(historyButton);
    expect(document.activeElement).toBe(search());
  };

  // A real press on the open button moves focus to it before its click, which closes the menu.
  open();
  fireEvent.pointerDown(historyButton);
  fireEvent.mouseDown(historyButton);
  historyButton.focus();
  expect(isOpen()).toBe(true);
  fireEvent.mouseUp(historyButton);
  fireEvent.click(historyButton);
  expect(isOpen()).toBe(false);

  open();
  (tab.dom.inputEl as unknown as HTMLElement).focus();
  expect(isOpen()).toBe(false);

  open();
  noteEditor.focus();
  expect(isOpen()).toBe(false);

  // Menus and dialogs its rows open keep it, as does switching to another window.
  open();
  const overlay = document.body.createDiv({ cls: 'menu' }).createEl('button', { attr: { type: 'button' } });
  overlay.focus();
  expect(isOpen()).toBe(true);
  overlay.closest('.menu')!.remove();
  search().focus();
  search().blur();
  expect(isOpen()).toBe(true);
});

it('hides the history control while a prompt replaces the zen input row, closing its open menu', async () => {
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const frame = zenPanel()!.querySelector<HTMLElement>('.claudian-zen-composer-frame')!;
  const historyControl = () => within(frame).queryByRole('button', { name: 'Chat history' });
  const historyButton = within(frame).getByRole('button', { name: 'Chat history' });
  const session = await sendFromZen(tab, sessions, 'Write a note');
  fireEvent.click(historyButton);
  // A window switch leaves the menu open without focus, so the prompt cannot dismiss it by taking focus.
  within(frame).getByRole('combobox', { name: t('chat.sessions.search') }).blur();
  expect(historyButton.getAttribute('aria-expanded')).toBe('true');

  const approval = session.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    description: 'Write a note', input: {}, interactionId: 'approval-1',
    kind: 'approval', sessionInstanceId: session.sessionInstanceId,
    toolName: 'Write', turnId: session.activeTurnId,
  }, new AbortController().signal);
  await waitFor(() => expect(historyControl()).toBeNull());
  expect(historyButton.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(await within(zenPanel()!).findByText('Allow once'));
  await approval;
  await waitFor(() => expect(historyControl()).toBe(historyButton));
  expect(historyButton.getAttribute('aria-expanded')).toBe('false');
  session.complete();
});

it('hides the history control while an expanded side chat prompt replaces the zen input row', async () => {
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  // A settled reply gives the side chat its fork point.
  tab.state.messages = [
    { id: 'u1', role: 'user', content: 'Remember A', timestamp: 1 },
    { id: 'a1', role: 'assistant', content: 'Noted A', assistantMessageId: 'checkpoint-1', timestamp: 2 },
  ];
  setCollapsed(rightSplit, true);
  const frame = zenPanel()!.querySelector<HTMLElement>('.claudian-zen-composer-frame')!;
  const historyControl = () => within(frame).queryByRole('button', { name: 'Chat history' });
  const sideChat = tab.controllers.sideChatController;
  const started = sideChat.handleCommandSubmission('Explore B', []);
  await waitFor(() => expect(sessions.some(session => session.requests.length > 0)).toBe(true));
  const sideSession = sessions.find(session => session.requests.length > 0)!;
  expect(sideChat.isExpanded).toBe(true);
  const historyButton = within(frame).getByRole('button', { name: 'Chat history' });

  fireEvent.click(historyButton);
  // A window switch leaves the menu open without focus, so the prompt cannot dismiss it by taking focus.
  within(frame).getByRole('combobox', { name: t('chat.sessions.search') }).blur();
  expect(historyButton.getAttribute('aria-expanded')).toBe('true');
  const approval = sideSession.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    description: 'Edit a note', input: {}, interactionId: 'side-approval',
    kind: 'approval', sessionInstanceId: sideSession.sessionInstanceId,
    toolName: 'Edit', turnId: sideSession.activeTurnId,
  }, new AbortController().signal);
  await waitFor(() => expect(historyControl()).toBeNull());
  expect(historyButton.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(await within(zenPanel()!).findByText('Allow once'));
  await approval;
  await waitFor(() => expect(historyControl()).toBe(historyButton));
  sideSession.complete();
  await started;
});

it('closes an open composer menu before the panel moves to another window', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab } = fixture;
  fixture.setCollapsed(fixture.rightSplit, true);
  const menuButton = tab.dom.inputComposerEl.querySelector<HTMLButtonElement>('button[aria-haspopup][aria-expanded]')!;
  fireEvent.click(menuButton);
  expect(menuButton.getAttribute('aria-expanded')).toBe('true');

  const popout = fixture.openPopout();

  expect(menuButton.getAttribute('aria-expanded')).toBe('false');
  // Reopened there, a press elsewhere in that window closes it.
  fireEvent.click(menuButton);
  expect(menuButton.getAttribute('aria-expanded')).toBe('true');
  fireEvent.pointerDown(popout.noteEditor);
  expect(menuButton.getAttribute('aria-expanded')).toBe('false');
});

it('closes the conversation directory on a click elsewhere in the pop-out', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab } = fixture;
  seedHistory(tab);
  tab.renderer.renderMessages(tab.state.messages, () => 'Welcome');
  fixture.setCollapsed(fixture.rightSplit, true);
  fireEvent.click(within(zenPanel()!).getByRole('button', { name: 'Show conversation' }));
  const popout = fixture.openPopout();
  const directory = within(popout.doc.body).getByRole('button', { name: 'Conversation directory' });
  fireEvent.click(directory);
  expect(directory.getAttribute('aria-expanded')).toBe('true');

  fireEvent.click(tab.dom.messagesEl.querySelector('.claudian-message')!);

  expect(directory.getAttribute('aria-expanded')).toBe('false');
});

it('releases a transcript press in a pop-out, so layout scrolls keep following', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab } = fixture;
  const messagesEl = tab.dom.messagesEl;
  seedHistory(tab);
  tab.renderer.renderMessages(tab.state.messages, () => 'Welcome');
  fixture.setCollapsed(fixture.rightSplit, true);
  fireEvent.click(within(zenPanel()!).getByRole('button', { name: 'Show conversation' }));
  const popout = fixture.openPopout();
  expect(popout.doc.contains(messagesEl)).toBe(true);
  // jsdom has no layout; a reader at the bottom of a 1000px transcript in a 400px viewport.
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 1000 });
  messagesEl.scrollTop = 600;
  fireEvent.scroll(messagesEl);
  expect(followsGrowth(messagesEl)).toBe(true);

  // A drag selection that ends anywhere in the pop-out releases the press.
  fireEvent(messagesEl.querySelector('.claudian-message')!, new MouseEvent('pointerdown', { button: 0, bubbles: true }));
  fireEvent(popout.doc, new MouseEvent('pointerup', { bubbles: true }));
  // Content then grows past the reader, and the layout scroll arrives without any input of theirs.
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 1036 });
  messagesEl.scrollTop += 1;
  fireEvent.scroll(messagesEl);

  expect(followsGrowth(messagesEl)).toBe(true);
});

it('follows the view brand provider after it changes while zen is open', async () => {
  const { view, tab, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  view['syncProviderBrandColor']();
  expect(zenPanel()!.dataset.provider).toBe('claude');

  // The tab switches to another provider's model from the zen composer.
  const conversation = view['plugin'].getConversationMetadata(tab.conversationId!);
  assert(conversation);
  conversation.providerId = 'codex';
  view['syncProviderBrandColor']();

  expect(view.contentEl.dataset.provider).toBe('codex');
  expect(zenPanel()!.dataset.provider).toBe('codex');
});

it.each([
  ['the setting is off', { enabled: false }, 'right'],
  ['only the other sidebar collapses', {}, 'left'],
])('does not activate when %s', async (_label, options, collapse) => {
  const fixture = await createChatWorkspaceFixture(options);
  fixture.setCollapsed(collapse === 'left' ? fixture.leftSplit : fixture.rightSplit, true);
  expect(zenPanel()).toBeNull();
  expect(fixture.tab.dom.inputComposerEl.parentElement).toBe(fixture.activeInputSlotEl);
});

it('ignores a chat in the central workspace', async () => {
  const fixture = await createChatWorkspaceFixture({ ready: false });
  const central = await fixture.addView('main');
  fixture.setCollapsed(fixture.rightSplit, true);
  fixture.setCollapsed(fixture.leftSplit, true);
  expect(zenPanel()).toBeNull();
  expect(central.tab.dom.inputComposerEl.parentElement).toBe(central.activeInputSlotEl);
});

it('waits for ordinary restoration before presenting an already collapsed sidebar', async () => {
  const fixture = await createChatWorkspaceFixture({ ready: false });
  fixture.setCollapsed(fixture.rightSplit, true);
  expect(zenPanel()).toBeNull();
  expect(fixture.sessions).toHaveLength(0);

  await fixture.view.setState({}, { history: false });

  expect(zenPanel()!.contains(fixture.tab.dom.inputComposerEl)).toBe(true);
  expect(fixture.sessions).toHaveLength(0);
});

it('loads a chat that Obsidian deferred in an already collapsed sidebar', async () => {
  const fixture = await createChatWorkspaceFixture();
  let loaded: Awaited<ReturnType<typeof fixture.addView>> | null = null;
  const deferred: Leaf = {
    view: {},
    getRoot: () => fixture.leftSplit,
    isDeferred: true,
    loadIfDeferred: vi.fn(async () => {
      fixture.leaves.splice(fixture.leaves.indexOf(deferred), 1);
      loaded = await fixture.addView('left');
    }),
  };
  fixture.leaves.push(deferred);

  // Nothing collapsed, or the setting off, leaves the deferred chat alone.
  fixture.workspace.trigger('layout-change');
  await fixture.settingsCoordinator.mutate(settings => { settings.enableZenMode = false; });
  fixture.setCollapsed(fixture.leftSplit, true);
  expect(deferred.loadIfDeferred).not.toHaveBeenCalled();

  await fixture.settingsCoordinator.mutate(settings => { settings.enableZenMode = true; });
  fixture.workspace.trigger('resize');
  expect(deferred.loadIfDeferred).toHaveBeenCalledTimes(1);

  await waitFor(() => expect(loaded).not.toBeNull());
  expect(zenPanel()!.contains(loaded!.tab.dom.inputComposerEl)).toBe(true);
  expect(deferred.loadIfDeferred).toHaveBeenCalledTimes(1);
});

it('prefers a loaded chat over loading a deferred one', async () => {
  const fixture = await createChatWorkspaceFixture();
  const deferred: Leaf = {
    view: {},
    getRoot: () => fixture.leftSplit,
    isDeferred: true,
    loadIfDeferred: vi.fn(async () => undefined),
  };
  fixture.leaves.push(deferred);
  fixture.setCollapsed(fixture.rightSplit, true);
  fixture.setCollapsed(fixture.leftSplit, true);

  expect(zenPanel()!.contains(fixture.tab.dom.inputComposerEl)).toBe(true);
  expect(deferred.loadIfDeferred).not.toHaveBeenCalled();
});

it('applies committed setting changes without reopening the sidebar or touching execution', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab, sessions, settingsCoordinator } = fixture;
  fixture.setCollapsed(fixture.rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Keep working');
  tab.dom.inputEl.value = 'Unsent draft';

  await settingsCoordinator.mutate(settings => { settings.enableZenMode = false; });
  expect(zenPanel()).toBeNull();
  expect(fixture.rightSplit.collapsed).toBe(true);
  expect(tab.dom.inputComposerEl.parentElement).toBe(fixture.activeInputSlotEl);

  await settingsCoordinator.mutate(settings => { settings.enableZenMode = true; });
  expect(zenPanel()!.contains(tab.dom.inputComposerEl)).toBe(true);
  expect(tab.dom.inputEl.value).toBe('Unsent draft');
  expect(tab.state.isStreaming).toBe(true);
  expect(sessions).toHaveLength(1);
  expect(session.cancelCalls).toBe(0);
  session.complete();
});

it.each([
  ['display crossing pair', 'A'.repeat(238) + '\uD83D\uDE00X', 'A'.repeat(238) + '…'],
  ['display fitting pair', 'A'.repeat(237) + '\uD83D\uDE00XX', 'A'.repeat(237) + '\uD83D\uDE00…'],
  ['display exact limit', 'A'.repeat(238) + '\uD83D\uDE00', 'A'.repeat(238) + '\uD83D\uDE00'],
  ['scan crossing pair', ' '.repeat(3761) + 'A'.repeat(238) + '\uD83D\uDE00X', 'A'.repeat(238)],
])('renders %s in the live preview and its accessible description', async (_name, input, expected) => {
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Summarize the note');
  await waitFor(() => expect(preview()).toBe('Summarize the note'));
  session.emitText(input);
  await waitFor(() => expect(preview()).toBe(expected));

  const panel = screen.getByRole('region', { name: 'Claudian chat' });
  const show = within(panel).getByRole('button', { name: 'Show conversation', description: expected });
  expect(document.getElementById(show.getAttribute('aria-describedby')!)?.textContent).toBe(expected);
  expect(await axe(panel.querySelector<HTMLElement>('.claudian-zen-bar')!)).toHaveNoViolations();
});

it('keeps one live turn, draft and node identity across repeated presentation changes', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab, sessions, rightSplit, setCollapsed } = fixture;
  const composer = tab.dom.inputComposerEl;
  const transcript = tab.dom.messagesWrapperEl;
  setCollapsed(rightSplit, true);
  expect(preview()).toBe('');

  const session = await sendFromZen(tab, sessions, 'Summarize the note');
  await waitFor(() => expect(preview()).toBe('Summarize the note'));
  session.emitText('## First line\n\nSecond line\n');
  await waitFor(() => expect(preview()).toBe('First line'));

  tab.dom.inputEl.value = 'Next question';
  for (let toggle = 0; toggle < 3; toggle += 1) {
    setCollapsed(rightSplit, false);
    expect(zenPanel()).toBeNull();
    setCollapsed(rightSplit, true);
  }
  expect(zenPanel()!.contains(composer)).toBe(true);
  expect(zenPanel()!.contains(transcript)).toBe(true);
  expect(tab.dom.inputEl.value).toBe('Next question');
  expect(sessions).toHaveLength(1);
  expect(session.requests).toHaveLength(1);
  expect(session.cancelCalls).toBe(0);

  session.emitText('Third line');
  await waitFor(() => expect(tab.state.currentTextContent).toContain('Third line'));
  session.complete();
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));
  // The finished turn leads with its duration, then the first line of the result.
  await waitFor(() => expect(preview()).toMatch(/^Worked for \d{2}:\d{2} · First line$/));
});

/** Text of the transcript's visible waiting indicator, or null when none is shown. */
function waitingIndicatorText(tab: AssembledTabRuntime): string | null {
  const indicator = tab.dom.messagesEl.querySelector('.claudian-thinking');
  return indicator?.firstElementChild?.textContent ?? null;
}

async function waitForFlavor(tab: AssembledTabRuntime, timeout?: number): Promise<string> {
  await waitFor(() => expect(FLAVOR_TEXT_KEYS.map(key => t(key))).toContain(waitingIndicatorText(tab)), { timeout });
  return waitingIndicatorText(tab)!;
}

function expectZenPreview(text: string): void {
  expect(within(zenPanel()!).getByRole('button', { name: 'Show conversation', description: text })).toBeDefined();
}

it.each([
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
])('retains waiting flavor in the transcript and Zen across empty Codex %s after a notification', async method => {
  vi.useFakeTimers({ now: testDate() });
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Explain this note');
  const flavor = await waitForFlavor(tab);
  session.emitSessionEvent({ type: 'task_notification', content: 'A background task finished' });
  await waitFor(() => expect(tab.state.messages.some(message => (
    message.contentBlocks?.some(block => block.type === 'task_notification')
  ))).toBe(true));

  const chunks: StreamChunk[] = [];
  const router = new CodexNotificationRouter(chunk => chunks.push(chunk));
  router.handleNotification(method, { threadId: 'thread', turnId: 'turn', itemId: 'item', delta: '' });
  const events = chunks.flatMap(chunk => adaptCodexStreamChunk(chunk) ?? []);
  expect(events).not.toHaveLength(0);
  for (const event of events) session.emitOutput(event);
  await vi.advanceTimersByTimeAsync(600);

  // Empty provider output must not replace the visible waiting surface or create empty reasoning.
  expect(waitingIndicatorText(tab)).toBe(flavor);
  expect(tab.dom.messagesEl.querySelector('.claudian-thinking-block')).toBeNull();
  await waitFor(() => expectZenPreview(flavor));
  session.complete();
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));
});

it('shares one status across waiting, thinking, tools, text and silent pauses, then clears it', async () => {
  vi.useFakeTimers({ now: testDate() });
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const transcript = within(tab.dom.messagesEl);
  const session = await sendFromZen(tab, sessions, 'Explain this note');

  const waiting = await waitForFlavor(tab);
  await waitFor(() => expectZenPreview(waiting));

  session.emitOutput({ type: 'thinking_delta', text: 'Reviewing the note.' });
  await waitFor(() => expect(preview()).toBe('Thinking…'));
  expect(transcript.getByRole('button', { name: /^Thinking \d+s\.\.\.$/, hidden: true })).toBeDefined();
  expect(waitingIndicatorText(tab)).toBeNull();

  session.emitOutput({
    type: 'tool_started', toolCallId: 'tool-1', name: 'Read', input: { file_path: 'note.md' },
    toolScope: { kind: 'main' },
  } as never);
  // The transcript keeps its waiting surface while the tool runs; zen names the tool instead.
  await waitForFlavor(tab);
  expect(preview()).toBe('Read · running');

  session.emitText('Here is the answer.');
  await waitFor(() => expect(preview()).toBe('Here is the answer.'));
  expect(waitingIndicatorText(tab)).toBeNull();
  expect(tab.dom.messagesEl.querySelector('.claudian-tool-call')).not.toBeNull();

  // Execution continues silently after intermediate text.
  const paused = await waitForFlavor(tab, 3_000);
  await waitFor(() => expectZenPreview(paused));

  session.complete();
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));
  await waitFor(() => expect(preview()).toMatch(/^Worked for \d{2}:\d{2} · Here is the answer\.$/));
  expect(waitingIndicatorText(tab)).toBeNull();
  // The accessibility engine runs on real timers after the clock-dependent assertions.
  vi.useRealTimers();
  // The drawer holds the moved transcript, its navigation and the preview line.
  expect(await axe(zenPanel()!.querySelector<HTMLElement>('.claudian-zen-drawer')!)).toHaveNoViolations();
});

it('gives a pending approval priority over the waiting status and resumes it afterwards', async () => {
  vi.useFakeTimers({ now: testDate() });
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Write a note');
  await waitForFlavor(tab);

  const approval = session.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    description: 'Write a note', input: {}, interactionId: 'approval-1',
    kind: 'approval', sessionInstanceId: session.sessionInstanceId,
    toolName: 'Write', turnId: session.activeTurnId,
  }, new AbortController().signal);
  await waitFor(() => expect(preview()).toBe('Needs your input'));
  expect(waitingIndicatorText(tab)).toBeNull();
  // Output arriving while the prompt is open must not bring the indicator back over it.
  session.emitOutput({
    type: 'tool_started', toolCallId: 'tool-1', name: 'Write', input: { file_path: 'note.md' },
    toolScope: { kind: 'main' },
  } as never);
  await vi.advanceTimersByTimeAsync(600);
  expect(waitingIndicatorText(tab)).toBeNull();
  expect(preview()).toBe('Needs your input');

  fireEvent.click(await within(zenPanel()!).findByText('Allow once'));
  await expect(approval).resolves.toMatchObject({ value: 'Allow once' });
  await waitForFlavor(tab);
  await waitFor(() => expect(preview()).toBe('Write · running'));

  session.complete();
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));
  expect(waitingIndicatorText(tab)).toBeNull();
});

it('keeps explicit compaction status across a prompt', async () => {
  vi.useFakeTimers({ now: testDate() });
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const session = await sendFromZen(tab, sessions, '/compact');
  await waitFor(() => expect(waitingIndicatorText(tab)).toBe('Compacting...'));
  await waitFor(() => expectZenPreview('Compacting...'));

  const approval = session.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    description: 'Approve action', input: {}, interactionId: 'approval-compact',
    kind: 'approval', sessionInstanceId: session.sessionInstanceId,
    toolName: 'Write', turnId: session.activeTurnId,
  }, new AbortController().signal);
  await waitFor(() => expect(preview()).toBe('Needs your input'));
  fireEvent.click(await within(zenPanel()!).findByText('Allow once'));
  await approval;
  await waitFor(() => expect(waitingIndicatorText(tab)).toBe('Compacting...'));
  await waitFor(() => expectZenPreview('Compacting...'));
  session.complete();
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));
});

it('clears a pending waiting status when provider invalidation ends the turn', async () => {
  vi.useFakeTimers({ now: testDate() });
  const { tab, view, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Invalidate during text');
  session.emitText('Partial response');
  await waitFor(() => expect(preview()).toBe('Partial response'));
  await view['plugin'].providerHost.executionLifecycleRegistry.runTransition(['claude'], async () => undefined);
  await tab.session.runtime.turns.drain();
  expect(session.cancelCalls).toBeGreaterThan(0);

  // Past the text-pause delay, the ended turn must not bring its indicator back.
  await vi.advanceTimersByTimeAsync(1_700);
  expect(waitingIndicatorText(tab)).toBeNull();
  expect(tab.state.waitingStatus).toBeNull();
});

it('leaves no waiting indicator behind when plugin shutdown dismisses a pending approval', async () => {
  vi.useFakeTimers({ now: testDate() });
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Write a note');
  await waitForFlavor(tab);
  const approval = session.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    description: 'Write a note', input: {}, interactionId: 'approval-1',
    kind: 'approval', sessionInstanceId: session.sessionInstanceId,
    toolName: 'Write', turnId: session.activeTurnId,
  }, new AbortController().signal).catch(() => undefined);
  await waitFor(() => expect(preview()).toBe('Needs your input'));

  // Persistence that outlasts the indicator delay leaves time for a stale resume to fire.
  const { conversationController } = tab.controllers;
  const save = conversationController.save.bind(conversationController);
  vi.spyOn(conversationController, 'save').mockImplementation(async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 600));
    return save(...args);
  });
  const disposal = tab.session.runtime.dispose();
  await waitFor(() => disposal);
  await approval;

  expect(tab.state.isStreaming).toBe(false);
  expect(tab.dom.messagesEl.querySelector('.claudian-thinking')).toBeNull();
  expect(tab.state.waitingStatus).toBeNull();
});

it('reports a provider failure after streamed output as an error', async () => {
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);

  const session = await sendFromZen(tab, sessions, 'Long task');
  session.emitText('Starting work');
  await waitFor(() => expect(preview()).toBe('Starting work'));
  session.fail('Provider overloaded');
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));

  await waitFor(() => expect(preview()).toBe('Error: Provider overloaded'));
  expect(zenPanel()!.dataset.tone).toBe('error');
  expect(screen.getByRole('status').textContent).toBe('Error: Provider overloaded');
});

it('leaves sending and stopping to the moved composer', async () => {
  vi.useFakeTimers({ now: testDate() });
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const panel = zenPanel()!;
  expect(within(panel).queryByRole('button', { name: 'Send' })).toBeNull();
  expect(within(panel).queryByRole('button', { name: 'Stop' })).toBeNull();

  const session = await sendFromZen(tab, sessions, 'Long task');
  session.emitText('Partial answer');
  await waitFor(() => expect(preview()).toBe('Partial answer'));
  fireEvent.keyDown(tab.dom.inputEl as unknown as HTMLElement, { key: 'Escape' });

  expect(session.cancelCalls).toBe(1);
  await waitFor(() => expect(preview()).toBe('Interrupted'));
  // A cancelled turn leaves no waiting indicator behind, even after a text pause would have elapsed.
  await vi.advanceTimersByTimeAsync(1_500);
  expect(waitingIndicatorText(tab)).toBeNull();
  expect(preview()).toBe('Interrupted');
});

it('offers no history for a new conversation until it has messages', async () => {
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const panel = zenPanel()!;
  const disclosure = panel.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!;
  const history = panel.querySelector<HTMLElement>('.claudian-zen-history')!;
  // The whole drawer waits for the first message.
  const drawer = panel.querySelector<HTMLElement>('.claudian-zen-drawer')!;
  expect(drawer.classList.contains('claudian-hidden')).toBe(true);
  expect(history.classList.contains('claudian-hidden')).toBe(true);

  const session = await sendFromZen(tab, sessions, 'First question');
  await waitFor(() => expect(drawer.classList.contains('claudian-hidden')).toBe(false));
  expect(disclosure.classList.contains('claudian-hidden')).toBe(false);
  // The whole preview line is the disclosure control, and the drawer holds nothing else.
  expect(disclosure.contains(panel.querySelector('.claudian-zen-preview'))).toBe(true);
  expect(panel.querySelector('.claudian-zen-bar')!.children).toHaveLength(1);
  fireEvent.click(panel.querySelector('.claudian-zen-preview')!);
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  expect(history.classList.contains('claudian-hidden')).toBe(false);
  expect(panel.classList.contains('claudian-zen--expanded')).toBe(true);
  session.complete();
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));

  // A new chat hides the remembered expansion until its first message.
  tab.state.clearMessages();
  await waitFor(() => expect(drawer.classList.contains('claudian-hidden')).toBe(true));
  expect(history.classList.contains('claudian-hidden')).toBe(true);
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
});

it('moves the composer controls to their own row only once the typed text would reach them', async () => {
  const { tab, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const slot = zenPanel()!.querySelector<HTMLElement>('.claudian-zen-composer')!;
  const toolbar = tab.dom.inputWrapper.querySelector<HTMLElement>(':scope > .claudian-input-toolbar')!;
  expect(slot.contains(toolbar)).toBe(true);

  // jsdom has no layout: a 400px input row, a 180px control group, and 8px per typed character.
  Object.defineProperty(tab.dom.inputWrapper, 'clientWidth', { configurable: true, value: 400 });
  let toolbarWidth = 180;
  vi.spyOn(toolbar, 'getBoundingClientRect').mockImplementation(() => ({ width: toolbarWidth } as DOMRect));
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Range) {
      return { width: this.toString().length * 8, height: 20 } as DOMRect;
    },
  });
  cleanups.push(() => { delete (Range.prototype as Partial<Range>).getBoundingClientRect; });
  const stacked = () => slot.classList.contains('claudian-zen-composer--stacked');

  tab.dom.inputEl.value = 'Short question';
  await waitFor(() => expect(tab.dom.inputEl.textContent).toBe('Short question'));
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(stacked()).toBe(false);

  // 400 - 180 - 16px clearance leaves 204px: 26 characters reach the controls.
  tab.dom.inputEl.value = 'x'.repeat(26);
  await waitFor(() => expect(stacked()).toBe(true));
  tab.dom.inputEl.value = 'x'.repeat(25);
  await waitFor(() => expect(stacked()).toBe(false));

  tab.dom.inputEl.value = 'one\ntwo';
  await waitFor(() => expect(stacked()).toBe(true));
  tab.dom.inputEl.value = '';
  await waitFor(() => expect(stacked()).toBe(false));

  // Attachments take the controls' row with them, below the input.
  tab.ui.contextTray.setItems('editor-selection', [{ id: 'selection', label: '3 lines selected' }]);
  await waitFor(() => expect(stacked()).toBe(true));
  tab.ui.contextTray.clearItems('editor-selection');
  await waitFor(() => expect(stacked()).toBe(false));

  // Wider controls (a longer model label, fast mode appearing) also make room below.
  tab.dom.inputEl.value = 'Short question';
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(stacked()).toBe(false);
  toolbarWidth = 390;
  // The chip's label is replaced the way ModelSelector.updateDisplay sets it.
  const modelLabel = within(toolbar).getByRole('button', { name: /^Model:/ }).querySelector<HTMLElement>('.claudian-model-label')!;
  modelLabel.setText(`${modelLabel.textContent} (long alias)`);
  await waitFor(() => expect(stacked()).toBe(true));

  // The history control's room at the leading edge counts as well (the stylesheet sets it).
  toolbarWidth = 180;
  slot.style.setProperty('--claudian-zen-composer-lead', '30px');
  // 400 - 180 - 16px clearance - 30px leaves 174px: 22 characters reach the controls.
  tab.dom.inputEl.value = 'x'.repeat(21);
  await waitFor(() => expect(stacked()).toBe(false));
  tab.dom.inputEl.value = 'x'.repeat(22);
  await waitFor(() => expect(stacked()).toBe(true));
});

it('follows chat state while transcript rendering is suspended', async () => {
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  tab.state.messages = [
    { id: 'u1', role: 'user', content: 'Earlier question', timestamp: 1 },
    {
      id: 'a1', role: 'assistant', content: 'Loaded answer\nfinal loaded line', timestamp: 2,
      contentBlocks: [{ type: 'text', content: 'Loaded answer\nfinal loaded line' }],
    },
  ];
  setCollapsed(rightSplit, true);
  expect(preview()).toBe('Loaded answer');
  const toolIcon = zenPanel()!.querySelector<HTMLElement>('.claudian-zen-preview-icon')!;
  expect(toolIcon.getAttribute('aria-hidden')).toBe('true');
  expect(toolIcon.classList.contains('claudian-hidden')).toBe(true);

  tab.controllers.streamController.setViewportVisible(false);
  const session = await sendFromZen(tab, sessions, 'Check the vault');
  session.emitText('Hidden progress');
  await waitFor(() => expect(preview()).toBe('Hidden progress'));
  expect(tab.dom.messagesEl.textContent).not.toContain('Hidden progress');

  session.emitOutput({
    type: 'tool_started', toolCallId: 'tool-1', name: 'Read', input: { file_path: 'note.md' },
    toolScope: { kind: 'main' },
  } as never);
  await waitFor(() => expect(preview()).toBe('Read · running'));
  // The same icon the transcript's tool renderer shows.
  expect(toolIcon.classList.contains('claudian-hidden')).toBe(false);
  expect(setIcon).toHaveBeenLastCalledWith(toolIcon, getToolIcon('Read'));
  session.complete();
  await waitFor(() => expect(tab.state.isStreaming).toBe(false));
});

it('closes the resume picker with Escape through the Obsidian keymap', async () => {
  const { app, view, tab, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  view['wireEventHandlers']();
  // Obsidian answers Escape at the app scope when no nearer scope consumes it.
  const appEscape = vi.fn(() => false);
  app.keymap.getRootScope().register([], 'Escape', appEscape);
  assert(view.scope instanceof HostScope);
  app.keymap.setWindowBaseScope(window, view.scope);
  setCollapsed(rightSplit, true);
  const input = tab.dom.inputEl as unknown as HTMLElement;
  input.focus();
  // Command detection is covered elsewhere; this opens the picker the command opens.
  const sessionsCommand = BUILT_IN_COMMANDS.find(command => command.name === 'sessions')!;
  await tab.controllers.builtInCommandController.execute(
    sessionsCommand, { supportsNativeHistory: true } as ProviderCapabilities,
  );
  const picker = screen.getByRole('listbox', { name: 'Resume conversation' });
  expect(zenPanel()!.contains(picker)).toBe(true);
  const targetEscape = vi.fn();
  input.addEventListener('keydown', targetEscape);

  expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);

  expect(screen.queryByRole('listbox', { name: 'Resume conversation' })).toBeNull();
  expect(appEscape).not.toHaveBeenCalled();
  expect(targetEscape).not.toHaveBeenCalled();
});

it('sends with the existing keyboard rules and leaves note input alone', async () => {
  const { app, tab, sessions, rightSplit, setCollapsed, noteEditor, scopes } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const input = tab.dom.inputEl as unknown as HTMLElement;

  noteEditor.focus();
  noteEditor.value = 'Note text';
  fireEvent.keyDown(noteEditor, { key: 'Enter' });
  fireEvent.keyDown(noteEditor, { key: 'Escape' });
  expect(sessions).toHaveLength(0);
  expect(scopes).toHaveLength(0);

  input.focus();
  expect(scopes).toHaveLength(1);
  // Obsidian resolves global hotkeys through the active scope's parent chain.
  expect(scopes[0]).toEqual(expect.objectContaining({ parent: app.scope }));
  tab.dom.inputEl.value = 'Line one';
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(sessions).toHaveLength(0);

  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(sessions[0]?.requests).toHaveLength(1));
  expect(sessions).toHaveLength(1);

  noteEditor.focus();
  expect(scopes).toHaveLength(0);
  sessions[0].complete();
});

it('toggles history through its hotkey command while preserving focus and the active conversation', async () => {
  const { zen, focusCommand, tab, sessions, rightSplit, setCollapsed, noteEditor } = await createChatWorkspaceFixture();
  const command = zen.createToggleHistoryCommand();
  expect(command.checkCallback!(true)).toBe(false);
  expect(command.checkCallback!(false)).toBe(false);
  setCollapsed(rightSplit, true);
  expect(command.checkCallback!(false)).toBe(false);
  setCollapsed(rightSplit, false);
  seedHistory(tab);
  setCollapsed(rightSplit, true);
  const panel = screen.getByRole('region', { name: 'Claudian chat' });
  const show = within(panel).getByRole('button', { name: 'Show conversation' });
  const history = document.getElementById(show.getAttribute('aria-controls')!)!;
  tab.dom.inputEl.value = 'Unsent draft';
  noteEditor.focus();
  expect(command.checkCallback!(true)).toBe(true);
  expect(show.getAttribute('aria-expanded')).toBe('false');
  expect(command.checkCallback!(false)).toBe(true);
  expect(history.classList.contains('claudian-hidden')).toBe(false);
  expect(document.activeElement).toBe(noteEditor);

  focusCommand.checkCallback!(false);
  const input = within(panel).getByRole('textbox', { name: 'Message' });
  expect(command.checkCallback!(false)).toBe(true);
  expect(history.classList.contains('claudian-hidden')).toBe(true);
  expect(document.activeElement).toBe(input);
  expect(command.checkCallback!(false)).toBe(true);
  expect(history.classList.contains('claudian-hidden')).toBe(false);
  history.focus();
  expect(command.checkCallback!(false)).toBe(true);
  expect(document.activeElement).toBe(show);
  expect(command.checkCallback!(false)).toBe(true);
  const resize = within(panel).getByRole('button', { name: 'Resize chat panel height' });
  expect(resize.tabIndex).toBe(0);
  resize.focus();
  expect(document.activeElement).toBe(resize);
  expect(command.checkCallback!(false)).toBe(true);
  expect(document.activeElement).toBe(show);
  expect(show.getAttribute('aria-expanded')).toBe('false');
  expect(tab.dom.inputEl.value).toBe('Unsent draft');
  expect(tab.controllers.sideChatController.destination).toBe('main');
  expect(rightSplit.collapsed).toBe(true);
  expect(sessions).toHaveLength(0);

  setCollapsed(rightSplit, false);
  expect(command.checkCallback!(false)).toBe(false);
});

it('discloses the existing transcript accessibly and remembers the choice for the view lifetime', async () => {
  const { tab, rightSplit, setCollapsed, scopes, noteEditor } = await createChatWorkspaceFixture();
  seedHistory(tab);
  setCollapsed(rightSplit, true);
  const panel = zenPanel()!;
  const show = within(panel).getByRole('button', { name: 'Show conversation' });
  const history = document.getElementById(show.getAttribute('aria-controls')!)!;
  expect(show.getAttribute('aria-expanded')).toBe('false');
  expect(history.classList.contains('claudian-hidden')).toBe(true);
  expect(history.contains(tab.dom.messagesWrapperEl)).toBe(true);
  expect(screen.getByRole('region', { name: 'Claudian chat' })).toBe(panel);

  // Moved chat nodes keep their own coverage; this checks the zen chrome.
  expect(await axe(panel.querySelector<HTMLElement>('.claudian-zen-bar')!)).toHaveNoViolations();

  show.focus();
  expect(scopes).toHaveLength(1);
  fireEvent.click(show);
  expect(show.getAttribute('aria-expanded')).toBe('true');
  expect(history.classList.contains('claudian-hidden')).toBe(false);
  expect(document.activeElement).toBe(history);
  expect(scopes).toHaveLength(1);
  expect(tab.controllers.sideChatController.destination).toBe('main');

  setCollapsed(rightSplit, false);
  noteEditor.focus();
  setCollapsed(rightSplit, true);
  const reopened = zenPanel()!.querySelector('.claudian-zen-disclosure')!;
  expect(reopened.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(noteEditor);
  expect(scopes).toHaveLength(0);
});

it('collapses the expanded transcript on a click or focus move elsewhere in Obsidian', async () => {
  const { tab, rightSplit, setCollapsed, noteEditor } = await createChatWorkspaceFixture();
  seedHistory(tab);
  setCollapsed(rightSplit, true);
  const panel = zenPanel()!;
  const hide = within(panel).getByRole('button', { name: 'Show conversation' });
  fireEvent.click(hide);
  const history = document.getElementById(hide.getAttribute('aria-controls')!)!;

  // Clicks inside zen, or in menus and modals it opened, keep it open.
  fireEvent.pointerDown(tab.dom.messagesEl);
  fireEvent.pointerDown(tab.dom.inputEl as unknown as HTMLElement);
  for (const cls of ['menu', 'modal-container', 'suggestion-container']) {
    const overlay = document.body.createDiv({ cls });
    fireEvent.pointerDown(overlay.createDiv());
    overlay.remove();
  }
  expect(hide.getAttribute('aria-expanded')).toBe('true');

  fireEvent.pointerDown(noteEditor);
  expect(hide.getAttribute('aria-expanded')).toBe('false');
  expect(history.classList.contains('claudian-hidden')).toBe(true);

  // A collapsed transcript ignores outside clicks entirely.
  fireEvent.pointerDown(noteEditor);
  expect(hide.getAttribute('aria-expanded')).toBe('false');

  // Keyboard users leave the same way: focus moving from zen into the note collapses it.
  fireEvent.click(hide);
  const inputEl = tab.dom.inputEl as unknown as HTMLElement;
  fireEvent.focusOut(inputEl, { relatedTarget: panel.querySelector('.claudian-zen-disclosure') });
  expect(hide.getAttribute('aria-expanded')).toBe('true');
  fireEvent.focusOut(inputEl, { relatedTarget: null });
  expect(hide.getAttribute('aria-expanded')).toBe('true');
  fireEvent.focusOut(inputEl, { relatedTarget: noteEditor });
  expect(hide.getAttribute('aria-expanded')).toBe('false');

  // Embedded frames swallow pointerdown events; window blur collapses only when focus enters one.
  const webview = document.createElement('webview');
  webview.tabIndex = -1;
  const iframe = document.createElement('iframe');
  document.body.append(webview, iframe);
  cleanups.push(() => {
    webview.remove();
    iframe.remove();
  });

  // Switching to another desktop app blurs the window without focusing an embedded frame.
  fireEvent.click(hide);
  inputEl.focus();
  fireEvent.blur(window);
  expect(hide.getAttribute('aria-expanded')).toBe('true');
  // The history command can expand it while a note keeps focus; leaving the app still keeps it open.
  fireEvent.click(hide);
  noteEditor.focus();
  fireEvent.click(hide);
  fireEvent.blur(window);
  expect(hide.getAttribute('aria-expanded')).toBe('true');

  // Focus moving into a webview or iframe blurs the host window and collapses the transcript.
  (document.activeElement as HTMLElement | null)?.blur();
  webview.focus();
  expect(document.activeElement).toBe(webview);
  fireEvent.blur(window);
  expect(hide.getAttribute('aria-expanded')).toBe('false');
  expect(history.classList.contains('claudian-hidden')).toBe(true);

  webview.blur();
  fireEvent.click(hide);
  iframe.focus();
  expect(document.activeElement).toBe(iframe);
  fireEvent.blur(window);
  expect(hide.getAttribute('aria-expanded')).toBe('false');
  expect(history.classList.contains('claudian-hidden')).toBe(true);
});

it('moves the panel by its grip, docks it magnetically, and remembers where it was left', async () => {
  const unobserve = vi.spyOn(ControlledResizeObserver.prototype, 'unobserve');
  const resize = (target: Element) => {
    const rect = target.getBoundingClientRect();
    const size = { inlineSize: rect.width, blockSize: rect.height };
    triggerResize(target, {
      contentRect: new DOMRectReadOnly(rect.x ?? rect.left, rect.y ?? rect.top, rect.width, rect.height),
      contentBoxSize: [size], borderBoxSize: [size], devicePixelContentBoxSize: [size],
    });
  };
  // jsdom lacks PointerEvent, so fireEvent would dispatch plain events without pointer coordinates.
  const originalPointerEvent = window.PointerEvent;
  window.PointerEvent = class extends MouseEvent {
    readonly pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  } as unknown as typeof PointerEvent;
  cleanups.push(() => { window.PointerEvent = originalPointerEvent; });
  const { rootEl, rightSplit, setCollapsed, settingsCoordinator, noteEditor, workspace } = await createChatWorkspaceFixture();
  // jsdom has no layout: a 1000x800 central workspace holding a 600x100 panel, without zen styles.
  // A 584x60 composer sits 8px inside the panel's bottom, which follows the bottom offset; a
  // drawer, when shown, sits on it, 526px wide.
  Object.defineProperty(rootEl, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(rootEl, 'clientHeight', { configurable: true, value: 800 });
  vi.spyOn(rootEl, 'getBoundingClientRect').mockImplementation(() => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 800, height: 800 } as DOMRect));
  let panelHeight = 100;
  let drawerHeight = 0;
  const stubPanel = (panel: HTMLElement) => {
    const composerBottom = () => 800 - Number.parseFloat(panel.style.getPropertyValue('--claudian-zen-offset-y') || '0');
    vi.spyOn(panel, 'getBoundingClientRect').mockImplementation(() => ({
      left: 200, right: 800, top: composerBottom() + 8 - panelHeight, bottom: composerBottom() + 8,
      width: 600, height: panelHeight,
    } as DOMRect));
    vi.spyOn(panel.querySelector<HTMLElement>('.claudian-zen-composer')!, 'getBoundingClientRect')
      .mockImplementation(() => ({ left: 208, right: 792, top: composerBottom() - 60, bottom: composerBottom() } as DOMRect));
    vi.spyOn(panel.querySelector<HTMLElement>('.claudian-zen-drawer')!, 'getBoundingClientRect')
      .mockImplementation(() => ({
        left: 237, right: 763, top: composerBottom() - 60 - drawerHeight, bottom: composerBottom() - 60,
        height: drawerHeight,
      } as DOMRect));
  };
  // Corner points of the hint outline, relative to the panel box; zen styles add no gap or radii here.
  const outlinePoints = () => {
    const d = rootEl.querySelector('.claudian-zen-dock-hint-outline')?.getAttribute('d') ?? '';
    return (d.match(/[MLA][^MLAZ]*/g) ?? []).map((command) => {
      const values = command.slice(1).trim().split(/[\s,]+/).map(Number);
      return values.slice(-2);
    });
  };
  const offset = (panel: HTMLElement) => [
    panel.style.getPropertyValue('--claudian-zen-offset-x'),
    panel.style.getPropertyValue('--claudian-zen-offset-y'),
  ];
  const savedPosition = () => settingsCoordinator.getCommittedSettings().zenModePosition;
  // A dropped position becomes visible only after the settings write behind it commits, so drain
  // that queue instead of racing a poll deadline against a slow disk.
  const committedPosition = async () => {
    await settingsCoordinator.persistCurrent();
    return savedPosition();
  };
  const drag = (grip: HTMLElement, from: [number, number], to: [number, number]) => {
    fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: from[0], clientY: from[1] });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: to[0], clientY: to[1] });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: to[0], clientY: to[1] });
  };

  setCollapsed(rightSplit, true);
  let panel = zenPanel()!;
  stubPanel(panel);
  const grip = within(panel).getByRole('button', { name: 'Move chat panel' });
  expect(grip.tabIndex).toBe(-1);
  expect(await axe(grip)).toHaveNoViolations();
  expect(offset(panel)).toEqual(['0px', '0px']);

  // Dragging left beyond the edge stops at the workspace's side; upward is a positive bottom offset.
  drag(grip, [500, 700], [100, 400]);
  expect(offset(panel)).toEqual(['-200px', '300px']);
  expect(await committedPosition()).toEqual({ x: -0.2, y: 0.375 });
  expect(panel.classList.contains('claudian-zen--opens-below')).toBe(false);
  // Menus get the room between the composer and the edge they open toward: its top at 440px.
  const popupRoom = () => panel.style.getPropertyValue('--claudian-zen-popup-room');
  expect(popupRoom()).toBe('440px');

  // Near the top, composer menus open downward instead of past the workspace edge.
  drag(grip, [0, 0], [0, -500]);
  expect(offset(panel)).toEqual(['-200px', '700px']);
  expect(panel.classList.contains('claudian-zen--opens-below')).toBe(true);
  expect(popupRoom()).toBe('700px');
  expect(await committedPosition()).toEqual({ x: -0.2, y: 0.875 });

  // A taller panel slides down to stay inside the workspace, then returns to the remembered spot.
  panelHeight = 300;
  resize(panel);
  expect(offset(panel)).toEqual(['-200px', '500px']);
  panelHeight = 100;
  resize(panel);
  expect(offset(panel)).toEqual(['-200px', '700px']);
  expect(savedPosition()).toEqual({ x: -0.2, y: 0.875 });

  // Reattaching restores the remembered position.
  setCollapsed(rightSplit, false);
  noteEditor.focus();
  setCollapsed(rightSplit, true);
  panel = zenPanel()!;
  stubPanel(panel);
  expect(offset(panel)).toEqual(['-200px', '700px']);

  // While dragging, a hint marks the dock and lights up once the panel is close enough to snap.
  const reopenedGrip = within(panel).getByRole('button', { name: 'Move chat panel' });
  const hint = () => rootEl.querySelector<HTMLElement>('.claudian-zen-dock-hint');
  expect(hint()).toBeNull();
  fireEvent.pointerDown(reopenedGrip, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(document, { pointerId: 1, clientX: 100, clientY: 300 });
  expect(hint()?.getAttribute('aria-hidden')).toBe('true');
  expect([hint()!.style.width, hint()!.style.height]).toEqual(['600px', '100px']);
  // Without a drawer, the outline is the composer alone.
  expect(Math.min(...outlinePoints().map(([, y]) => y))).toBe(32);
  expect(hint()!.classList.contains('claudian-zen-dock-hint--active')).toBe(false);
  expect(panel.classList.contains('claudian-zen--snapped')).toBe(false);

  // Released close to its dock, the panel snaps into it and forgets the free position.
  fireEvent.pointerMove(document, { pointerId: 1, clientX: 190, clientY: 690 });
  expect(offset(panel)).toEqual(['0px', '0px']);
  expect(hint()!.classList.contains('claudian-zen-dock-hint--active')).toBe(true);
  expect(panel.classList.contains('claudian-zen--snapped')).toBe(true);
  fireEvent.pointerUp(document, { pointerId: 1, clientX: 190, clientY: 690 });
  expect(hint()).toBeNull();
  expect(panel.classList.contains('claudian-zen--snapped')).toBe(false);
  expect(offset(panel)).toEqual(['0px', '0px']);
  expect(await committedPosition()).toBeNull();

  // The grip also moves by keyboard, and Home docks it again.
  reopenedGrip.focus();
  fireEvent.keyDown(reopenedGrip, { key: 'ArrowUp' });
  fireEvent.keyDown(reopenedGrip, { key: 'ArrowRight', shiftKey: true });
  expect(offset(panel)).toEqual(['64px', '16px']);
  expect(await committedPosition()).toEqual({ x: 0.064, y: 0.02 });
  fireEvent.keyDown(reopenedGrip, { key: 'Home' });
  expect(offset(panel)).toEqual(['0px', '0px']);
  expect(await committedPosition()).toBeNull();

  // Tall history lifts the panel's middle, but the composer stays low, so its menus keep opening upward.
  panelHeight = 400;
  drag(reopenedGrip, [0, 0], [0, -250]);
  expect(offset(panel)).toEqual(['0px', '250px']);
  expect(panel.classList.contains('claudian-zen--opens-below')).toBe(false);

  // Growth during a drag is rechecked on release, so the panel never stays past the top edge.
  panelHeight = 100;
  resize(panel);
  fireEvent.pointerDown(reopenedGrip, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(document, { pointerId: 1, clientX: 0, clientY: -500 });
  expect(offset(panel)).toEqual(['0px', '700px']);
  panelHeight = 300;
  resize(panel);
  expect(hint()!.style.height).toBe('300px');
  fireEvent.pointerUp(document, { pointerId: 1, clientX: 0, clientY: -500 });
  expect(offset(panel)).toEqual(['0px', '500px']);
  expect(await committedPosition()).toEqual({ x: 0, y: 0.625 });

  // With a drawer above the composer, the hint takes the panel's stepped outline.
  panelHeight = 100;
  drawerHeight = 24;
  resize(panel);
  fireEvent.pointerDown(reopenedGrip, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  const points = outlinePoints();
  expect(Math.min(...points.map(([, y]) => y))).toBe(8);
  expect(points).toEqual(expect.arrayContaining([[37, 32], [563, 32], [8, 92], [592, 92]]));
  // The drawer can grow while a shrinking composer keeps the root's total height unchanged.
  drawerHeight = 32;
  resize(panel.querySelector('.claudian-zen-drawer')!);
  expect(Math.min(...outlinePoints().map(([, y]) => y))).toBe(0);
  fireEvent.pointerUp(document, { pointerId: 1, clientX: 0, clientY: 0 });

  // Obsidian's fixed status bar overlays the workspace; all ways home must clear it.
  const statusBar = document.body.createDiv({ cls: 'status-bar' });
  cleanups.push(() => statusBar.remove());
  statusBar.style.position = 'fixed';
  let statusLeft = 750;
  let statusHeight = 30;
  let statusBottom = 800;
  vi.spyOn(statusBar, 'getBoundingClientRect').mockImplementation(() => ({
    left: statusLeft, right: 1000, width: 1000 - statusLeft,
    top: statusBottom - statusHeight, bottom: statusBottom, height: statusHeight,
  } as DOMRect));
  workspace.trigger('layout-change');
  fireEvent.keyDown(reopenedGrip, { key: 'Home' });
  expect(offset(panel)).toEqual(['0px', '30px']);
  expect(panel.style.getPropertyValue('--claudian-zen-bottom-clearance')).toBe('30px');
  expect(await committedPosition()).toBeNull();
  fireEvent.keyDown(reopenedGrip, { key: 'ArrowDown', shiftKey: true });
  expect(offset(panel)).toEqual(['0px', '30px']);
  fireEvent.keyDown(reopenedGrip, { key: 'ArrowUp', shiftKey: true });
  fireEvent.dblClick(reopenedGrip);
  expect(offset(panel)).toEqual(['0px', '30px']);

  fireEvent.pointerDown(reopenedGrip, { button: 0, pointerId: 2, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(document, { pointerId: 2, clientX: 100, clientY: -80 });
  expect(hint()!.style.bottom).toBe('30px');
  fireEvent.pointerMove(document, { pointerId: 2, clientX: 10, clientY: -10 });
  expect(offset(panel)).toEqual(['0px', '30px']);
  expect(hint()!.classList.contains('claudian-zen-dock-hint--active')).toBe(true);
  fireEvent.pointerUp(document, { pointerId: 2 });
  expect(await committedPosition()).toBeNull();

  statusHeight = 45;
  resize(statusBar);
  expect(offset(panel)).toEqual(['0px', '45px']);
  // No overlap on the left: the old bottom edge is still available.
  for (let index = 0; index < 4; index++) fireEvent.keyDown(reopenedGrip, { key: 'ArrowLeft', shiftKey: true });
  fireEvent.keyDown(reopenedGrip, { key: 'ArrowDown', shiftKey: true });
  expect(offset(panel)).toEqual(['-200px', '0px']);
  expect(await committedPosition()).toEqual({ x: -0.2, y: 0 });
  statusLeft = 550;
  resize(statusBar);
  expect(offset(panel)).toEqual(['-200px', '45px']);
  expect(savedPosition()).toEqual({ x: -0.2, y: 0 });

  // Hidden bars (even with a stale rect), normal-flow bars, and absent bars add no clearance.
  for (const [property, value] of [['display', 'none'], ['visibility', 'hidden'], ['opacity', '0'], ['position', 'static']]) {
    statusBar.style.setProperty(property, value);
    workspace.trigger('css-change');
    expect(offset(panel)).toEqual(['-200px', '0px']);
    statusBar.style.removeProperty(property);
    statusBar.style.position = 'fixed';
    workspace.trigger('css-change');
    expect(offset(panel)).toEqual(['-200px', '45px']);
  }
  // A theme can move the fixed bar to the top; it must not consume the bottom workspace.
  statusBottom = statusHeight;
  workspace.trigger('css-change');
  expect(offset(panel)).toEqual(['-200px', '0px']);
  expect(panel.style.getPropertyValue('--claudian-zen-bottom-clearance')).toBe('0px');
  // A full-height side strip also must not collapse the panel's available height.
  statusHeight = 800;
  statusBottom = 800;
  workspace.trigger('css-change');
  expect(offset(panel)).toEqual(['-200px', '0px']);
  expect(panel.style.getPropertyValue('--claudian-zen-bottom-clearance')).toBe('0px');
  statusBar.remove();
  workspace.trigger('layout-change');
  expect(offset(panel)).toEqual(['-200px', '0px']);
  expect(savedPosition()).toEqual({ x: -0.2, y: 0 });
  expect(unobserve).toHaveBeenCalledWith(statusBar);

  // Menus opening downward stop above the bar where it lies under the panel.
  statusHeight = 45;
  document.body.appendChild(statusBar);
  workspace.trigger('layout-change');
  expect(offset(panel)).toEqual(['-200px', '45px']);
  drag(reopenedGrip, [0, 0], [0, -600]);
  expect(offset(panel)).toEqual(['-200px', '645px']);
  expect(panel.classList.contains('claudian-zen--opens-below')).toBe(true);
  // The composer's bottom sits at 155px: 645px to the workspace bottom, 45px of it under the bar.
  expect(panel.style.getPropertyValue('--claudian-zen-popup-room')).toBe('600px');
  // Every drop round-trips a real settings write, so a loaded runner can outlast the 5s default.
});

it('keeps the preview line on the main chat while a side chat is selected', async () => {
  const { tab, sessions, rightSplit, setCollapsed, sideChatChipHostEl } = await createChatWorkspaceFixture();
  tab.state.messages = [
    { id: 'u1', role: 'user', content: 'Remember A', timestamp: 1 },
    { id: 'a1', role: 'assistant', content: 'Noted A', assistantMessageId: 'checkpoint-1', timestamp: 2 },
  ];
  setCollapsed(rightSplit, true);
  const panel = zenPanel()!;
  await waitFor(() => expect(preview()).not.toBe(''));
  const mainPreview = preview();

  const sideChat = tab.controllers.sideChatController;
  const started = sideChat.handleCommandSubmission('Explore B', []);
  await waitFor(() => expect(sessions.some(session => session.requests.length > 0)).toBe(true));
  const sideSession = sessions.find(session => session.requests.length > 0)!;
  expect(sideChat.destination).toBe('side');
  // Releasing the submit key is what lets zen notice the new destination.
  fireEvent.keyUp(tab.dom.inputEl as unknown as HTMLElement, { key: 'Enter' });
  const sidePanel = panel.querySelector('.claudian-side-chat-panel')!;
  expect(sidePanel.classList.contains('claudian-hidden')).toBe(false);
  expect(within(sidePanel as HTMLElement).getByRole('heading')).toBeDefined();

  // Side activity stays in the side panel; the drawer never switches to it.
  sideSession.emitText('Side progress');
  await waitFor(() => expect(sideChat.runtime!.state.currentTextContent).toContain('Side progress'));
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(preview()).toBe(mainPreview);
  expect(panel.querySelector('.claudian-zen-destination')).toBeNull();

  const disclosure = within(panel).getByRole('button', { name: 'Show conversation' });
  fireEvent.click(disclosure);
  fireEvent.click(disclosure);
  expect(sideChat.destination).toBe('side');

  fireEvent.keyDown(tab.dom.inputEl as unknown as HTMLElement, { key: 'Escape' });
  expect(sideSession.cancelCalls).toBe(1);
  expect(tab.state.isStreaming).toBe(false);
  await started;
  expect(sideChat.destination).toBe('side');
  expect(preview()).toBe(mainPreview);

  // Collapsed, the side chip sits below the composer rather than between it and the drawer.
  sideChat.collapse();
  const chip = panel.querySelector('.claudian-side-chat')!;
  expect(chip.parentElement!.classList.contains('claudian-zen-side-chat-chip-slot')).toBe(true);
  expect(panel.querySelector('.claudian-zen-composer-frame')!.nextElementSibling).toBe(chip.parentElement);

  setCollapsed(rightSplit, false);
  expect(chip.parentElement).toBe(sideChatChipHostEl);
  // Three rendered-state waits plus a frame wait add up under a starved runner; bound them.
});

it('keeps the reader scroll intent through geometry-only scrolls after relocation', async () => {
  const { tab, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  const messagesEl = tab.dom.messagesEl;
  let grown = false;
  const geometry = useTranscriptGeometry(messagesEl, { rowHeight: row => (grown && row.dataset.messageId === 'a7' ? 600 : 100) });
  tab.state.messages = Array.from({ length: 8 }, (_, index) => [
    { id: `u${index}`, role: 'user' as const, content: `Question ${index}`, timestamp: testDate().getTime() },
    { id: `a${index}`, role: 'assistant' as const, content: `Answer ${index}`, timestamp: testDate().getTime() },
  ]).flat();
  tab.renderer.renderMessages(tab.state.messages, () => 'Welcome');
  setCollapsed(rightSplit, true);
  fireEvent.click(within(zenPanel()!).getByRole('button', { name: 'Show conversation' }));
  // The reader moved away from new output.
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = 300;
  fireEvent.scroll(messagesEl);

  setCollapsed(rightSplit, false);
  // Relocation reports the bottom before the transcript has its final layout.
  messagesEl.scrollTop = geometry.bottom();
  fireEvent.scroll(messagesEl);
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  grown = true;
  geometry.layout();

  expect(messagesEl.scrollTop).toBe(300);
});

it('keeps the last visible reading position when collapsing the sidebar hides the transcript', async () => {
  const { tab, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  seedHistory(tab);
  const messagesEl = tab.dom.messagesEl;
  let laidOut = true;
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, get: () => (laidOut ? 200 : 0) });
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, get: () => (laidOut ? 1000 : 0) });
  messagesEl.scrollTop = 800;
  fireEvent.scroll(messagesEl);
  // Collapsing hides the sidebar before zen reads it, and a hidden scroller reports no offset.
  const collapse = () => {
    laidOut = false;
    messagesEl.scrollTop = 0;
    setCollapsed(rightSplit, true);
    laidOut = true;
  };
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = 300;
  fireEvent.scroll(messagesEl);

  collapse();
  setCollapsed(rightSplit, false);
  expect(messagesEl.scrollTop).toBe(300);

  collapse();
  fireEvent.click(within(zenPanel()!).getByRole('button', { name: 'Show conversation' }));
  expect(messagesEl.scrollTop).toBe(300);
});

it('keeps a pending approval actionable while history is collapsed', async () => {
  const { tab, sessions, rightSplit, setCollapsed } = await createChatWorkspaceFixture();
  setCollapsed(rightSplit, true);
  const session = await sendFromZen(tab, sessions, 'Write a note');

  const approval = session.config.interactionPort.requestApproval({
    decisionOptions: approvalDecisionOptions(),
    description: 'Write a note', input: {}, interactionId: 'approval-1',
    kind: 'approval', sessionInstanceId: session.sessionInstanceId,
    toolName: 'Write', turnId: session.activeTurnId,
  }, new AbortController().signal);

  await waitFor(() => expect(preview()).toBe('Needs your input'));
  const panel = zenPanel()!;
  expect(within(panel).getByRole('status').textContent).toBe('Needs your input');
  expect(within(panel).getByRole('button', { name: 'Show conversation' }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(await within(panel).findByText('Allow once'));
  await expect(approval).resolves.toMatchObject({ value: 'Allow once' });
  await waitFor(() => expect(preview()).not.toBe('Needs your input'));
  session.complete();
});

it('presents one source across multiple views and hands over when it reopens', async () => {
  const fixture = await createChatWorkspaceFixture();
  const left = await fixture.addView('left');
  fixture.setCollapsed(fixture.rightSplit, true);
  fixture.setCollapsed(fixture.leftSplit, true);

  expect(document.querySelectorAll('.claudian-zen')).toHaveLength(1);
  expect(zenPanel()!.contains(fixture.tab.dom.inputComposerEl)).toBe(true);
  expect(zenPanel()!.contains(left.tab.dom.messagesWrapperEl)).toBe(false);

  fixture.setCollapsed(fixture.rightSplit, false);
  expect(fixture.tab.dom.inputComposerEl.parentElement).toBe(fixture.activeInputSlotEl);
  expect(zenPanel()!.contains(left.tab.dom.inputComposerEl)).toBe(true);
  expect(zenPanel()!.contains(left.tab.dom.messagesWrapperEl)).toBe(true);

  fixture.setCollapsed(fixture.rightSplit, true);
  expect(zenPanel()!.contains(left.tab.dom.inputComposerEl)).toBe(true);

  fixture.setCollapsed(fixture.leftSplit, false);
  fixture.workspace.trigger('active-leaf-change', left.leaf);
  fixture.setCollapsed(fixture.leftSplit, true);
  expect(zenPanel()!.contains(fixture.tab.dom.inputComposerEl)).toBe(true);
});

it('releases every moved node and subscription on close and disposal', async () => {
  const fixture = await createChatWorkspaceFixture();
  const { tab, rootEl, rightSplit, setCollapsed, view, zen, workspace } = fixture;
  setCollapsed(rightSplit, true);
  expect(zenPanel()).not.toBeNull();

  view['stopZenModeSource']();
  expect(zenPanel()).toBeNull();
  expect(rootEl.classList.contains('claudian-zen-host')).toBe(false);
  expect(tab.dom.inputComposerEl.parentElement).toBe(fixture.activeInputSlotEl);
  expect(tab.dom.contentEl.firstElementChild).toBe(tab.dom.messagesWrapperEl);

  view['startZenModeSource']();
  expect(zenPanel()).not.toBeNull();
  zen.dispose();
  expect(zenPanel()).toBeNull();
  view['sessions'].dispose();
  expect(workspace.listenerCount()).toBe(0);
  expect(screen.queryByRole('region', { name: 'Claudian chat' })).toBeNull();
});

it('resizes the expanded history height by its top handle, respects workspace bounds, and remembers it', async () => {
  // jsdom lacks PointerEvent, so fireEvent would dispatch plain events without pointer coordinates.
  const originalPointerEvent = window.PointerEvent;
  window.PointerEvent = class extends MouseEvent {
    readonly pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  } as unknown as typeof PointerEvent;
  cleanups.push(() => { window.PointerEvent = originalPointerEvent; });

  const { tab, rootEl, rightSplit, setCollapsed, settingsCoordinator, noteEditor } = await createChatWorkspaceFixture();
  seedHistory(tab);

  Object.defineProperty(rootEl, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(rootEl, 'clientHeight', { configurable: true, value: 800 });
  vi.spyOn(rootEl, 'getBoundingClientRect').mockImplementation(() => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 800, height: 800 } as DOMRect));

  const stubPanel = (panel: HTMLElement) => {
    const parsePx = (value: string, fallback: number) => {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    const panelWidth = 600;
    const offsetX = () => parsePx(panel.style.getPropertyValue('--claudian-zen-offset-x'), 0);
    const offsetY = () => parsePx(panel.style.getPropertyValue('--claudian-zen-offset-y'), 0);
    const isExpanded = () => panel.classList.contains('claudian-zen--expanded');
    const historyHeight = () => isExpanded()
      ? parsePx(panel.style.getPropertyValue('--claudian-zen-history-height'), 220)
      : 0;
    const composerHeight = 60;
    const chromeHeight = 80; // composer + padding
    const totalHeight = () => isExpanded() ? chromeHeight + historyHeight() : 100;
    const center = () => 500 + offsetX();
    const bottom = () => 800 - offsetY();
    vi.spyOn(panel, 'getBoundingClientRect').mockImplementation(() => {
      const height = totalHeight();
      const left = center() - panelWidth / 2;
      return { left, right: left + panelWidth, width: panelWidth, top: bottom() - height, bottom: bottom(), height } as DOMRect;
    });
    vi.spyOn(panel.querySelector<HTMLElement>('.claudian-zen-history')!, 'getBoundingClientRect')
      .mockImplementation(() => {
        const height = historyHeight();
        const width = panelWidth * 0.9;
        const left = center() - width / 2;
        const histBottom = bottom() - composerHeight;
        return { left, right: left + width, width, top: histBottom - height, bottom: histBottom, height } as DOMRect;
      });
    vi.spyOn(panel.querySelector<HTMLElement>('.claudian-zen-composer')!, 'getBoundingClientRect')
      .mockImplementation(() => {
        const left = center() - panelWidth / 2;
        return { left, right: left + panelWidth, width: panelWidth, top: bottom() - composerHeight, bottom: bottom(), height: composerHeight } as DOMRect;
      });
    vi.spyOn(panel.querySelector<HTMLElement>('.claudian-zen-drawer')!, 'getBoundingClientRect')
      .mockImplementation(() => {
        const height = isExpanded() ? historyHeight() : 24;
        const width = panelWidth * 0.9;
        const left = center() - width / 2;
        const drawerBottom = bottom() - composerHeight;
        return { left, right: left + width, width, top: drawerBottom - height, bottom: drawerBottom, height } as DOMRect;
      });
  };

  const committedHeight = async () => {
    await settingsCoordinator.persistCurrent();
    return settingsCoordinator.getCommittedSettings().zenModeHistoryHeight;
  };
  const committedPosition = async () => {
    await settingsCoordinator.persistCurrent();
    return settingsCoordinator.getCommittedSettings().zenModePosition;
  };
  const drag = (handle: HTMLElement, from: [number, number], to: [number, number]) => {
    fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: from[0], clientY: from[1] });
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: to[0], clientY: to[1] });
    fireEvent.pointerUp(handle, { pointerId: 7, clientX: to[0], clientY: to[1] });
  };

  setCollapsed(rightSplit, true);
  let panel = zenPanel()!;
  stubPanel(panel);

  // Height handle is unavailable while history is collapsed.
  expect(within(panel).queryByRole('button', { name: 'Resize chat panel height' })).toBeNull();

  // Expand history to expose the height handle.
  fireEvent.click(within(panel).getByRole('button', { name: 'Show conversation' }));
  const topHandle = within(panel).getByRole('button', { name: 'Resize chat panel height' });
  expect(topHandle.tagName).toBe('BUTTON');
  expect(topHandle.getAttribute('type')).toBe('button');
  expect(await axe(topHandle)).toHaveNoViolations();

  // jsdom has no pointer capture. The browser needs it to deliver releases over widget frames.
  topHandle.setPointerCapture = vi.fn();
  // Docked drag up increases history height, leaves position docked, and keeps history open on outside release.
  drag(topHandle, [500, 520], [500, 400]); // +120 from 220 -> 340
  expect(topHandle.setPointerCapture).toHaveBeenCalledWith(7);
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('340px');
  expect(panel.classList.contains('claudian-zen--expanded')).toBe(true);
  expect(panel.style.getPropertyValue('--claudian-zen-offset-x')).toBe('0px');
  expect(panel.style.getPropertyValue('--claudian-zen-offset-y')).toBe('0px');
  expect(await committedPosition()).toBeNull();
  expect(await committedHeight()).toBe(340);

  // Clamp docked height to [120, availableHeight = 800 - 80 = 720].
  drag(topHandle, [500, 400], [500, -200]);
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('720px');
  drag(topHandle, [500, 0], [500, 750]);
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('120px');

  // Floating drag respects reduced available height without changing saved position.
  const grip = within(panel).getByRole('button', { name: 'Move chat panel' });
  drag(grip, [500, 700], [400, 500]); // offset (-100, 200) -> available height = 800 - 200 - 80 = 520
  expect(panel.style.getPropertyValue('--claudian-zen-offset-x')).toBe('-100px');
  expect(panel.style.getPropertyValue('--claudian-zen-offset-y')).toBe('200px');
  drag(topHandle, [400, 420], [400, -200]);
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('520px');
  expect(await committedHeight()).toBe(520);
  expect(await committedPosition()).toEqual({ x: -0.1, y: 0.25 });

  // Reattaching restores the remembered history height.
  setCollapsed(rightSplit, false);
  noteEditor.focus();
  setCollapsed(rightSplit, true);
  panel = zenPanel()!;
  stubPanel(panel);
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('520px');

  // Keyboard resize and reset.
  const reopenedTop = within(panel).getByRole('button', { name: 'Resize chat panel height' });
  reopenedTop.focus();
  expect(document.activeElement).toBe(reopenedTop);
  fireEvent.keyDown(reopenedTop, { key: 'ArrowDown' });
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('504px');
  fireEvent.keyDown(reopenedTop, { key: 'ArrowDown', shiftKey: true });
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('440px');
  fireEvent.keyDown(reopenedTop, { key: 'ArrowUp' });
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('456px');
  expect(await committedHeight()).toBe(456);

  // Home resets height to stylesheet default.
  fireEvent.keyDown(reopenedTop, { key: 'Home' });
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('');
  expect(await committedHeight()).toBeNull();

  // Double-click resets height to stylesheet default.
  fireEvent.keyDown(reopenedTop, { key: 'ArrowUp', shiftKey: true });
  expect(await committedHeight()).toBe(284);
  fireEvent.dblClick(reopenedTop);
  expect(panel.style.getPropertyValue('--claudian-zen-history-height')).toBe('');
  expect(await committedHeight()).toBeNull();

  // Detaching during an active resize clears host state and stops reacting to document pointer moves.
  reopenedTop.setPointerCapture = vi.fn();
  fireEvent.pointerDown(reopenedTop, { button: 0, pointerId: 9, clientX: 400, clientY: 320 });
  expect(panel.classList.contains('claudian-zen--resizing')).toBe(true);
  expect(rootEl.classList.contains('claudian-zen-host--resizing')).toBe(true);
  setCollapsed(rightSplit, false);
  expect(rootEl.classList.contains('claudian-zen-host--resizing')).toBe(false);
  fireEvent.pointerMove(document, { pointerId: 9, clientX: 400, clientY: 160 });
  expect(settingsCoordinator.getCommittedSettings().zenModeHistoryHeight).toBeNull();
});

describe('dragging the preview line into the composer', () => {
  // jsdom has no layout: the composer sits right below the line.
  const COMPOSER = { left: 208, right: 792, top: 680, bottom: 740, width: 584, height: 60 } as DOMRect;
  const ON_COMPOSER = [500, 710] as const;
  const LINE_START = [300, 660] as const;

  async function openPanel() {
    const fixture = await createChatWorkspaceFixture();
    fixture.view['wireEventHandlers']();
    seedHistory(fixture.tab);
    let composer = COMPOSER;
    const resizeComposer = (top: number) => { composer = { ...COMPOSER, top, height: COMPOSER.bottom - top }; };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('claudian-zen-composer-frame') ? composer : new DOMRect();
    });
    const createNew = vi.spyOn(fixture.view['tabManager']!, 'createNewConversation').mockResolvedValue();
    fixture.setCollapsed(fixture.rightSplit, true);
    const panel = zenPanel()!;
    const line = within(panel).getByRole('button', { name: 'Show conversation' });
    // jsdom has no pointer capture. The browser needs it to deliver moves and the release over widget frames.
    line.setPointerCapture = vi.fn();
    const press = ([x, y]: readonly [number, number] = LINE_START) => firePointer('pointerDown', line, y, x);
    const move = ([x, y]: readonly [number, number]) => firePointer('pointerMove', line, y, x);
    /** The browser follows a captured release with a click on the pressed control. */
    const release = ([x, y]: readonly [number, number]) => {
      firePointer('pointerUp', line, y, x);
      fireEvent.click(line, { detail: 1 });
    };
    const offer = () => within(panel).queryByText('New conversation');
    const isExpanded = () => line.getAttribute('aria-expanded') === 'true';
    return { ...fixture, panel, line, createNew, press, move, release, offer, isExpanded, resizeComposer };
  }

  it('starts a new conversation on a drop, and only offers it while dragging', async () => {
    const { tab, line, createNew, press, move, release, offer, isExpanded } = await openPanel();
    expect(offer()).toBeNull();

    press();
    move([303, 661]);
    expect(offer()).toBeNull();
    move([400, 650]);
    expect(offer()).not.toBeNull();
    expect(line.setPointerCapture).toHaveBeenCalled();
    move(ON_COMPOSER);
    expect(createNew).not.toHaveBeenCalled();
    release(ON_COMPOSER);

    expect(createNew).toHaveBeenCalledTimes(1);
    expect(offer()).toBeNull();
    expect(isExpanded()).toBe(false);
    await waitFor(() => expect((tab.dom.inputEl as unknown as HTMLElement).contains(document.activeElement)).toBe(true));
  });

  it('returns the line on a release elsewhere, and keeps clicks opening the transcript', async () => {
    const { line, createNew, press, move, release, offer, isExpanded } = await openPanel();

    press();
    move(ON_COMPOSER);
    move([500, 400]);
    release([500, 400]);
    expect(offer()).toBeNull();
    expect(createNew).not.toHaveBeenCalled();
    expect(isExpanded()).toBe(false);

    // A press that barely moves is still a click.
    press();
    move([302, 660]);
    release([302, 660]);
    expect(isExpanded()).toBe(true);
    fireEvent.click(line);
    expect(isExpanded()).toBe(false);

    // The browser sends no click after some drags; the next keyboard activation must still work.
    press();
    move([500, 400]);
    firePointer('pointerUp', line, 400, 500);
    fireEvent.click(line, { detail: 0 });
    expect(isExpanded()).toBe(true);
  });

  it('ignores a slip from the bottom edge of the line into the composer', async () => {
    const { createNew, press, move, release, offer } = await openPanel();
    press([300, 676]);
    move([302, 684]);
    expect(offer()).not.toBeNull();
    release([302, 684]);
    expect(createNew).not.toHaveBeenCalled();

    press([300, 676]);
    move(ON_COMPOSER);
    release(ON_COMPOSER);
    expect(createNew).toHaveBeenCalledTimes(1);
  });

  it('ignores a release the composer shrank away from while the pointer was still', async () => {
    const { createNew, press, move, release, resizeComposer } = await openPanel();
    press();
    move([500, 690]);
    // A queued follow-up starting removes its strip from the top of the composer.
    resizeComposer(700);
    release([500, 690]);
    expect(createNew).not.toHaveBeenCalled();
  });

  it('cancels with Escape without stopping the running turn', async () => {
    const { tab, sessions, createNew, line, press, move, release, offer } = await openPanel();
    const session = await sendFromZen(tab, sessions, 'Keep working');
    line.focus();
    press();
    move(ON_COMPOSER);
    expect(offer()).not.toBeNull();

    fireEvent.keyDown(line, { key: 'Escape' });
    expect(offer()).toBeNull();
    release(ON_COMPOSER);
    expect(createNew).not.toHaveBeenCalled();
    expect(session.cancelCalls).toBe(0);

    // Escape belongs to the chat again once the drag is over.
    fireEvent.keyDown(line, { key: 'Escape' });
    await waitFor(() => expect(session.cancelCalls).toBe(1));
  });

  it('abandons the drag when the panel or its transcript changes underneath', async () => {
    const { tab, panel, scopes, createNew, press, move, release, offer, rightSplit, setCollapsed } = await openPanel();
    press();
    move(ON_COMPOSER);
    expect(offer()).not.toBeNull();
    tab.state.clearMessages();
    await waitFor(() => expect(offer()).toBeNull());
    release(ON_COMPOSER);

    seedHistory(tab);
    await waitFor(() => expect(panel.querySelector('.claudian-zen-drawer')!.classList.contains('claudian-hidden')).toBe(false));
    press();
    move(ON_COMPOSER);
    expect(offer()).not.toBeNull();
    setCollapsed(rightSplit, false);
    firePointer('pointerUp', document, ON_COMPOSER[1], ON_COMPOSER[0]);
    expect(createNew).not.toHaveBeenCalled();
    expect(scopes).toHaveLength(0);
  });
});

it('announces the current error when the same zen panel binds another failed session', async () => {
  const host = document.body.createDiv();
  const panel = new ZenModePanel(host, { keymap: null, parentScope: new Scope(),
    historyExpanded: false, position: null, onPositionChange() {}, historyHeight: null, onHistoryHeightChange() {}, onHistoryExpandedChange() {}, onNewConversation() {} });
  cleanups.push(() => panel.destroy());
  const source = (message: string): ZenPresentationPort => {
    const state = new ChatState();
    state.addMessage({ id: 'prompt', role: 'user', content: 'Please help', timestamp: testDate().getTime() });
    state.addMessage({ id: 'reply', role: 'assistant', content: message, timestamp: testDate().getTime() });
    state.recordActivity({ kind: 'error', message });
    return { state, window, hasInputRow: true, subscribeActivity: listener => state.subscribeActivity(listener),
      captureScroll: () => ({ revision: 0, top: 0, follow: false }), restoreScroll() {} };
  };
  const first = source('Provider overloaded');
  const second = source('Authentication expired');
  panel.bind(first, 'claude');
  const status = within(host).getByRole('status');
  expect(status.textContent).toBe('Error: Provider overloaded');
  panel.bind(second, 'claude');
  expect(status.textContent).toBe('Error: Authentication expired');
  expect(within(host).getByRole('button', { name: 'Show conversation', description: 'Error: Authentication expired' })).toBeDefined();
  expect(await axe(host)).toHaveNoViolations();

  const mutations = new MutationObserver(() => undefined);
  mutations.observe(status, { childList: true, characterData: true, subtree: true });
  vi.useFakeTimers();
  try {
    panel.bind(second, 'claude');
    vi.advanceTimersByTime(50);
    expect(status.textContent).toBe('Error: Authentication expired');
    expect(mutations.takeRecords()).toHaveLength(0);
  } finally {
    mutations.disconnect(); vi.useRealTimers();
  }
});
