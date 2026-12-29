import { type Menu, setIcon } from 'obsidian';

import { bindMenuToggle } from '@/features/chat/utils/bindMenuToggle';

/**
 * Opens a menu at the pointer, or under `anchorEl` for keyboard use, in the window that shows the anchor so a
 * popped-out view's menu stays there. A keyboard-chosen menu item's target is the closing menu, so the anchor is
 * the element the follow-up acts on.
 */
export function showMenuAt(menu: Menu, anchorEl: HTMLElement, event?: MouseEvent | KeyboardEvent): void {
  if (event && 'clientX' in event) {
    menu.showAtMouseEvent(event);
    return;
  }
  const rect = anchorEl.getBoundingClientRect();
  menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchorEl.ownerDocument);
}

/** A section header's icon button; keyboard activation passes no event, so its menu opens under the button. */
export function createSessionHeaderAction(
  parent: HTMLElement,
  icon: string | ((container: HTMLElement) => void),
  label: string,
  action: (event?: MouseEvent) => void,
): HTMLElement {
  const control = createSessionHeaderButton(parent, icon, label);
  // Keyboard activation clicks with zero coordinates; anchor its menu to the button instead.
  control.addEventListener('click', (event) => action(event.detail === 0 ? undefined : event));
  return control;
}

/** A section header's icon button that opens the menu `show` returns, and closes it when pressed again. */
export function createSessionHeaderMenuAction(
  parent: HTMLElement,
  icon: string,
  label: string,
  show: (anchorEl: HTMLElement, event?: MouseEvent) => Menu,
): HTMLElement {
  const control = createSessionHeaderButton(parent, icon, label);
  control.setAttribute('aria-haspopup', 'menu');
  bindMenuToggle(control, event => show(control, event));
  return control;
}

function createSessionHeaderButton(
  parent: HTMLElement,
  icon: string | ((container: HTMLElement) => void),
  label: string,
): HTMLElement {
  const control = parent.createEl('button', {
    cls: 'claudian-session-header-btn',
    attr: { type: 'button', 'aria-label': label },
  });
  const iconEl = control.createDiv({ cls: 'claudian-session-header-icon' });
  if (typeof icon === 'string') {
    setIcon(iconEl, icon);
  } else {
    icon(iconEl);
  }
  return control;
}

/** Adds a button to the sidebar footer; `setFooterButton` gives it an icon and name. */
export function createFooterButton(footerEl: HTMLElement, cls: string): HTMLElement {
  return footerEl.createEl('button', {
    cls: `claudian-session-sidebar-footer-btn ${cls}`,
    attr: { type: 'button' },
  });
}

/** Shows a sidebar footer button's icon. Text names it without the tooltip Obsidian shows for an aria-label. */
export function setFooterButton(button: HTMLElement, icon: string, name: string): void {
  button.empty();
  setIcon(button, icon);
  button.createSpan({ text: name });
}

/** Shows or hides a New control while keeping it out of the accessibility tree when hidden. */
export function setControlAvailability(button: HTMLElement | null, isAvailable: boolean): void {
  if (!button) return;

  button.toggleClass('claudian-hidden', !isAvailable);
  if (isAvailable) {
    button.removeAttribute('aria-disabled');
    button.removeAttribute('aria-hidden');
    return;
  }

  button.setAttribute('aria-disabled', 'true');
  button.setAttribute('aria-hidden', 'true');
}
