import { type Menu, setIcon } from 'obsidian';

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

/**
 * Makes `button` open the menu `show` returns and close it when pressed while that menu is open. Obsidian hides
 * an open menu on any press outside it before the click arrives, so the press that hid this button's menu does
 * not reopen it. Keyboard activation passes no event, so the menu opens under the button.
 */
export function bindMenuToggle(button: HTMLElement, show: (event?: MouseEvent) => Menu): void {
  let state: { phase: 'open'; menu: Menu } | { phase: 'closing'; press: Event } | null = null;
  button.addEventListener('pointerdown', (event) => {
    if (state?.phase === 'closing' && state.press !== event) state = null;
  });
  button.addEventListener('click', (event) => {
    if (state?.phase === 'closing') {
      state = null;
      return;
    }
    if (state) {
      state.menu.hide();
      state = null;
      return;
    }
    const menu = show(event.detail === 0 ? undefined : event);
    state = { phase: 'open', menu };
    button.setAttribute('aria-expanded', 'true');
    const win = button.ownerDocument.defaultView ?? window;
    let press: Event | null = null;
    // A window capture listener sees the press before Obsidian's own handlers hide the menu for it.
    const watchPress = (pressEvent: Event): void => {
      press = button.contains(pressEvent.target as Node) ? pressEvent : null;
    };
    win.addEventListener('pointerdown', watchPress, true);
    menu.onHide(() => {
      win.removeEventListener('pointerdown', watchPress, true);
      if (state?.phase !== 'open' || state.menu !== menu) return;
      state = press ? { phase: 'closing', press } : null;
      button.removeAttribute('aria-expanded');
    });
  });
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
