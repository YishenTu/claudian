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
