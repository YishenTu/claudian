/** @vitest-environment jsdom */

import { fireEvent, within } from '@testing-library/dom';

import { SidebarPeek } from '@/features/chat/view/SidebarPeek';
import { ToolbarMenu } from '@/shared/toolbar/ToolbarMenu';

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

it('stays open while a popover opened from the sidebar is in use, and closes after it', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const containerEl = document.body.createDiv();
  const edgeEl = containerEl.createEl('button', { text: 'Edge' });
  const sidebarEl = containerEl.createDiv();
  const menu = new ToolbarMenu(sidebarEl, {
    anchorCls: 'usage', menuLabel: 'Usage', popupRole: 'dialog', closeOnSelect: false,
    floatingLayer: document.body.createDiv(), onOpen: () => undefined,
  });
  const peek = new SidebarPeek({ containerEl, sidebarEl, edgeEl }, { onOpen: () => undefined, isDragging: () => false }, { armed: true });
  onTestFinished(() => peek.dispose());

  fireEvent.click(edgeEl);
  menu.open();
  const dialog = within(document.body).getByRole('dialog', { name: 'Usage' });
  fireEvent.pointerLeave(sidebarEl);
  fireEvent.pointerDown(dialog);
  vi.advanceTimersByTime(5_000);
  expect(peek.isOpen).toBe(true);

  menu.close(false);
  vi.advanceTimersByTime(5_000);
  expect(peek.isOpen).toBe(false);
});
