import type { Menu } from 'obsidian';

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
