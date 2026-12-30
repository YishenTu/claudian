// @test-ci {"inputs":["src/style/components/tabs.css"]}
/** @vitest-environment jsdom */
import * as fs from 'node:fs';

import { axe } from '@test/helpers/accessibility';
import { firePointer } from '@test/helpers/dom/pointer';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { testDate } from '@test/helpers/testClock';
import { createEvent, fireEvent, within } from '@testing-library/dom';
import { Menu } from 'obsidian';
import type { Mock } from 'vitest';

import type { TabGroup } from '@/core/bootstrap/tabManagerState';
import type { TabBarItem } from '@/features/chat/tabs/ChatTab';
import { TabBar } from '@/features/chat/tabs/TabBar';
import { setLocale, t } from '@/i18n/i18n';



type MockMenu = Menu & {
  useNativeMenu: boolean | null;
  items: Array<{ title: string; titleContent: string | DocumentFragment; checked: boolean | null; clickHandler: (() => void) | null; submenu: MockMenu | null }>;
  showAtMouseEvent: Mock;
};

function item(overrides: Partial<TabBarItem> = {}): TabBarItem {
  return {
    id: 'tab-1',
    index: 1,
    title: 'Refactor ACP session restore',
    isActive: false,
    isWorking: false,
    attention: null,
    canClose: true,
    ...overrides,
  };
}

function setup(items: TabBarItem[] = [item(), item({ id: 'tab-2', index: 2, title: 'Second session' })]) {
  const container = document.body.createDiv();
  const callbacks = {
    onTabClick: vi.fn(),
    onTabClose: vi.fn(),
    onTabLabelChange: vi.fn(),
    onTabMove: vi.fn(),
    onTabGroupCreate: vi.fn(),
    onTabGroupChange: vi.fn(),
    onTabGroupMove: vi.fn(),
    onTabGroupRemove: vi.fn(),
    onTabGroupClose: vi.fn(),
    onDisplayStateChanged: vi.fn(),
  };
  const tabBar = new TabBar(container, callbacks);
  tabBar.update(items);
  return { container, callbacks, tabBar, ui: within(container) };
}

function openMenu(badge: HTMLElement): MockMenu {
  (Menu as unknown as { instances: Menu[] }).instances.length = 0;
  fireEvent.contextMenu(badge);
  const instances = (Menu as unknown as { instances: MockMenu[] }).instances;
  expect(instances).toHaveLength(1);
  expect(instances[0].showAtMouseEvent).toHaveBeenCalled();
  return instances[0];
}

function chooseMenuItem(menu: MockMenu, title: string): void {
  const entry = menu.items.find(menuItem => menuItem.title === title);
  if (!entry?.clickHandler) throw new Error(`Missing menu item: ${title}`);
  entry.clickHandler();
}

interface CornerMark {
  disc: string | undefined;
  glyph: string | undefined;
}

/**
 * Each badge's corner mark without its color: the disc's corner rounding and the glyph's image,
 * or null when nothing is drawn. jsdom cannot compute pseudo-element styles, so this resolves the
 * stylesheet's own rules, in order, against the rendered badges.
 */
function cornerMarks(badges: HTMLElement[]): Array<CornerMark | null> {
  const styleEl = document.head.createEl('style', { text: fs.readFileSync('src/style/components/tabs.css', 'utf8') });
  try {
    const rules = [...styleEl.sheet!.cssRules].filter((rule): rule is CSSStyleRule => 'selectorText' in rule);
    const resolve = (badge: HTMLElement, pseudo: string, property: string): string | undefined => rules
      .filter(rule => rule.selectorText.split(',').map(selector => selector.trim())
        .some(selector => selector.endsWith(pseudo) && badge.matches(selector.slice(0, -pseudo.length))))
      .map(rule => rule.style.getPropertyValue(property))
      .filter(Boolean).at(-1);
    return badges.map(badge => resolve(badge, '::before', 'content') ? {
      disc: resolve(badge, '::before', 'border-radius'),
      glyph: resolve(badge, '::before', 'background-image'),
    } : null);
  } finally {
    styleEl.remove();
  }
}

/** Lays badges out 24px apart, since jsdom has no layout. */
function layOut(badges: HTMLElement[]): void {
  badges.forEach((badge, index) => {
    badge.getBoundingClientRect = () => DOMRect.fromRect({ x: index * 28, y: 0, width: 24, height: 24 });
  });
}

/**
 * Lays the bar out live, since jsdom has no layout: 24px tabs and 60px group names, 4px apart in reading order.
 * Folded controls take no room.
 */
function layOutLive(container: HTMLElement, barWidth = 400): void {
  const widthOf = (el: Element): number => {
    if (el.classList.contains('claudian-live-sort-folded')) return 0;
    return el.classList.contains('claudian-tab-group') ? 60 : 24;
  };
  for (const el of Array.from(container.children)) {
    el.getBoundingClientRect = () => {
      const before = Array.from(container.children).slice(0, Array.from(container.children).indexOf(el));
      const start = before.reduce((sum, sibling) => sum + (widthOf(sibling) && widthOf(sibling) + 4), 0);
      const width = widthOf(el);
      const x = container.style.direction === 'rtl' ? barWidth - start - width : start;
      return DOMRect.fromRect({ x, y: 0, width, height: 24 });
    };
  }
}

function threeItems(overrides: Partial<TabBarItem> = {}): TabBarItem[] {
  return [
    item(overrides),
    item({ id: 'tab-2', index: 2, title: 'Second session', ...overrides }),
    item({ id: 'tab-3', index: 3, title: 'Third session', ...overrides }),
  ];
}

function menuTitles(menu: MockMenu): string[] {
  return menu.items.map(menuItem => menuItem.title);
}

afterEach(() => {
  document.body.replaceChildren();
  setLocale('en');
});

