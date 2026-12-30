/** @vitest-environment jsdom */

import { NavigationSidebar } from '@/features/chat/navigation/NavigationSidebar';

describe('NavigationSidebar', () => {
  let parentEl: HTMLElement;
  let messagesEl: HTMLElement;
  let sidebar: NavigationSidebar;
  let originalMutationObserver: typeof MutationObserver | undefined;
  let mutationCallback: MutationCallback | null;

  beforeEach(() => {
    vi.useFakeTimers();
    originalMutationObserver = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    mutationCallback = null;
    Object.defineProperty(globalThis, 'MutationObserver', {
      value: class MockMutationObserver {
        constructor(callback: MutationCallback) {
          mutationCallback = callback;
        }

        observe(): void {}
        disconnect(): void {}
        takeRecords(): MutationRecord[] {
          return [];
        }
      } as unknown as typeof MutationObserver,
      configurable: true,
    });
    parentEl = document.body.createDiv();
    messagesEl = document.createElement('div');
    Object.defineProperties(messagesEl, {scrollHeight: {value: 500, writable: true, configurable: true}, clientHeight: {value: 500, writable: true, configurable: true}});
    messagesEl.scrollTo = vi.fn((options?: ScrollToOptions | number) => { if (typeof options === 'object') messagesEl.scrollTop = options.top ?? 0; });
    parentEl.appendChild(messagesEl);
  });

  afterEach(() => {
    sidebar?.destroy();
    if (originalMutationObserver === undefined) {
      delete (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    } else {
      Object.defineProperty(globalThis, 'MutationObserver', {
        value: originalMutationObserver,
        configurable: true,
      });
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('initialization', () => {
    it('rolls back global listeners and DOM when observer setup fails', () => {
      const initializationError = new Error('Navigation observer failed');
      const disconnect = vi.fn();
      const removeScrollListener = vi.spyOn(messagesEl, 'removeEventListener');
      const removeDocumentListener = vi.spyOn(parentEl.ownerDocument, 'removeEventListener');
      Object.defineProperty(globalThis, 'MutationObserver', {
        value: class ThrowingMutationObserver {
          observe(): void {
            throw initializationError;
          }

          disconnect(): void {
            disconnect();
          }
        } as unknown as typeof MutationObserver,
        configurable: true,
      });

      expect(() => new NavigationSidebar(
        parentEl,
        messagesEl,
      )).toThrow(initializationError);

      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(removeScrollListener).toHaveBeenCalledWith('scroll', expect.any(Function));
      expect(removeDocumentListener).toHaveBeenCalledWith('click', expect.any(Function));
      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-sidebar')).toBeNull();
    });


  });

  describe('visibility', () => {
    it('should be visible when content overflows', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      const container = parentEl.querySelector<HTMLElement>('.claudian-nav-sidebar');
      expect(container!.classList.contains('visible')).toBe(true);
    });

    it('should batch visibility updates until the next animation frame', () => {
      const requestFrame = vi.spyOn(window, 'requestAnimationFrame');
      try {
        Object.defineProperty(messagesEl, 'scrollHeight', { value: 500, configurable: true });
        Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });

        sidebar = new NavigationSidebar(
          parentEl,
          messagesEl
        );

        const container = parentEl.querySelector<HTMLElement>('.claudian-nav-sidebar');
        expect(container!.classList.contains('visible')).toBe(false);
        Object.defineProperty(messagesEl, 'scrollHeight', { value: 1000, configurable: true });
        sidebar.updateVisibility();
        sidebar.updateVisibility();

        expect(container!.classList.contains('visible')).toBe(false);
        expect(requestFrame).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(16);

        expect(container!.classList.contains('visible')).toBe(true);
      } finally {
        requestFrame.mockRestore();
      }
    });
  });

  describe('scroll to bottom button', () => {
    it('should scroll to bottom when clicked', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });
      messagesEl.scrollTop = 0;

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      const container = parentEl.querySelector<HTMLElement>('.claudian-nav-sidebar');
      const bottomBtn = container!.querySelectorAll<HTMLElement>('button')[0];
      bottomBtn.click();

      expect(vi.mocked(messagesEl.scrollTo).mock.calls.map(call => call[0] as ScrollToOptions).length).toBe(1);
      expect(vi.mocked(messagesEl.scrollTo).mock.calls.map(call => call[0] as ScrollToOptions)[0].top).toBe(1000);
      expect(vi.mocked(messagesEl.scrollTo).mock.calls.map(call => call[0] as ScrollToOptions)[0].behavior).toBe('smooth');
    });
  });

  describe('conversation directory', () => {
    function addMessage(
      el: HTMLElement,
      role: 'user' | 'assistant',
      offset: number,
      tocTitle?: string
    ): HTMLElement {
      const msg = el.createDiv({ cls: `claudian-message claudian-message-${role}` });
      Object.defineProperty(msg, 'offsetTop', { value: offset, configurable: true });
      if (tocTitle) {
        msg.setAttribute('data-toc-title', tocTitle);
      }
      return msg;
    }

    /** Stands in for a prompt's directory button; NavigationSidebar.dom.test.ts uses the real one. */
    function getDirectoryButton(parent: HTMLElement): HTMLElement {
      const button = parent.createEl('button');
      button.addEventListener('click', event => {
        event.stopPropagation();
        sidebar.toggleDirectory(button);
      });
      return button;
    }

    it('should fall back to visible user message text when toc metadata is missing', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 2000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });
      const userMsg = addMessage(messagesEl, 'user', 0);
      userMsg.createDiv({
        cls: 'claudian-message-content',
        text: 'Legacy prompt title\nsecond line',
      });

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      const directoryBtn = getDirectoryButton(parentEl);
      directoryBtn.click();

      const items = parentEl.querySelectorAll<HTMLElement>('.claudian-nav-toc-item');
      expect(items).toHaveLength(1);
      expect(items[0].textContent).toBe('1. Legacy prompt title');
    });

    it('should include user messages marked by data-role when class lookup misses', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 2000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });
      const userMsg = messagesEl.createDiv({
        cls: 'claudian-message',
        attr: { 'data-role': 'user' },
      });
      Object.defineProperty(userMsg, 'offsetTop', { value: 120, configurable: true });
      userMsg.createDiv({
        cls: 'claudian-message-content',
        text: 'Role based prompt',
      });

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      getDirectoryButton(parentEl).click();

      const items = parentEl.querySelectorAll<HTMLElement>('.claudian-nav-toc-item');
      expect(items).toHaveLength(1);
      expect(items[0].textContent).toBe('1. Role based prompt');
    });

    it('should scroll to a selected directory entry and close the directory', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 2000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });
      addMessage(messagesEl, 'user', 0, 'First prompt');
      addMessage(messagesEl, 'assistant', 120, 'Assistant should not appear');
      addMessage(messagesEl, 'user', 400, 'Second prompt');

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      getDirectoryButton(parentEl).click();
      const items = parentEl.querySelectorAll<HTMLElement>('.claudian-nav-toc-item');
      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-toc-popover')).not.toBeNull();
      expect(items).toHaveLength(2);
      expect(items[0].textContent).toBe('1. First prompt');
      expect(items[1].textContent).toBe('2. Second prompt');
      items[1].click();

      const lastCall = vi.mocked(messagesEl.scrollTo).mock.calls.map(call => call[0] as ScrollToOptions)[vi.mocked(messagesEl.scrollTo).mock.calls.map(call => call[0] as ScrollToOptions).length - 1];
      expect(lastCall.top).toBe(390);
      expect(lastCall.behavior).toBe('smooth');
      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-toc-popover')).toBeNull();
    });

    it('should close the directory when the directory button is clicked again', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 2000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });
      addMessage(messagesEl, 'user', 0, 'First prompt');

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      const directoryBtn = getDirectoryButton(parentEl);
      directoryBtn.click();
      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-toc-popover')).not.toBeNull();

      directoryBtn.click();
      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-toc-popover')).toBeNull();
    });

    it('should refresh an open directory when a user message is added', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });

      addMessage(messagesEl, 'user', 0, 'First prompt');

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      const directoryBtn = getDirectoryButton(parentEl);
      directoryBtn.click();
      const newUser = addMessage(messagesEl, 'user', 400, 'New prompt');
      mutationCallback?.([{
        type: 'childList', target: messagesEl, addedNodes: [newUser], removedNodes: [],
      } as unknown as MutationRecord], {} as MutationObserver);
      vi.advanceTimersByTime(16);
      const items = parentEl.querySelectorAll<HTMLElement>('.claudian-nav-toc-item');
      expect(items).toHaveLength(2);
      expect(items[1].textContent).toBe('2. New prompt');
    });

    it('should not rebuild an open directory for assistant content mutations', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 2000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });
      addMessage(messagesEl, 'user', 0, 'First prompt');
      const assistantMsg = addMessage(messagesEl, 'assistant', 120);
      const assistantContent = assistantMsg.createDiv({ cls: 'claudian-message-content' });

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      const directoryBtn = getDirectoryButton(parentEl);
      directoryBtn.click();
      const originalPopover = parentEl.querySelector<HTMLElement>('.claudian-nav-toc-popover');
      expect(originalPopover).not.toBeNull();

      const assistantChunk = assistantContent.createDiv({ text: 'Streaming response chunk' });
      mutationCallback?.([
        {
          type: 'childList',
          target: assistantContent,
          addedNodes: [assistantChunk],
          removedNodes: [],
        } as unknown as MutationRecord,
      ], {} as MutationObserver);
      vi.advanceTimersByTime(16);

      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-toc-popover')).toBe(originalPopover);
    });

    it('should refresh an open directory when a user message toc title changes', () => {
      Object.defineProperty(messagesEl, 'scrollHeight', { value: 2000, configurable: true });
      Object.defineProperty(messagesEl, 'clientHeight', { value: 500, configurable: true });
      const userMsg = addMessage(messagesEl, 'user', 0, 'First prompt');

      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      getDirectoryButton(parentEl).click();
      expect(parentEl.querySelector('.claudian-nav-toc-item')?.textContent).toBe('1. First prompt');

      userMsg.setAttribute('data-toc-title', 'Updated prompt');
      mutationCallback?.([
        {
          type: 'attributes',
          target: userMsg,
          attributeName: 'data-toc-title',
        } as unknown as MutationRecord,
      ], {} as MutationObserver);
      vi.advanceTimersByTime(16);

      const items = parentEl.querySelectorAll<HTMLElement>('.claudian-nav-toc-item');
      expect(items).toHaveLength(1);
      expect(items[0].textContent).toBe('1. Updated prompt');
    });
  });

  describe('destroy', () => {
    it('should remove container from DOM', () => {
      sidebar = new NavigationSidebar(
        parentEl,
        messagesEl
      );

      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-sidebar')).not.toBeNull();

      sidebar.destroy();

      expect(parentEl.querySelector<HTMLElement>('.claudian-nav-sidebar')).toBeNull();
    });
  });
});
