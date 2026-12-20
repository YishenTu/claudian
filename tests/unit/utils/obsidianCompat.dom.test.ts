// @vitest-environment jsdom

import { Menu, type MenuItem } from 'obsidian';

import { createSubmenu } from '@/utils/obsidianCompat';

type MenuWithDom = Menu & { dom: HTMLElement };

const SUBMENU = { width: 150, height: 100 };

/** jsdom has no layout, so the window, the parent menu and the submenu's size are given. */
function openSubmenu(parent: { left: number; top: number; width: number; height: number }, win: { width: number; height: number }, y: number) {
  vi.spyOn(document.body, 'clientWidth', 'get').mockReturnValue(win.width);
  vi.spyOn(document.body, 'clientHeight', 'get').mockReturnValue(win.height);
  const menu = new Menu() as MenuWithDom;
  let submenu!: MenuWithDom;
  menu.addItem((item: MenuItem) => { submenu = createSubmenu(item) as MenuWithDom; });
  submenu.addItem(item => item.setTitle('Code'));
  menu.showAtPosition({ x: parent.left, y: parent.top });
  const parentBox = new DOMRect(parent.left, parent.top, parent.width, parent.height);
  menu.dom.getBoundingClientRect = () => parentBox;
  Object.defineProperties(submenu.dom, { offsetWidth: { value: SUBMENU.width }, offsetHeight: { value: SUBMENU.height } });
  submenu.dom.getBoundingClientRect = () => new DOMRect(
    parseFloat(submenu.dom.style.left), parseFloat(submenu.dom.style.top), SUBMENU.width, SUBMENU.height,
  );
  // Obsidian anchors a submenu a few pixels inside its parent.
  submenu.showAtPosition({ x: parent.left + parent.width - 4, y });
  return { parent: parentBox, box: submenu.dom.getBoundingClientRect() };
}

describe('createSubmenu', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it.each([
    ['right of the menu', { left: 20, top: 40, width: 200, height: 180 }, { width: 800, height: 600 }, 100, 'right'],
    ['left of a menu near the right edge', { left: 590, top: 40, width: 200, height: 180 }, { width: 800, height: 600 }, 100, 'left'],
    ['below the menu when neither side has room', { left: 100, top: 40, width: 200, height: 180 }, { width: 400, height: 600 }, 100, 'below'],
    ['above the menu when there is no room below either', { left: 100, top: 380, width: 200, height: 180 }, { width: 400, height: 600 }, 440, 'above'],
    ['up from the bottom edge', { left: 20, top: 400, width: 200, height: 180 }, { width: 800, height: 600 }, 502, 'right'],
  ])('opens %s, clear of it and inside the window', (_name, parentMenu, win, y, side) => {
    const { parent, box } = openSubmenu(parentMenu, win, y);
    const sides = {
      right: box.left > parent.right, left: box.right < parent.left, below: box.top > parent.bottom, above: box.bottom < parent.top,
    };
    expect(Object.entries(sides).flatMap(([name, clear]) => (clear ? [name] : []))).toEqual([side]);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(win.width);
    expect(box.bottom).toBeLessThanOrEqual(win.height);
  });
});