describe('TabBar tab labels', () => {
  it('renders badges as native buttons whose context menu replaces right-click close', async () => {
    const { container, callbacks, ui } = setup([
      item(),
      item({ id: 'tab-2', index: 2, title: 'Pinned session', canClose: false }),
    ]);

    const closeable = ui.getByRole('button', { name: 'Refactor ACP session restore, idle' });
    expect(closeable.getAttribute('type')).toBe('button');
    expect(closeable.getAttribute('title')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();

    const menu = openMenu(closeable);
    expect(callbacks.onTabClose).not.toHaveBeenCalled();
    expect(menuTitles(menu)).toEqual(['Rename tab…', 'Show title', 'New group', 'Close tab']);
    chooseMenuItem(menu, 'Close tab');
    expect(callbacks.onTabClose).toHaveBeenCalledWith('tab-1');

    const pinned = ui.getByRole('button', { name: 'Pinned session, idle' });
    expect(menuTitles(openMenu(pinned))).toEqual(['Rename tab…', 'Show title', 'New group']);
  });

  it('marks only tabs that want the user, with a shape per state that does not rely on color', () => {
    const since = testDate().getTime();
    const needsInput = { kind: 'action-required', since } as const;
    const failed = { kind: 'review', outcome: 'error', since } as const;
    const finished = { kind: 'review', outcome: 'completed', since } as const;
    const { ui } = setup([
      item({ id: 'input', attention: needsInput }),
      item({ id: 'error', attention: failed }),
      item({ id: 'finished', attention: finished }),
      item({ id: 'idle' }),
      item({ id: 'working', isWorking: true }),
      item({ id: 'current', isActive: true }),
    ]);
    const [input, error, done, ...unmarked] = cornerMarks(ui.getAllByRole('button'));

    expect(input?.glyph).toBeTruthy();
    expect(error?.glyph).toBeTruthy();
    expect(error?.glyph).not.toBe(input?.glyph);
    expect(done).toEqual({ disc: expect.any(String), glyph: undefined });
    expect(unmarked).toEqual([null, null, null]);
  });

  it('renders whole localized badge names for every status without translating titles or labels', () => {
    const since = testDate().getTime();
    const rows = [
      item({ title: 'working', isActive: true, isWorking: true, attention: { kind: 'action-required', since } }),
      item({ title: 'Archive', isWorking: true, attention: { kind: 'action-required', since } }),
      item({ title: 'working', isWorking: true, attention: { kind: 'review', outcome: 'error', since } }),
      item({ title: 'Archive', attention: { kind: 'review', outcome: 'error', since } }),
      item({ title: 'New Chat', attention: { kind: 'review', outcome: 'completed', since } }),
      item({ title: 'Archive' }),
      item({ title: 'Archive', label: '新建 · working', isActive: true }),
    ];
    const expectedNames = () => [
      t('chat.tabNavigation.badge', { title: 'working', status: t('chat.tabNavigation.needsInput') }),
      t('chat.tabNavigation.badge', { title: 'Archive', status: t('chat.tabNavigation.needsInput') }),
      t('chat.tabNavigation.badge', { title: 'working', status: t('chat.tabNavigation.working') }),
      t('chat.tabNavigation.badge', { title: 'Archive', status: t('chat.tabNavigation.errorReview') }),
      t('chat.tabNavigation.badge', { title: 'New Chat', status: t('chat.tabNavigation.finishedReview') }),
      t('chat.tabNavigation.badge', { title: 'Archive', status: t('chat.tabNavigation.idle') }),
      t('chat.tabNavigation.namedBadge', { label: '新建 · working', title: 'Archive', status: t('chat.tabNavigation.idle') }),
    ];
    const english = expectedNames();
    setLocale('zh-CN');
    const chinese = expectedNames();
    expect(chinese).not.toEqual(english);
    for (const [locale, names] of [['en', english], ['zh-CN', chinese], ['en', english]] as const) {
      setLocale(locale);
      const { tabBar, container, ui } = setup([]);
      try {
        for (const [index, row] of rows.entries()) {
          tabBar.update([row]);
          const badge = ui.getByRole('button', { name: names[index] });
          expect(badge.textContent).toBe('1');
          expect(badge.getAttribute('title')).toBeNull();
        }
      } finally {
        tabBar.destroy();
        container.remove();
      }
    }
  });

  it('renames, resets, toggles and closes through the localized menu', async () => {
    const englishRename = t('chat.tabNavigation.renameTab');
    setLocale('zh-CN');
    expect(t('chat.tabNavigation.renameTab')).not.toBe(englishRename);
    const { container, callbacks, tabBar, ui } = setup([item({ title: 'New Chat' })]);
    try {
      const badge = ui.getByRole('button', {
        name: t('chat.tabNavigation.badge', { title: 'New Chat', status: t('chat.tabNavigation.idle') }),
      });
      expect(badge.getAttribute('type')).toBe('button');
      const menu = openMenu(badge);
      expect(menuTitles(menu)).toEqual([
        t('chat.tabNavigation.renameTab'),
        t('chat.tabNavigation.showTitle'),
        t('chat.tabNavigation.newGroup'),
        t('chat.tabNavigation.closeTab'),
      ]);
      chooseMenuItem(menu, t('chat.tabNavigation.showTitle'));
      expect(badge.textContent).toBe('New Chat');
      chooseMenuItem(openMenu(badge), t('chat.tabNavigation.showNumber'));
      expect(badge.textContent).toBe('1');
      chooseMenuItem(openMenu(badge), t('chat.tabNavigation.renameTab'));
      const input = ui.getByRole<HTMLInputElement>('textbox', { name: t('chat.tabNavigation.tabName') });
      expect(input.value).toBe('');
      expect(input.placeholder).toBe('New Chat');
      expect(document.activeElement).toBe(input);
      expect(await axe(container)).toHaveNoViolations();

      fireEvent.input(input, { target: { value: '  Archive / 研究  ' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(callbacks.onTabLabelChange).toHaveBeenCalledWith('tab-1', 'Archive / 研究');
      const named = ui.getByRole('button', {
        name: t('chat.tabNavigation.namedBadge', { label: 'Archive / 研究', title: 'New Chat', status: t('chat.tabNavigation.idle') }),
      });
      expect(document.activeElement).toBe(named);
      expect(named.textContent).toBe('Archive / 研究');
      expect(named.getAttribute('data-title-expanded')).toBe('true');
      chooseMenuItem(openMenu(named), t('chat.tabNavigation.showNumber'));
      const namedMenu = openMenu(named);
      expect(menuTitles(namedMenu)).toEqual([
        t('chat.tabNavigation.renameTab'),
        t('chat.tabNavigation.resetName'),
        t('chat.tabNavigation.showName'),
        t('chat.tabNavigation.newGroup'),
        t('chat.tabNavigation.closeTab'),
      ]);
      chooseMenuItem(namedMenu, t('chat.tabNavigation.showName'));
      expect(named.textContent).toBe('Archive / 研究');
      chooseMenuItem(openMenu(named), t('chat.tabNavigation.resetName'));
      expect(callbacks.onTabLabelChange).toHaveBeenLastCalledWith('tab-1', null);
      chooseMenuItem(openMenu(named), t('chat.tabNavigation.closeTab'));
      expect(callbacks.onTabClose).toHaveBeenCalledExactlyOnceWith('tab-1');
    } finally {
      tabBar.destroy();
      (Menu as unknown as { instances: Menu[] }).instances.length = 0;
    }
  });

  it('closes closeable tabs on middle click only', () => {
    const { callbacks, ui } = setup([
      item(),
      item({ id: 'tab-2', index: 2, title: 'Pinned session', canClose: false }),
    ]);

    fireEvent(ui.getByRole('button', { name: 'Pinned session, idle' }), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    fireEvent(ui.getByRole('button', { name: /^Refactor/ }), new MouseEvent('auxclick', { bubbles: true, button: 2 }));
    expect(callbacks.onTabClose).not.toHaveBeenCalled();

    fireEvent(ui.getByRole('button', { name: /^Refactor/ }), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(callbacks.onTabClose).toHaveBeenCalledWith('tab-1');
  });

  it('reconciles badges by tab id, reordering, restyling, and removing in place until destroyed', () => {
    const { container, tabBar, ui } = setup();
    const first = ui.getByRole('button', { name: /^Refactor/ });
    const second = ui.getByRole('button', { name: /^Second/ });
    const names = () => ui.getAllByRole('button').map(badge => badge.getAttribute('aria-label'));

    tabBar.update([
      item({ id: 'tab-2', index: 1, title: 'Second session', isActive: true }),
      item({ id: 'tab-3', index: 2, title: 'Third session', isWorking: true }),
      item({ index: 3 }),
    ]);
    expect(names()).toEqual([
      'Second session, idle', 'Third session, working', 'Refactor ACP session restore, idle',
    ]);
    expect(ui.getByRole('button', { name: /^Second/ })).toBe(second);
    expect(ui.getByRole('button', { name: /^Refactor/ })).toBe(first);
    expect(second.classList.contains('claudian-tab-badge-active')).toBe(true);
    expect(first.textContent).toBe('3');

    tabBar.update([item({ index: 1 })]);
    expect(names()).toEqual(['Refactor ACP session restore, idle']);
    expect(second.isConnected).toBe(false);
    tabBar.update([]);
    expect(container.children).toHaveLength(0);

    tabBar.update([item()]);
    tabBar.destroy();
    expect(container.children).toHaveLength(0);
    expect(container.classList.contains('claudian-tab-badges')).toBe(false);
  });

  it('renames a tab inline without changing its session title', async () => {
    const { container, callbacks, tabBar, ui } = setup();

    chooseMenuItem(openMenu(ui.getByRole('button', { name: /^Refactor/ })), 'Rename tab…');
    const input = ui.getByRole('textbox', { name: 'Tab name' }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('Refactor ACP session restore');
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.input(input, { target: { value: '  ACP restore  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(ui.queryByRole('textbox')).toBeNull();
    expect(callbacks.onTabLabelChange).toHaveBeenCalledWith('tab-1', 'ACP restore');
    const badge = ui.getByRole('button', { name: 'ACP restore (Refactor ACP session restore), idle' });
    expect(badge.textContent).toBe('ACP restore');
    expect(document.activeElement).toBe(badge);
    expect(tabBar.getExpandedTitleTabIds()).toEqual(['tab-1']);
    expect(callbacks.onDisplayStateChanged).toHaveBeenCalledTimes(1);

    // The tab owns the label and republishes it; the refresh keeps keyboard focus on the badge.
    tabBar.update([
      item({ label: 'ACP restore', title: 'A brand new session', isActive: true }),
      item({ id: 'tab-2', index: 2, title: 'Second session' }),
    ]);
    const refreshed = ui.getByRole('button', { name: 'ACP restore (A brand new session), idle' });
    expect(refreshed.textContent).toBe('ACP restore');
    expect(document.activeElement).toBe(refreshed);
  });

  it('keeps an in-progress rename focused while the tab bar refreshes', () => {
    const { tabBar, ui } = setup();

    chooseMenuItem(openMenu(ui.getByRole('button', { name: /^Second/ })), 'Rename tab…');
    const input = ui.getByRole('textbox', { name: 'Tab name' }) as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Draft' } });

    tabBar.update([
      item({ isWorking: true }),
      item({ id: 'tab-2', index: 2, title: 'Second session' }),
      item({ id: 'tab-3', index: 3, title: 'Third session' }),
    ]);

    expect(ui.getByRole('textbox', { name: 'Tab name' })).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Draft');
    expect(ui.getByRole('button', { name: /^Refactor.*working$/ })).toBeTruthy();
    const editor = input.parentElement!;
    const order = Array.from(editor.parentElement!.children).map(el => (el === editor ? input.value : el.textContent));
    expect(order).toEqual(['1', 'Draft', '3']);
  });

  it('cancels with Escape, commits on blur, and clears with an empty name or reset', () => {
    const { callbacks, tabBar, ui } = setup();
    const rename = (name: RegExp) => {
      chooseMenuItem(openMenu(ui.getByRole('button', { name })), 'Rename tab…');
      return ui.getByRole('textbox', { name: 'Tab name' }) as HTMLInputElement;
    };

    let input = rename(/^Refactor/);
    fireEvent.input(input, { target: { value: 'Discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(callbacks.onTabLabelChange).not.toHaveBeenCalled();
    expect(callbacks.onDisplayStateChanged).not.toHaveBeenCalled();

    input = rename(/^Refactor/);
    fireEvent.input(input, { target: { value: 'x'.repeat(40) } });
    // Focus leaving without a pointer press (keyboard, app switch) swaps the badge back at once.
    fireEvent.blur(input);
    expect(callbacks.onTabLabelChange).toHaveBeenLastCalledWith('tab-1', 'x'.repeat(32));
    expect(input.isConnected).toBe(false);
    expect(ui.getByRole('button', { name: /^x+ \(/ }).textContent).toBe('x'.repeat(32));

    tabBar.update([
      item({ label: 'x'.repeat(32) }),
      item({ id: 'tab-2', index: 2, title: 'Second session' }),
    ]);
    input = rename(/^x+ \(/);
    expect(input.value).toBe('x'.repeat(32));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(callbacks.onTabLabelChange).toHaveBeenCalledTimes(1);
    input = rename(/^x+ \(/);
    fireEvent.input(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(callbacks.onTabLabelChange).toHaveBeenLastCalledWith('tab-1', null);

    tabBar.update([item(), item({ id: 'tab-2', index: 2, title: 'Second session', label: 'Docs' })]);
    expect(ui.getByRole('button', { name: /^Docs/ }).textContent).toBe('2');
    const menu = openMenu(ui.getByRole('button', { name: /^Docs/ }));
    expect(menuTitles(menu)).toEqual(['Rename tab…', 'Reset tab name', 'Show name', 'New group', 'Close tab']);
    chooseMenuItem(menu, 'Reset tab name');
    expect(callbacks.onTabLabelChange).toHaveBeenLastCalledWith('tab-2', null);
  });

  it('lets the view cancel an open rename with Escape before anything else', () => {
    const { callbacks, tabBar, ui } = setup();

    expect(tabBar.handleEscape()).toBe(false);
    chooseMenuItem(openMenu(ui.getByRole('button', { name: /^Refactor/ })), 'Rename tab…');
    fireEvent.input(ui.getByRole('textbox', { name: 'Tab name' }), { target: { value: 'Discarded' } });

    expect(tabBar.handleEscape()).toBe(true);
    expect(ui.queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(ui.getByRole('button', { name: 'Refactor ACP session restore, idle' }));
    expect(callbacks.onTabLabelChange).not.toHaveBeenCalled();
    expect(tabBar.handleEscape()).toBe(false);
  });

  it('keeps the rename editor in place until a click whose mousedown commits it lands', () => {
    const tabs = [item(), item({ id: 'tab-2', index: 2, title: 'Second session' })];
    const { callbacks, tabBar, ui } = setup(tabs);
    // Like the view, the owner republishes the bar as soon as the label changes.
    callbacks.onTabLabelChange.mockImplementation((tabId: string, label: string | null) => {
      tabBar.update(tabs.map(tab => (tab.id === tabId && label ? { ...tab, label } : tab)));
    });
    chooseMenuItem(openMenu(ui.getByRole('button', { name: /^Refactor/ })), 'Rename tab…');
    const input = ui.getByRole('textbox', { name: 'Tab name' });
    fireEvent.input(input, { target: { value: 'Docs' } });

    // The editor is wider than the badge replacing it; swapping before the click lands would
    // shift the clicked badge out from under the pointer, so the browser would not fire click.
    const target = ui.getByRole('button', { name: /^Second/ });
    const editorPresent: Record<string, boolean> = {};
    target.addEventListener('mouseup', () => { editorPresent.mouseup = input.isConnected; });
    callbacks.onTabClick.mockImplementation(() => { editorPresent.click = input.isConnected; });

    fireEvent.mouseDown(target);
    fireEvent.blur(input);
    // The label commits with the press; only the swap waits for the click.
    expect(callbacks.onTabLabelChange).toHaveBeenCalledWith('tab-1', 'Docs');
    expect(ui.getByRole('button', { name: /^Second/ })).toBe(target);

    fireEvent.mouseUp(target);
    fireEvent.click(target);
    expect(editorPresent).toEqual({ mouseup: true, click: true });
    expect(callbacks.onTabClick).toHaveBeenCalledWith('tab-2');
    expect(input.isConnected).toBe(false);
    const names = ui.getAllByRole('button').map(badge => badge.textContent);
    expect(names).toEqual(['Docs', '2']);
  });

  it('swaps a held rename editor back after a press that ends without a click', () => {
    vi.useFakeTimers();
    try {
      const { callbacks, tabBar, ui } = setup();
      chooseMenuItem(openMenu(ui.getByRole('button', { name: /^Refactor/ })), 'Rename tab…');
      const input = ui.getByRole('textbox', { name: 'Tab name' });
      fireEvent.input(input, { target: { value: 'Docs' } });

      // The pointer is dragged off the badge and released elsewhere, so no click follows.
      fireEvent.mouseDown(ui.getByRole('button', { name: /^Second/ }));
      fireEvent.blur(input);
      fireEvent.mouseUp(document.body);
      expect(callbacks.onTabLabelChange).toHaveBeenCalledWith('tab-1', 'Docs');
      expect(input.isConnected).toBe(true);
      expect(tabBar.handleEscape()).toBe(false);

      vi.runOnlyPendingTimers();
      expect(input.isConnected).toBe(false);
      expect(ui.getByRole('button', { name: /^Docs/ }).textContent).toBe('Docs');
      expect(callbacks.onTabLabelChange).toHaveBeenCalledTimes(1);
      expect(callbacks.onTabClick).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('toggles between number and expanded name from the menu or double click', () => {
    const { callbacks, tabBar, ui } = setup();

    chooseMenuItem(openMenu(ui.getByRole('button', { name: /^Refactor/ })), 'Show title');
    expect(ui.getByRole('button', { name: /^Refactor/ }).textContent).toBe('Refactor ACP session restore');
    expect(callbacks.onDisplayStateChanged).toHaveBeenCalledTimes(1);
    tabBar.update([item({ title: 'Refactor renamed session' }), item({ id: 'tab-2', index: 2, title: 'Second session' })]);
    expect(ui.getByRole('button', { name: /^Refactor/ }).textContent).toBe('Refactor renamed session');
    expect(ui.getByRole('button', { name: /^Refactor/ }).classList.contains('claudian-tab-badge-expanded')).toBe(true);

    const menu = openMenu(ui.getByRole('button', { name: /^Refactor/ }));
    expect(menuTitles(menu)).toContain('Show number');
    chooseMenuItem(menu, 'Show number');
    expect(ui.getByRole('button', { name: /^Refactor/ }).textContent).toBe('1');

    tabBar.update([item({ label: 'ACP' }), item({ id: 'tab-2', index: 2, title: 'Second session' })]);
    const labelled = ui.getByRole('button', { name: /^ACP/ });
    expect(labelled.textContent).toBe('1');
    const bubbled = vi.fn();
    labelled.parentElement!.addEventListener('dblclick', bubbled);
    const expand = createEvent.dblClick(labelled);
    fireEvent(labelled, expand);
    expect(expand.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(labelled.textContent).toBe('ACP');
    expect(labelled.classList.contains('claudian-tab-badge-expanded')).toBe(true);
    expect(labelled.getAttribute('data-title-expanded')).toBe('true');
    expect(callbacks.onDisplayStateChanged).toHaveBeenCalledTimes(3);
    expect(tabBar.getExpandedTitleTabIds()).toEqual(['tab-1']);
    fireEvent.dblClick(labelled);
    expect(labelled.textContent).toBe('1');
    expect(labelled.classList.contains('claudian-tab-badge-expanded')).toBe(false);
    expect(labelled.getAttribute('data-title-expanded')).toBe('false');
    expect(tabBar.getExpandedTitleTabIds()).toEqual([]);
    expect(callbacks.onDisplayStateChanged).toHaveBeenCalledTimes(4);
  });

  it('starts renaming the requested tab from a command', () => {
    const { tabBar, ui } = setup();

    expect(tabBar.beginRename('missing-tab')).toBe(false);
    expect(tabBar.beginRename('tab-2')).toBe(true);

    const input = ui.getByRole('textbox', { name: 'Tab name' }) as HTMLInputElement;
    expect(input.placeholder).toBe('Second session');
    expect(document.activeElement).toBe(input);
  });
});

describe('TabBar live sorting', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  // A release's click swallow ends on a timer; run it so it cannot reach the next test's clicks.
  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
  });

  it('slides the other tabs aside while a tab is dragged, holding refreshes until the drop', async () => {
    const { callbacks, tabBar, ui } = setup(threeItems());
    const [first, second, third] = ui.getAllByRole('button');
    layOut([first, second, third]);
    const offsets = () => [first, second, third].map(badge => badge.style.transform);

    firePointer('pointerDown', first, 0, 10);
    firePointer('pointerMove', document, 0, 40);
    expect(offsets()).toEqual(['translateX(30px)', 'translateX(-28px)', '']);
    // A streaming refresh mid-drag waits, so the badges under the pointer stay put.
    tabBar.update(threeItems({ isWorking: true }));
    expect(third.classList.contains('claudian-tab-badge-streaming')).toBe(false);
    firePointer('pointerMove', document, 0, 90);
    expect(offsets()).toEqual(['translateX(56px)', 'translateX(-28px)', 'translateX(-28px)']);
    firePointer('pointerUp', document, 0, 90);
    fireEvent.click(first);

    expect(callbacks.onTabMove).toHaveBeenCalledExactlyOnceWith('tab-1', null, null);
    expect(callbacks.onTabClick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(third.classList.contains('claudian-tab-badge-streaming')).toBe(true);
    expect(offsets()).toEqual(['', '', '']);
    // Only the release's own click is swallowed.
    fireEvent.click(first);
    expect(callbacks.onTabClick).toHaveBeenCalledExactlyOnceWith('tab-1');
  });

  it('moves a tab before the one it is dragged past toward the start', async () => {
    const { callbacks, ui } = setup(threeItems());
    const [first, second, third] = ui.getAllByRole('button');
    layOut([first, second, third]);

    firePointer('pointerDown', third, 0, 60);
    firePointer('pointerMove', document, 0, 46);
    expect([first, second, third].map(badge => badge.style.transform)).toEqual(['', 'translateX(28px)', 'translateX(-14px)']);
    firePointer('pointerUp', document, 0, 46);
    expect(callbacks.onTabMove).toHaveBeenCalledExactlyOnceWith('tab-3', 'tab-2', null);
    fireEvent.click(third);
    expect(callbacks.onTabClick).not.toHaveBeenCalled();
  });

  it('lifts a pressed tab whose badge the bar refreshed before the drag began', () => {
    const { callbacks, tabBar, ui } = setup(threeItems());
    const [first, second, third] = ui.getAllByRole('button');
    layOut([first, second, third]);

    firePointer('pointerDown', first, 0, 10);
    tabBar.update(threeItems({ isWorking: true }));
    firePointer('pointerMove', document, 0, 40);
    expect([first, second, third].map(badge => badge.style.transform)).toEqual(['translateX(30px)', 'translateX(-28px)', '']);
    firePointer('pointerUp', document, 0, 40);
    expect(callbacks.onTabMove).toHaveBeenCalledExactlyOnceWith('tab-1', 'tab-3', null);
  });

  it('drags tabs toward the side they read to in a right-to-left bar', () => {
    const { callbacks, container, ui } = setup(threeItems());
    container.style.direction = 'rtl';
    layOutLive(container);
    const [first, second, third] = ui.getAllByRole('button');

    // The first tab sits rightmost, so dragging it left moves it toward the end.
    firePointer('pointerDown', first, 0, 390);
    firePointer('pointerMove', document, 0, 360);
    expect([first, second, third].map(badge => badge.style.transform)).toEqual(['translateX(-30px)', 'translateX(28px)', '']);
    firePointer('pointerUp', document, 0, 360);
    expect(callbacks.onTabMove).toHaveBeenCalledExactlyOnceWith('tab-1', 'tab-3', null);
  });

  it('keeps clicks, Escape and renames free of drags', async () => {
    const { callbacks, tabBar, ui } = setup(threeItems());
    const [first, second, third] = ui.getAllByRole('button');
    layOut([first, second, third]);
    const offsets = () => [first, second, third].map(badge => badge.style.transform);

    // A press that barely moves is a click.
    firePointer('pointerDown', second, 0, 30);
    firePointer('pointerMove', document, 0, 32);
    firePointer('pointerUp', document, 0, 32);
    fireEvent.click(second);
    expect(callbacks.onTabClick).toHaveBeenCalledExactlyOnceWith('tab-2');

    // Escape cancels a lifted drag before the view's Escape chain can reach the turn.
    firePointer('pointerDown', first, 0, 10);
    firePointer('pointerMove', document, 0, 40);
    expect(offsets()).not.toEqual(['', '', '']);
    expect(tabBar.handleEscape()).toBe(true);
    expect(offsets()).toEqual(['', '', '']);
    firePointer('pointerUp', document, 0, 40);
    fireEvent.click(first);
    expect(callbacks.onTabClick).toHaveBeenCalledOnce();
    expect(tabBar.handleEscape()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);

    tabBar.beginRename('tab-2');
    firePointer('pointerDown', first, 0, 10);
    firePointer('pointerMove', document, 0, 70);
    firePointer('pointerUp', document, 0, 70);
    expect(offsets()).toEqual(['', '', '']);
    expect(callbacks.onTabMove).not.toHaveBeenCalled();
  });
});

describe('TabBar groups', () => {
  const research: TabGroup = { id: 'research', name: 'Research', color: 'purple', collapsed: false };
  const since = testDate().getTime();

  /** A | Research: B C | D */
  function grouped(group: Partial<TabGroup> = {}, members: Partial<TabBarItem> = {}): TabBarItem[] {
    return ['A', 'B', 'C', 'D'].map((title, index) => item({
      id: title, index: index + 1, title,
      ...(title === 'B' || title === 'C' ? { group: { ...research, ...group }, ...members } : {}),
    }));
  }
  const names = (ui: ReturnType<typeof setup>['ui']) => ui.getAllByRole('button').map(button => button.getAttribute('aria-label'));
  const button = (ui: ReturnType<typeof setup>['ui'], name: RegExp) => ui.getByRole('button', { name });

  it('folds a group to one control that reports its tabs, most urgent state and the current tab', async () => {
    const { callbacks, container, tabBar, ui } = setup(grouped());
    expect(names(ui)).toEqual(['A, idle', 'Research, 2 tabs', 'B, idle', 'C, idle', 'D, idle']);
    const chip = button(ui, /^Research/);
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(chip);
    expect(callbacks.onTabGroupChange).toHaveBeenCalledExactlyOnceWith('research', { collapsed: true });

    const folded = grouped({ collapsed: true });
    folded[1] = { ...folded[1], isWorking: true, isActive: true };
    folded[2] = { ...folded[2], attention: { kind: 'action-required', since } };
    chip.focus();
    tabBar.update(folded);
    expect(names(ui)).toEqual(['A, idle', 'Research, 2 tabs, needs your input', 'D, idle']);
    expect(button(ui, /^Research/)).toBe(chip);
    expect(document.activeElement).toBe(chip);
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(chip.getAttribute('aria-current')).toBe('true');
    expect(cornerMarks([chip])[0]?.glyph).toBeTruthy();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(chip);
    expect(callbacks.onTabGroupChange).toHaveBeenLastCalledWith('research', { collapsed: false });

    tabBar.update(grouped());
    expect(chip.getAttribute('aria-current')).toBeNull();
    expect(names(ui)).toHaveLength(5);
  });

  it('keeps a group name in place through a refresh, so a click that began before it lands', () => {
    const { tabBar, ui } = setup(grouped());
    const pressed = ui.getByText('Research');
    tabBar.update(grouped({}, { isWorking: true }));
    expect(ui.getByText('Research')).toBe(pressed);
    tabBar.update(grouped({ collapsed: true }));
    expect(ui.getByText('Research')).toBe(pressed);
  });

  it('keeps keyboard focus in the bar when the focused control leaves it', () => {
    const { tabBar, ui } = setup(grouped());
    button(ui, /^Research/).focus();
    const ungrouped = grouped().map(({ group: _group, ...rest }) => rest);
    tabBar.update(ungrouped);
    expect(document.activeElement).toBe(button(ui, /^B,/));

    // Moving the focused tab into a folded group leaves the group's name to stand in for it.
    tabBar.update(grouped({ collapsed: true }));
    expect(document.activeElement).toBe(button(ui, /^Research/));
  });

  it('scrolls to the control that takes over keyboard focus, and stays put on other refreshes', () => {
    const { container, tabBar, ui } = setup(grouped({ collapsed: true }));
    const chip = button(ui, /^Research/);
    // A browser scrolls a focused control into view; jsdom does not.
    chip.focus = () => { HTMLElement.prototype.focus.call(chip); container.scrollLeft = 80; };
    button(ui, /^A,/).focus();
    const moved = grouped({ collapsed: true });
    moved[0] = { ...moved[0], group: moved[1].group };
    tabBar.update(moved);
    expect(document.activeElement).toBe(chip);
    expect(container.scrollLeft).toBe(80);

    container.scrollLeft = 20;
    tabBar.update(moved);
    expect(container.scrollLeft).toBe(20);
  });

  it('brings the current tab into view when it, its shown title or the bar width changes, and leaves the scroll alone otherwise', () => {
    // jsdom has no layout, so the request to the browser is the observable result.
    const revealed: (string | null)[] = [];
    const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) {
      revealed.push(this.textContent);
    });
    try {
      const tabs = (current: string, title = 'New Chat') => ['tab-1', 'tab-2'].map((id, index) => (
        item({ id, index: index + 1, title, isActive: id === current })
      ));
      const { container, tabBar } = setup(tabs('tab-1'));
      tabBar.expandTitles(['tab-2']);
      revealed.length = 0;
      tabBar.update(tabs('tab-2'));
      expect(revealed).toEqual(['New Chat']);
      tabBar.update(tabs('tab-2').map(tab => ({ ...tab, isWorking: true })));
      expect(revealed).toHaveLength(1);
      tabBar.update(tabs('tab-2', 'Plan my reviews'));
      expect(revealed).toEqual(['New Chat', 'Plan my reviews']);
      triggerResize(container, { contentRect: new DOMRectReadOnly(), contentBoxSize: [], borderBoxSize: [], devicePixelContentBoxSize: [] });
      expect(revealed).toHaveLength(3);
    } finally { reveal.mockRestore(); }
  });

  it('groups, regroups and ungroups tabs from the menus', () => {
    const { callbacks, ui } = setup(grouped());
    chooseMenuItem(openMenu(button(ui, /^A/)), 'New group');
    expect(callbacks.onTabGroupCreate).toHaveBeenCalledExactlyOnceWith('A');
    chooseMenuItem(openMenu(button(ui, /^A/)), 'Move to “Research”');
    expect(callbacks.onTabMove).toHaveBeenLastCalledWith('A', null, research);
    const memberMenu = openMenu(button(ui, /^B/));
    expect(menuTitles(memberMenu)).not.toContain('Move to “Research”');
    chooseMenuItem(memberMenu, 'Remove from group');
    expect(callbacks.onTabMove).toHaveBeenLastCalledWith('B', 'C', null);
    expect(menuTitles(openMenu(button(ui, /^A/)))).not.toContain('Remove from group');

    const groupMenu = openMenu(button(ui, /^Research/));
    expect(menuTitles(groupMenu)).toEqual([
      'Rename group…', 'Gray', 'Pink', 'Red', 'Orange', 'Yellow', 'Green', 'Cyan', 'Blue', 'Purple',
      'Ungroup', 'Close tabs in group',
    ]);
    chooseMenuItem(groupMenu, 'Green');
    expect(callbacks.onTabGroupChange).toHaveBeenLastCalledWith('research', { color: 'green' });
    chooseMenuItem(groupMenu, 'Ungroup');
    expect(callbacks.onTabGroupRemove).toHaveBeenCalledExactlyOnceWith('research');
    chooseMenuItem(groupMenu, 'Close tabs in group');
    expect(callbacks.onTabGroupClose).toHaveBeenCalledExactlyOnceWith('research');
  });

  it('lists the groups a tab can move to in a submenu once there are several', () => {
    const groups = (['Code', 'Notes', 'Code'] as const).map((name, index): TabGroup => ({
      id: `group-${index}`, name, color: (['blue', 'pink', 'green'] as const)[index], collapsed: false,
    }));
    const { callbacks, ui } = setup([
      item({ id: 'A', title: 'A' }),
      ...groups.map((group, index) => item({ id: `member-${index}`, index: index + 2, title: `Member ${index}`, group })),
    ]);
    const menu = openMenu(button(ui, /^A,/));
    expect(menuTitles(menu)).toEqual(['Rename tab…', 'Show title', 'New group', 'Move to', 'Close tab']);
    const submenu = menu.items.find(({ title }) => title === 'Move to')!.submenu!;
    // Obsidian's native menus would drop the colors and cover the menu; each menu opts out on its own.
    expect([menu.useNativeMenu, submenu.useNativeMenu]).toEqual([false, false]);
    // Groups may share a name, so each shows its color too.
    expect(submenu.items.map(({ title, titleContent }) => [
      title, /claudian-project-color--(\w+)/.exec(((titleContent as DocumentFragment).firstChild as HTMLElement).className)?.[1],
    ])).toEqual([['Code', 'blue'], ['Notes', 'pink'], ['Code', 'green']]);
    submenu.items[2].clickHandler!();
    expect(callbacks.onTabMove).toHaveBeenCalledExactlyOnceWith('A', null, groups[2]);

    // A member is offered only the other groups.
    const memberMenu = openMenu(button(ui, /^Member 1/));
    expect(memberMenu.items.find(({ title }) => title === 'Move to')!.submenu!.items.map(({ title }) => title)).toEqual(['Code', 'Code']);
  });

  it('shows each color before its name in the group menu, marking the current one', () => {
    const { ui } = setup(grouped());
    const colors = openMenu(button(ui, /^Research/)).items.flatMap(({ title, titleContent, checked }) => {
      if (typeof titleContent === 'string') return [];
      const [dot, label] = Array.from(titleContent.childNodes);
      expect(label.textContent).toBe(title);
      return [{ title, color: /claudian-project-color--(\w+)/.exec((dot as HTMLElement).className)?.[1], checked }];
    });
    expect(colors).toEqual(['Gray', 'Pink', 'Red', 'Orange', 'Yellow', 'Green', 'Cyan', 'Blue', 'Purple'].map(title => ({
      title, color: title.toLowerCase(), checked: title === 'Purple',
    })));
  });

  describe('clicking a group name', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('folds on a click, and renames on a double click without folding on the way', () => {
      const { callbacks, ui } = setup(grouped());
      const chip = button(ui, /^Research/);
      fireEvent.click(chip, { detail: 1 });
      vi.runAllTimers();
      expect(callbacks.onTabGroupChange).toHaveBeenCalledExactlyOnceWith('research', { collapsed: true });
      callbacks.onTabGroupChange.mockClear();

      fireEvent.click(chip, { detail: 1 });
      fireEvent.click(chip, { detail: 2 });
      fireEvent.dblClick(chip, { detail: 2 });
      vi.runAllTimers();
      const input = ui.getByRole<HTMLInputElement>('textbox', { name: 'Group name' });
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('Research');
      expect(callbacks.onTabGroupChange).not.toHaveBeenCalled();
    });

    it('restores the fold when a slower double click had already changed it', () => {
      const { callbacks, tabBar, ui } = setup(grouped());
      callbacks.onTabGroupChange.mockImplementation((_id, patch) => tabBar.update(grouped(patch)));
      const chip = button(ui, /^Research/);
      fireEvent.click(chip, { detail: 1 });
      vi.runAllTimers();
      fireEvent.click(chip, { detail: 2 });
      fireEvent.dblClick(chip, { detail: 2 });
      vi.runAllTimers();
      expect(callbacks.onTabGroupChange.mock.calls).toEqual([['research', { collapsed: true }], ['research', { collapsed: false }]]);
      expect(document.activeElement).toBe(ui.getByRole('textbox', { name: 'Group name' }));
    });
  });

  it('renames a group in place, keeping its name when the edit is empty or cancelled', () => {
    const { callbacks, tabBar, ui } = setup(grouped());
    const rename = (value: string, key: string) => {
      chooseMenuItem(openMenu(button(ui, /^(Research|Papers)/)), 'Rename group…');
      const input = ui.getByRole<HTMLInputElement>('textbox', { name: 'Group name' });
      fireEvent.input(input, { target: { value } });
      fireEvent.keyDown(input, { key });
    };
    rename('   ', 'Enter');
    rename('Other', 'Escape');
    expect(callbacks.onTabGroupChange).not.toHaveBeenCalled();
    rename('  Papers ', 'Enter');
    expect(callbacks.onTabGroupChange).toHaveBeenCalledExactlyOnceWith('research', { name: 'Papers' });
    expect(document.activeElement).toBe(button(ui, /^Papers, 2 tabs/));
    expect(callbacks.onTabLabelChange).not.toHaveBeenCalled();

    // Folding away the tab being renamed ends the edit instead of leaving a stray input.
    tabBar.beginRename('B');
    tabBar.update(grouped({ collapsed: true }));
    expect(ui.queryByRole('textbox')).toBeNull();
    expect(names(ui)).toEqual(['A, idle', 'Research, 2 tabs, idle', 'D, idle']);
  });

  describe('dragging', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
  });

  // Badges sit 28px apart: A 0, Research 28, B 56, C 84, D 112.
  it.each([
    ['A', 10, 45, 'just after its name, joining', ['A', 'B', research]],
    ['A', 10, 70, 'between members, joining', ['A', 'C', research]],
    ['A', 10, 98, 'just past its last tab, staying out', ['A', 'D', null]],
    ['D', 120, 92, 'between members, joining', ['D', 'C', research]],
    ['B', 66, 94, 'to its end, staying in', ['B', 'D', research]],
    ['B', 66, 10, 'ahead of every tab, leaving', ['B', 'A', null]],
    ['C', 94, 122, 'past the next tab, leaving', ['C', null, null]],
  ] as const)('drags %s from %ipx to %ipx: %s', (title, from, to, _case, expected) => {
    const { callbacks, ui } = setup(grouped());
    layOut(ui.getAllByRole('button'));
    firePointer('pointerDown', button(ui, new RegExp(`^${title},`)), 0, from);
    firePointer('pointerMove', document, 0, to);
    firePointer('pointerUp', document, 0, to);
    expect(callbacks.onTabMove).toHaveBeenCalledExactlyOnceWith(...expected);
    expect(callbacks.onTabGroupMove).not.toHaveBeenCalled();
  });

  it.each([
    ['right past a tab', 50, ['research', 'E']],
    ['right past a tab and a whole group', 130, ['research', null]],
    ['left past a tab', -28, ['research', 'A']],
  ] as const)('drags a group as one piece %s', (_case, distance, expected) => {
    const code: TabGroup = { ...research, id: 'code', name: 'Code' };
    const { callbacks, container, ui } = setup([
      ...grouped(),
      item({ id: 'E', index: 5, title: 'E', group: code }),
      item({ id: 'F', index: 6, title: 'F', group: code }),
    ]);
    layOutLive(container);
    const [memberB, memberC] = [button(ui, /^B,/), button(ui, /^C,/)];

    firePointer('pointerDown', button(ui, /^Research/), 0, 40);
    firePointer('pointerMove', document, 0, 40 + distance);
    // The members travel folded under the name they belong to, and another group slides aside whole.
    for (const member of [memberB, memberC]) expect(member.classList.contains('claudian-live-sort-folded')).toBe(true);
    const codeOffsets = [/^Code/, /^E,/, /^F,/].map(name => button(ui, name).style.transform);
    expect(codeOffsets).toEqual(Array(3).fill(distance === 130 ? 'translateX(-64px)' : ''));
    firePointer('pointerUp', document, 0, 40 + distance);
    expect(callbacks.onTabGroupMove).toHaveBeenCalledExactlyOnceWith(...expected);
    expect(callbacks.onTabMove).not.toHaveBeenCalled();
    expect(callbacks.onTabGroupChange).not.toHaveBeenCalled();
  });
  });
});
