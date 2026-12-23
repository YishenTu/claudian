/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import {
  createHarness,
  releaseSideChatHarnesses,
} from '@test/helpers/features/chat/SideChatDOMHarness';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  return releaseSideChatHarnesses();
});

/** Mounts the harness's real tab, whose selection actions, drafts and side chat are the ones under test. */
async function mountTab(options: Parameters<typeof createHarness>[0] = {}) {
  const harness = await createHarness(options);
  const { tab, backend } = harness;
  document.body.append(tab.dom.contentEl, tab.dom.inputComposerEl);
  for (const message of tab.state.messages) tab.renderer.addMessage(message);
  const composer = within(tab.dom.inputComposerEl);
  const selectReply = () => {
    const reply = tab.dom.messagesEl.querySelector<HTMLElement>('.claudian-message-assistant')!;
    const range = document.createRange();
    range.selectNodeContents(reply);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    // jsdom has no layout; supply Chromium's rendered selection text at the browser boundary.
    vi.spyOn(selection, 'toString').mockReturnValue('Noted A');
    fireEvent.mouseUp(reply);
  };
  return {
    backend, composer, selectReply, tab,
    input: tab.dom.inputEl,
    sideChat: tab.controllers.sideChatController,
    askInSideChat() {
      selectReply();
      fireEvent.click(screen.getByRole('button', { name: 'Ask in side chat' }));
    },
    collapse: () => fireEvent.click(composer.getByRole('button', { name: 'Collapse' })),
  };
}

it('opens a side chat holding only the quote, then forks from the reply that was latest at the click', async () => {
  const buildForkProviderState = vi.fn((sessionId: string, resumeAt: string) => ({ forkSource: { resumeAt, sessionId } }));
  const { askInSideChat, backend, collapse, composer, input, sideChat, tab } = await mountTab({ buildForkProviderState });
  input.value = 'Unsent main draft';

  askInSideChat();
  await waitFor(() => expect(input.value).toBe('> Noted A\n\n'));
  expect(composer.getByRole('heading', { name: 'Side chat' })).toBeTruthy();
  expect(document.activeElement).toBe(composer.getByRole('textbox', { name: 'Side chat message' }));
  expect(sideChat.isWorking).toBe(false);
  expect(backend.sessions).toHaveLength(0);

  collapse();
  expect(input.value).toBe('Unsent main draft');
  expect(composer.getByRole('textbox', { name: 'Message' })).toBeTruthy();
  // An unused side chat is waiting for its first question, not busy.
  expect(screen.getByRole('button', { name: 'Side chat' }).getAttribute('title')).toBe('Side chat');

  tab.state.messages = [...tab.state.messages,
    { ...tab.state.messages[0], id: 'u2', content: 'Later question' },
    { ...tab.state.messages[1], id: 'a2', content: 'Later reply', assistantMessageId: 'checkpoint-2' }];
  sideChat.expand();
  input.value += 'What does this mean?';
  const request = backend.nextRequest(candidate => candidate.toolPolicy.kind === 'provider-default');
  const sent = tab.controllers.inputController.sendMessage();
  expect((await request).input).toEqual([{ text: '> Noted A\n\nWhat does this mean?', type: 'text' }]);
  expect(backend.latest.config.resumeSeed).toEqual({
    providerState: { forkSource: { resumeAt: 'checkpoint-1', sessionId: 'main-session' } },
  });
  backend.latest.establishChild('child-session');
  backend.latest.complete();
  await sent;
});

it('names the composer for its destination before it has been focused', async () => {
  const { composer, sideChat } = await mountTab();
  await sideChat.open();
  expect(composer.getByRole('textbox', { name: 'Side chat message' })).toBeTruthy();
  sideChat.collapse();
  expect(composer.getByRole('textbox', { name: 'Message' })).toBeTruthy();
});

it('reopens the existing side chat and adds the quote to its draft', async () => {
  const { askInSideChat, collapse, composer, input, sideChat } = await mountTab();
  askInSideChat();
  await waitFor(() => expect(input.value).toBe('> Noted A\n\n'));
  const child = sideChat.runtime;
  input.value = 'Unsent side draft';
  collapse();
  input.value = 'Unsent main draft';

  askInSideChat();
  await waitFor(() => expect(input.value).toBe('Unsent side draft\n\n> Noted A\n\n'));
  expect(sideChat.runtime).toBe(child);
  expect(composer.getAllByRole('heading', { name: 'Side chat' })).toHaveLength(1);
  collapse();
  expect(input.value).toBe('Unsent main draft');
});

it('leaves the main composer alone when the conversation has no completed reply', async () => {
  const { askInSideChat, input, sideChat } = await mountTab({ checkpoint: null });
  const opening = vi.spyOn(sideChat, 'open');
  input.value = 'Unsent main draft';

  askInSideChat();
  await expect(opening.mock.results[0].value).resolves.toBe(false);
  expect(sideChat.runtime).toBeNull();
  expect(input.value).toBe('Unsent main draft');
});

it('opens nothing when its composer goes away while the source is captured', async () => {
  const { controller, tab } = await createHarness();
  const held = deferred<void>();
  const coordinator = tab.executionCoordinator;
  const resolveForkSource = coordinator.resolveForkSource.bind(coordinator);
  vi.spyOn(coordinator, 'resolveForkSource')
    .mockImplementationOnce(async (...args) => { await held.promise; return resolveForkSource(...args); });

  const opening = controller.open();
  controller.detachPresentation();
  held.resolve();

  expect(await opening).toBe(false);
  expect(controller.runtime).toBeNull();
});

it('offers both actions accessibly beside each other', async () => {
  const { selectReply, tab } = await mountTab();
  selectReply();
  expect(screen.getByRole('button', { name: 'Quote' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Ask in side chat' })).toBeTruthy();
  expect(await axe(tab.dom.messagesEl.parentElement!)).toHaveNoViolations();
});

it('offers only Quote when the provider has no side chat', async () => {
  const { selectReply } = await mountTab({ supportsFork: false });
  selectReply();
  expect(screen.getByRole('button', { name: 'Quote' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Ask in side chat' })).toBeNull();
});
