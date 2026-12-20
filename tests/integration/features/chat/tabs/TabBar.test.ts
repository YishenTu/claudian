/** @vitest-environment jsdom */
import { fireEvent } from '@testing-library/dom';

import type { TabBarItem } from '@/features/chat/tabs/ChatTab';
import { TabBar, type TabBarCallbacks } from '@/features/chat/tabs/TabBar';

// Helper to create mock callbacks
function createMockCallbacks(): TabBarCallbacks {
  return {
    onTabClick: vi.fn(),
    onTabClose: vi.fn(),
    onTabLabelChange: vi.fn(),
    onTabMove: vi.fn(),
    onTabGroupCreate: vi.fn(),
    onTabGroupChange: vi.fn(),
    onTabGroupMove: vi.fn(),
    onTabGroupRemove: vi.fn(),
    onTabGroupClose: vi.fn(),
  };
}

// Helper to create tab bar items
function createTabBarItem(overrides: Partial<TabBarItem> = {}): TabBarItem {
  return {
    id: 'tab-1',
    index: 1,
    title: 'Test Tab',
    isActive: false,
    isWorking: false,
    attention: null,
    canClose: true,
    ...overrides,
  };
}

describe('TabBar', () => {
  describe('badge rendering', () => {

    it('does not expose a provider-specific tab styling hook', () => {
      const containerEl = document.createElement('div');
      const callbacks = createMockCallbacks();
      const tabBar = new TabBar(containerEl, callbacks);

      tabBar.update([createTabBarItem()]);

      expect(containerEl.children[0].getAttribute('data-provider')).toBeNull();
    });

    it('should render restored expanded title state', () => {
      const containerEl = document.createElement('div');
      const callbacks = createMockCallbacks();
      const tabBar = new TabBar(containerEl, callbacks);

      tabBar.expandTitles(['tab-1']);
      tabBar.update([createTabBarItem({ id: 'tab-1', index: 1, title: 'Restored Title' })]);

      expect(containerEl.children[0].textContent).toBe('Restored Title');
      expect(containerEl.children[0].getAttribute('data-title-expanded')).toBe('true');
      expect(tabBar.getExpandedTitleTabIds()).toEqual(['tab-1']);
    });

    it('should truncate expanded title labels with a literal ellipsis suffix', () => {
      const containerEl = document.createElement('div');
      const callbacks = createMockCallbacks();
      const tabBar = new TabBar(containerEl, callbacks);
      const title = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

      tabBar.update([createTabBarItem({ title })]);
      fireEvent.doubleClick(containerEl.children[0]);

      expect(containerEl.children[0].textContent).toBe('ABCDEFGHIJKLMNOPQRSTUVWXYZ012...');
    });

    it('should preserve horizontal scroll position across tab bar updates', () => {
      const containerEl = document.createElement('div');
      const callbacks = createMockCallbacks();
      const tabBar = new TabBar(containerEl, callbacks);

      tabBar.update([
        createTabBarItem({ id: 'tab-1', index: 1 }),
        createTabBarItem({ id: 'tab-2', index: 2 }),
      ]);
      containerEl.scrollLeft = 72;

      tabBar.update([
        createTabBarItem({ id: 'tab-1', index: 1 }),
        createTabBarItem({ id: 'tab-2', index: 2, isActive: true }),
      ]);

      expect(containerEl.scrollLeft).toBe(72);
    });

    it('should restore the last known scroll position when live DOM scroll resets before update', () => {
      const containerEl = document.createElement('div');
      const callbacks = createMockCallbacks();
      const tabBar = new TabBar(containerEl, callbacks);

      tabBar.update([
        createTabBarItem({ id: 'tab-1', index: 1 }),
        createTabBarItem({ id: 'tab-2', index: 2 }),
        createTabBarItem({ id: 'tab-3', index: 3 }),
      ]);
      containerEl.scrollLeft = 96;
      fireEvent.scroll(containerEl);
      containerEl.scrollLeft = 0;

      tabBar.update([
        createTabBarItem({ id: 'tab-1', index: 1 }),
        createTabBarItem({ id: 'tab-2', index: 2 }),
        createTabBarItem({ id: 'tab-3', index: 3, isActive: true }),
      ]);

      expect(containerEl.scrollLeft).toBe(96);
    });
  });

  describe('badge state classes', () => {

    it.each([
      [{}, 'idle', 'claudian-tab-badge-idle'],
      [{ isWorking: true }, 'working', 'claudian-tab-badge-streaming'],
      [{ attention: { kind: 'action-required', since: 1 } }, 'needs your input', 'claudian-tab-badge-action-required'],
    ] as const)('should show the current tab as current without hiding its state', (overrides, status, stateClass) => {
      const containerEl = document.createElement('div');
      const tabBar = new TabBar(containerEl, createMockCallbacks());
      const badges = () => [...containerEl.children].map(badge => ({
        name: badge.getAttribute('aria-label'),
        current: badge.getAttribute('aria-current'),
        underlined: badge.classList.contains('claudian-tab-badge-active'),
        hasState: badge.classList.contains(stateClass),
      }));
      const current = { name: `Test Tab, ${status}`, current: 'true', underlined: true, hasState: true };
      const other = { ...current, current: null, underlined: false };

      tabBar.update([createTabBarItem({ id: 'a', ...overrides, isActive: true }), createTabBarItem({ id: 'b', ...overrides })]);
      expect(badges()).toEqual([current, other]);

      // Switching tabs reuses the badges, so the old one must stop being current.
      tabBar.update([createTabBarItem({ id: 'a', ...overrides }), createTabBarItem({ id: 'b', ...overrides, isActive: true })]);
      expect(badges()).toEqual([other, current]);
    });

    it('should prioritize action-required attention over ongoing work', () => {
      const containerEl = document.createElement('div');
      const callbacks = createMockCallbacks();
      const tabBar = new TabBar(containerEl, callbacks);

      tabBar.update([createTabBarItem({
        isWorking: true,
        attention: { kind: 'action-required', since: 1 },
      })]);

      expect(containerEl.children[0].classList.contains('claudian-tab-badge-action-required')).toBe(true);
      expect(containerEl.children[0].classList.contains('claudian-tab-badge-streaming')).toBe(false);
    });

    it.each(['completed', 'error'] as const)(
      'should keep showing ongoing work over an unread %s result',
      (outcome) => {
        const containerEl = document.createElement('div');
        const callbacks = createMockCallbacks();
        const tabBar = new TabBar(containerEl, callbacks);

        tabBar.update([createTabBarItem({
          isWorking: true,
          attention: { kind: 'review', outcome, since: 1 },
        })]);

        expect(containerEl.children[0].classList.contains('claudian-tab-badge-streaming')).toBe(true);
        expect(containerEl.children[0].classList.contains('claudian-tab-badge-review')).toBe(false);
        expect(containerEl.children[0].classList.contains('claudian-tab-badge-review-error')).toBe(false);
      },
    );

    it.each([
      [createTabBarItem(), 'idle', 'claudian-tab-badge-idle', []],
      [createTabBarItem({ isWorking: true }), 'working', 'claudian-tab-badge-streaming', []],
      [createTabBarItem({ attention: { kind: 'review', outcome: 'completed', since: 1 } }), 'finished, ready to review', 'claudian-tab-badge-review', ['claudian-tab-badge-action-required']],
      [createTabBarItem({ attention: { kind: 'review', outcome: 'error', since: 1 } }), 'stopped with an error, ready to review', 'claudian-tab-badge-review-error', ['claudian-tab-badge-review']],
      [createTabBarItem({ attention: { kind: 'action-required', since: 1 } }), 'needs your input', 'claudian-tab-badge-action-required', ['claudian-tab-badge-review']],
    ] as const)('should expose the color state in the accessible label', (item, status, expectedClass, forbiddenClasses) => {
      const containerEl = document.createElement('div');
      const callbacks = createMockCallbacks();
      const tabBar = new TabBar(containerEl, callbacks);

      tabBar.update([item]);

      const badge = containerEl.children[0];
      expect(badge.getAttribute('aria-label')).toBe(`Test Tab, ${status}`);
      expect(badge.classList.contains(expectedClass)).toBe(true);
      expect(forbiddenClasses.filter(className => badge.classList.contains(className))).toEqual([]);
    });
  });

});

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
