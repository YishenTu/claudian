/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import {
  createHarness,
  releaseSideChatHarnesses,
} from '@test/helpers/features/chat/SideChatDOMHarness';
import { fireEvent, within } from '@testing-library/dom';

import type { ImageAttachment } from '@/core/types';
import { createQueuedMessage } from '@/features/chat/state/chatTurnRequest';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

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
  // The collapsed side chat's chip has the same name as the selection action.
  const transcript = within(tab.dom.messagesEl.parentElement!);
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
    backend, composer, selectReply, tab, transcript,
    input: tab.dom.inputEl,
    sideChat: tab.controllers.sideChatController,
    askInSideChat() {
      selectReply();
      fireEvent.click(transcript.getByRole('button', { name: 'Side chat' }));
    },
    collapse: () => fireEvent.click(composer.getByRole('button', { name: 'Collapse' })),
  };
}

const image: ImageAttachment = { id: 'draft-image', name: 'draft.png', mediaType: 'image/png', data: 'aW1hZ2U=', size: 5, source: 'paste' };

/** Replaces the composer text the way typing does. */
function type(input: ComposerInputElement, text: string): void {
  input.value = text;
  fireEvent.input(input);
}

it('prefills a side command with only the quote, then gives the main draft back when it is sent', async () => {
  const { askInSideChat, backend, collapse, composer, input, sideChat, tab } = await mountTab();
  tab.controllers.drafts.restore('main', { content: 'Unsent main draft', images: [image] });

  askInSideChat();
  expect(input.value).toBe('/side > Noted A\n\n');
  expect(tab.controllers.drafts.capture('main').images).toEqual([]);
  expect(document.activeElement).toBe(composer.getByRole('textbox', { name: 'Message' }));
  expect(sideChat.runtime).toBeNull();

  type(input, `${input.value}What does this mean?`);
  const request = backend.nextRequest(candidate => candidate.toolPolicy.kind === 'provider-default');
  const sent = tab.controllers.inputController.sendMessage();
  expect((await request).input).toEqual([{ text: '> Noted A\n\nWhat does this mean?', type: 'text' }]);
  backend.latest.establishChild('child-session');
  backend.latest.complete();
  await sent;

  expect(sideChat.destination).toBe('side');
  expect(input.value).toBe('');
  expect(composer.getByRole('textbox', { name: 'Side chat message' })).toBeTruthy();
  collapse();
  expect(tab.controllers.drafts.capture('main')).toEqual({ content: 'Unsent main draft', images: [image] });
  expect(composer.getByRole('textbox', { name: 'Message' })).toBeTruthy();
});

it('gives the main draft back when the prefilled command is cleared', async () => {
  const { askInSideChat, input } = await mountTab();
  input.value = 'Unsent main draft';
  askInSideChat();

  type(input, '');
  expect(input.value).toBe('Unsent main draft');
  type(input, '');
  expect(input.value).toBe('');
});

it('collects further quotes in a side command that has not been sent', async () => {
  const { askInSideChat, input } = await mountTab();
  input.value = 'Unsent main draft';
  askInSideChat();
  askInSideChat();
  expect(input.value).toBe('/side > Noted A\n\n> Noted A\n\n');

  type(input, '');
  expect(input.value).toBe('Unsent main draft');
});

it('keeps the main draft out of a side command that could not start', async () => {
  const { askInSideChat, input, sideChat, tab } = await mountTab({ checkpoint: null });
  input.value = 'Unsent main draft';
  askInSideChat();

  await tab.controllers.inputController.sendMessage();
  expect(sideChat.runtime).toBeNull();
  expect(input.value).toBe('/side > Noted A\n\n');
  type(input, '');
  expect(input.value).toBe('Unsent main draft');
});

it('gives the main draft back when removing an attachment empties the side command', async () => {
  const { askInSideChat, composer, input, tab } = await mountTab();
  input.value = 'Unsent main draft';
  askInSideChat();
  tab.ui.imageContextManager!.setImages([image]);
  type(input, '');
  expect(input.value).toBe('');

  fireEvent.click(composer.getByRole('button', { name: /^Remove .*draft\.png/ }));
  expect(input.value).toBe('Unsent main draft');
});

it('keeps main input returned by the queue out of a pending side command', async () => {
  const { askInSideChat, input, tab } = await mountTab();
  const { queue } = tab.controllers.inputController;
  queue.enqueue(createQueuedMessage('Queued follow-up', { text: 'Queued follow-up', images: [image] }));
  askInSideChat();

  queue.withdrawToComposer();
  expect(tab.controllers.drafts.capture('main')).toMatchObject({ content: '/side > Noted A\n\n', images: [] });
  type(input, '');
  expect(tab.controllers.drafts.capture('main')).toEqual({ content: 'Queued follow-up', images: [image] });
});

it('keeps the draft set aside when a restored prompt replaces the side command', async () => {
  const { askInSideChat, input, tab } = await mountTab();
  input.value = 'Unsent main draft';
  askInSideChat();

  tab.controllers.drafts.restore('main', { content: 'Rewound prompt' }, { focus: true, notify: true });
  expect(input.value).toBe('Rewound prompt');
  type(input, '');
  expect(input.value).toBe('Unsent main draft');
});

it('adds the quote to the draft of an existing side chat', async () => {
  const { askInSideChat, backend, collapse, input, sideChat, tab } = await mountTab();
  const request = backend.nextRequest(candidate => candidate.toolPolicy.kind === 'provider-default');
  input.value = '/side Explore B';
  const sent = tab.controllers.inputController.sendMessage();
  await request;
  backend.latest.establishChild('child-session');
  backend.latest.complete();
  await sent;
  input.value = 'Unsent side draft';
  collapse();
  input.value = 'Unsent main draft';

  askInSideChat();
  expect(sideChat.destination).toBe('side');
  expect(input.value).toBe('Unsent side draft\n\n> Noted A\n\n');
  collapse();
  expect(input.value).toBe('Unsent main draft');
});

it('offers both actions accessibly beside each other', async () => {
  const { selectReply, tab, transcript } = await mountTab();
  selectReply();
  expect(transcript.getByRole('button', { name: 'Quote' })).toBeTruthy();
  expect(transcript.getByRole('button', { name: 'Side chat' })).toBeTruthy();
  expect(await axe(tab.dom.messagesEl.parentElement!)).toHaveNoViolations();
});

it('offers only Quote when the provider has no side chat', async () => {
  const { selectReply, transcript } = await mountTab({ supportsFork: false });
  selectReply();
  expect(transcript.getByRole('button', { name: 'Quote' })).toBeTruthy();
  expect(transcript.queryByRole('button', { name: 'Side chat' })).toBeNull();
});
