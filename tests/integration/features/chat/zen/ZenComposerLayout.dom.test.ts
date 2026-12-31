/** @vitest-environment jsdom */
import { nextAnimationFrame } from '@test/helpers/dom/animationFrames';
import { waitFor, within } from '@testing-library/dom';

import { ZenComposerLayout } from '@/features/chat/zen/ZenComposerLayout';

it('hides history when the incoming composer already shows a prompt and restores it on return', async () => {
  const host = document.body.createDiv();
  const composerEl = host.createDiv();
  const sessionsEl = host.createDiv();
  const button = sessionsEl.createEl('button', { text: 'Chat history', attr: { type: 'button' } });
  const history = () => within(sessionsEl).queryByRole('button', { name: 'Chat history' });
  const editor = composerEl.createDiv();
  const prompt = document.createElement('div');
  const layout = new ZenComposerLayout({ composerEl, sessionsEl }, {
    hasInputRow: () => composerEl.firstElementChild === editor,
    closeHistoryMenu() {},
  });
  try {
    // Finish the initial layout. Only the slot changes during the swap, with no editor or toolbar updates.
    await nextAnimationFrame();
    expect(history()).toBe(button);

    composerEl.replaceChildren(prompt);
    await waitFor(() => expect(history()).toBeNull());

    composerEl.replaceChildren(editor);
    await waitFor(() => expect(history()).toBe(button));
  } finally {
    layout.destroy();
    host.remove();
  }
});

it('aligns the history button with the controls row and inner input wrapper across zen layouts', async () => {
  const frameEl = document.body.createDiv({ cls: 'claudian-zen-composer-frame' });
  const sessionsEl = frameEl.createDiv({ cls: 'claudian-zen-sessions-slot' });
  const composerEl = frameEl.createDiv({ cls: 'claudian-zen-composer' });
  const wrapperEl = composerEl.createDiv({ cls: 'claudian-input-wrapper' });
  const contextRow = wrapperEl.createDiv({ cls: 'claudian-context-row' });
  wrapperEl.createDiv({ cls: 'claudian-composer-editor' });
  const toolbarEl = wrapperEl.createDiv({ cls: 'claudian-input-toolbar' });

  let frameBottom = 40;
  let wrapperInset = 0;
  let toolbarTop = 4;
  const toolbarHeight = 32;
  vi.spyOn(frameEl, 'getBoundingClientRect').mockImplementation(() => ({
    top: 0, bottom: frameBottom, height: frameBottom, width: 400, left: 0, right: 400, x: 0, y: 0, toJSON: () => ({}),
  }));
  vi.spyOn(wrapperEl, 'getBoundingClientRect').mockImplementation(() => ({
    top: wrapperInset, bottom: frameBottom - wrapperInset, height: frameBottom - 2 * wrapperInset,
    width: 400 - 2 * wrapperInset, left: wrapperInset, right: 400 - wrapperInset, x: wrapperInset, y: wrapperInset, toJSON: () => ({}),
  }));
  vi.spyOn(toolbarEl, 'getBoundingClientRect').mockImplementation(() => ({
    top: toolbarTop, bottom: toolbarTop + toolbarHeight, height: toolbarHeight, width: 140, left: 250, right: 390, x: 250, y: toolbarTop, toJSON: () => ({}),
  }));

  const layout = new ZenComposerLayout({ composerEl, sessionsEl }, {
    hasInputRow: () => true,
    closeHistoryMenu() {},
  });
  try {
    // Unstacked single-row pill (40px tall): toolbar centered at y=20 -> 20px from bottom, 0px start inset.
    await nextAnimationFrame();
    expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-center')).toBe('20px');
    expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-start')).toBe('');

    // Stacked with a 1-line selection chip (70px tall): toolbar at y=37..69 (center 53) -> 17px from bottom.
    frameBottom = 70;
    toolbarTop = 37;
    contextRow.addClass('has-content');
    await waitFor(() => expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-center')).toBe('17px'));

    // Expanded to 2 chip lines (100px tall): toolbar stays on line 1 (y=37..69, center 53) -> 47px from bottom.
    frameBottom = 100;
    toolbarTop = 37;
    contextRow.addClass('claudian-context-row--expanded');
    await waitFor(() => expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-center')).toBe('47px'));

    // Expanded side chat adds 1px border + 8px padding around the inner composer: leading offset tracks 9px.
    wrapperInset = 9;
    frameBottom = 160;
    toolbarTop = 118;
    wrapperEl.addClass('claudian-side-chat-expanded');
    await waitFor(() => expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-start')).toBe('9px'));
    expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-center')).toBe('26px');
  } finally {
    layout.destroy();
    expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-center')).toBe('');
    expect(sessionsEl.style.getPropertyValue('--claudian-zen-sessions-start')).toBe('');
    frameEl.remove();
  }
});

it('makes room for Mail only while mail is unread or its list is open', async () => {
  const host = document.body.createDiv();
  const sessionsEl = host.createDiv();
  const composerEl = host.createDiv();
  const mail = sessionsEl.createEl('button', { cls: 'claudian-inbox-btn', text: 'Mail', attr: { type: 'button', 'aria-expanded': 'false' } });
  const history = sessionsEl.createEl('button', { cls: 'claudian-history-btn', text: 'Chat history', attr: { type: 'button' } });
  const layout = new ZenComposerLayout({ composerEl, sessionsEl }, { hasInputRow: () => true, closeHistoryMenu() {} });
  const showsMail = () => sessionsEl.hasClass('claudian-zen-sessions-slot--mail');
  try {
    await nextAnimationFrame();
    expect(showsMail()).toBe(false);

    mail.addClass('claudian-inbox-unread');
    await waitFor(() => expect(showsMail()).toBe(true));

    // Reading the last letter keeps the button until its list closes, then hands its focus on.
    mail.setAttribute('aria-expanded', 'true');
    mail.removeClass('claudian-inbox-unread');
    await nextAnimationFrame();
    await nextAnimationFrame();
    expect(showsMail()).toBe(true);
    mail.focus();
    mail.setAttribute('aria-expanded', 'false');
    await waitFor(() => expect(showsMail()).toBe(false));
    expect(document.activeElement).toBe(history);

    mail.addClass('claudian-inbox-unread');
    await waitFor(() => expect(showsMail()).toBe(true));
  } finally {
    layout.destroy();
    host.remove();
  }
  expect(showsMail()).toBe(false);
});
