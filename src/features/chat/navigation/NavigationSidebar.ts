import { setIcon } from 'obsidian';

import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';
import { type ConversationDirectoryEntry, getRenderedConversationDirectory } from '@/features/chat/utils/conversationDirectoryTitle';
import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';
import { t } from '@/i18n/i18n';

interface SidebarMount {
  readonly cleanups: Array<() => void>;
  frame?: ScheduledAnimationFrame;
  onNavigate?: (destination: 'away' | 'bottom') => void;
}

/** Close enough to the end that a button back to it would only cover text. */
const AT_END_DISTANCE = 24;

/** Between the directory and the button it opened from, and at least this far from the transcript's edges. */
const DIRECTORY_GAP = 6;
const DIRECTORY_MAX_HEIGHT = 420;
/** Its heading and two prompts. With less beside its button, the directory covers the button. */
const DIRECTORY_MIN_HEIGHT = 110;

interface OpenDirectory {
  /** The prompt's button it opened from. */
  readonly button: HTMLElement;
  readonly el: HTMLElement;
  readonly listEl: HTMLElement;
}

/** The transcript's navigation: the directory of its prompts, opened from any of them, and a button back to the latest message. */
export class NavigationSidebar {
  private container: HTMLElement;
  private bottomBtn!: HTMLButtonElement;
  private directory: OpenDirectory | null = null;
  private mount: SidebarMount | null;
  /** The reader's own disclosure is growing the transcript; that is not new content. */
  private readerResized = false;
  private lastView?: { height: number; width: number; viewport: number; below: number; unread: boolean };

  constructor(
    private parentEl: HTMLElement,
    private messagesEl: HTMLElement,
    /** Includes unrendered prompts; choosing an entry reveals only the needed transcript window. */
    private readonly getDirectoryEntries?: () => readonly ConversationDirectoryEntry[],
  ) {
    this.container = this.parentEl.createDiv({ cls: 'claudian-nav-sidebar' });

    this.mount = { cleanups: [] };
    try {
      this.bottomBtn = this.container.createEl('button', { cls: 'claudian-nav-btn-bottom', attr: { type: 'button' } });
      setIcon(this.bottomBtn, 'arrow-down');
      // Text names the button without the hover tooltip Obsidian makes of an aria-label.
      this.bottomBtn.createSpan({ cls: 'claudian-nav-btn-label', text: t('chat.navigation.scrollToBottom') });

      this.#setupEventListeners(this.mount.cleanups);
      this.#applyVisibility();
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  #setupEventListeners(cleanups: SidebarMount['cleanups']): void {
    const onScroll = () => this.updateVisibility();
    this.messagesEl.addEventListener('scroll', onScroll, { passive: true });
    cleanups.push(() => this.messagesEl.removeEventListener('scroll', onScroll));

    this.bottomBtn.addEventListener('click', () => {
      this.mount?.onNavigate?.('bottom');
      this.messagesEl.scrollTo({ top: this.messagesEl.scrollHeight, behavior: 'smooth' });
    });

    const onDisclosure = (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest?.('[aria-expanded]')) this.readerResized = true;
    };
    this.messagesEl.addEventListener('click', onDisclosure);
    cleanups.push(() => this.messagesEl.removeEventListener('click', onDisclosure));

    const outsideClickHandler = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      const containerContainsTarget = typeof this.container.contains === 'function'
        && this.container.contains(target);
      const popoverContainsTarget = this.directory?.el.contains(target) === true;
      if (!containerContainsTarget && !popoverContainsTarget) {
        this.#closeDirectory();
      }
    };
    // Zen can move the transcript and this sidebar into a pop-out window.
    cleanups.push(bindToOwnerDocument(this.parentEl, (doc) => {
      doc.addEventListener('click', outsideClickHandler);
      return () => doc.removeEventListener('click', outsideClickHandler);
    }));

    // Observe each direct child's size without listening for mutations within replies.
    const ResizeObserverConstructor = this.messagesEl.ownerDocument.defaultView?.ResizeObserver;
    const resize = ResizeObserverConstructor ? new ResizeObserverConstructor(() => this.updateVisibility()) : null;
    if (resize) {
      cleanups.push(() => resize.disconnect());
      resize.observe(this.messagesEl);
      for (const child of Array.from(this.messagesEl.children)) resize.observe(child);
    }

    if (typeof MutationObserver !== 'undefined') {
      const children = new MutationObserver((mutations) => {
        if (resize) this.#observeChildSizes(resize, mutations);
        if (this.#changesDirectory(mutations)) this.#refreshDirectory();
        this.updateVisibility();
      });
      cleanups.push(() => children.disconnect());
      children.observe(this.messagesEl, { childList: true });
      // The attribute filter keeps this subtree observer silent while replies render.
      const titles = new MutationObserver((mutations) => {
        if (this.#changesDirectory(mutations)) this.#refreshDirectory();
      });
      cleanups.push(() => titles.disconnect());
      titles.observe(this.messagesEl, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-toc-title'],
      });
    }
  }

  #observeChildSizes(observer: ResizeObserver, mutations: MutationRecord[]): void {
    for (const mutation of mutations) {
      for (const node of Array.from(mutation.removedNodes)) {
        if (node.nodeType === Node.ELEMENT_NODE) observer.unobserve(node as Element);
      }
      for (const node of Array.from(mutation.addedNodes)) {
        if (node.nodeType === Node.ELEMENT_NODE && node.parentNode === this.messagesEl) observer.observe(node as Element);
      }
    }
  }

  /**
   * Updates visibility of the sidebar based on scroll state.
   * Visible if content overflows.
   */
  updateVisibility(): void {
    const mount = this.mount;
    if (!mount || mount.frame) return;
    mount.frame = scheduleAnimationFrame(() => {
      mount.frame = undefined;
      this.#applyVisibility();
    }, this.messagesEl.ownerDocument.defaultView ?? null);
  }

  #applyVisibility(): void {
    const { scrollTop, scrollHeight, clientHeight, clientWidth } = this.messagesEl;
    // Scrolling up changes only the distance to the end. Expansion above a
    // stationary reader changes only the height. New output below changes both, as does rewrapping at a new width.
    const below = scrollHeight - clientHeight - scrollTop;
    const previous = this.lastView;
    const unread = below > 1 && !!previous && (previous.unread
      || (!this.readerResized && clientWidth === previous.width && scrollHeight > previous.height && below > previous.below + 1));
    if (previous && scrollHeight !== previous.height) this.readerResized = false;
    if (clientHeight > 0) this.lastView = { height: scrollHeight, width: clientWidth, viewport: clientHeight, below, unread };
    // A hidden tab measures nothing and returns at its old size.
    if (this.directory && previous && clientHeight > 0 && (clientWidth !== previous.width || clientHeight !== previous.viewport)) {
      const { button, el, listEl } = this.directory;
      this.#place(el, button);
      const focused = el.ownerDocument.activeElement;
      if (listEl.contains(focused)) focused?.scrollIntoView({ block: 'nearest' });
    }
    const isScrollable = unread || scrollHeight > clientHeight + 50;
    this.bottomBtn.classList.toggle('claudian-nav-new-content', unread);
    this.bottomBtn.classList.toggle('claudian-nav-at-end', below <= AT_END_DISTANCE);
    this.container.classList.toggle('visible', isScrollable);
  }

  #readEntries(): readonly ConversationDirectoryEntry[] {
    return this.getDirectoryEntries?.() ?? getRenderedConversationDirectory(this.messagesEl);
  }

  #changesDirectory(mutations: MutationRecord[]): boolean {
    return mutations.some((mutation) => {
      if (mutation.type === 'attributes') {
        return mutation.attributeName === 'data-toc-title'
          && this.#isDirectoryMessageElement(mutation.target);
      }
      if (mutation.type !== 'childList') return false;
      return Array.from(mutation.addedNodes).some(node => this.#nodeContainsDirectoryMessage(node))
        || Array.from(mutation.removedNodes).some(node => this.#nodeContainsDirectoryMessage(node));
    });
  }

  #nodeContainsDirectoryMessage(node: Node): boolean {
    if (this.#isDirectoryMessageElement(node)) return true;
    const candidate = node as { querySelector?: (selector: string) => Element | null };
    return typeof candidate.querySelector === 'function'
      && candidate.querySelector('.claudian-message-user, [data-role="user"]') !== null;
  }

  #isDirectoryMessageElement(node: Node): boolean {
    const candidate = node as {
      matches?: (selector: string) => boolean;
      classList?: { contains?: (className: string) => boolean };
      getAttribute?: (name: string) => string | null;
    };
    if (typeof candidate.matches === 'function') {
      return candidate.matches('.claudian-message-user, [data-role="user"]');
    }
    return candidate.classList?.contains?.('claudian-message-user') === true
      || candidate.getAttribute?.('data-role') === 'user';
  }

  /** The view's host key scope dismisses this disclosure before a turn can be stopped. */
  handleEscape(): boolean {
    if (!this.directory) return false;
    // The user may have moved on to type elsewhere, and their focus stays there.
    const { el } = this.directory;
    this.#closeDirectory(el.contains(el.ownerDocument.activeElement));
    return true;
  }

  /** Opens the directory beside `button`, or closes the one it opened. The keyboard needs focus moved into it. */
  toggleDirectory(button: HTMLElement, takeFocus = false): void {
    const opened = this.directory?.button;
    this.#closeDirectory();
    if (opened !== button) this.#openDirectory(button, takeFocus);
  }

  #openDirectory(button: HTMLElement, takeFocus: boolean): void {
    const entries = this.#readEntries();
    if (entries.length === 0) return;
    button.setAttribute('aria-expanded', 'true');
    const el = this.parentEl.createDiv({ cls: 'claudian-nav-toc-popover' });
    el.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      this.#closeDirectory(true);
    });
    el.createDiv({ cls: 'claudian-nav-toc-title', text: t('chat.navigation.directory') });
    const listEl = el.createDiv({ cls: 'claudian-nav-toc-list' });
    const current = this.#renderDirectory(listEl, entries, button);
    this.directory = { button, el, listEl };
    this.#place(el, button);
    listEl.scrollTop = current.offsetTop - listEl.offsetTop - (listEl.clientHeight - current.offsetHeight) / 2;
    if (takeFocus) current.focus({ preventScroll: true });
  }

  /** Below the button, or above it when only that side has the room. */
  #place(el: HTMLElement, button: HTMLElement): void {
    el.setCssProps({ '--claudian-directory-max-height': `${DIRECTORY_MAX_HEIGHT}px` });
    const height = el.offsetHeight;
    const frame = this.parentEl.getBoundingClientRect();
    const anchor = button.getBoundingClientRect();
    // A resize can find the button scrolled out of the transcript.
    const top = Math.min(Math.max(anchor.top - frame.top, 0), frame.height);
    const bottom = Math.min(Math.max(anchor.bottom - frame.top, 0), frame.height);
    const below = frame.height - bottom - 2 * DIRECTORY_GAP;
    const above = top - 2 * DIRECTORY_GAP;
    const up = above > below && height > below;
    const room = up ? above : below;
    const covers = room < Math.min(height, DIRECTORY_MIN_HEIGHT);
    el.setCssProps({
      '--claudian-directory-max-height': `${Math.min(covers ? frame.height - 2 * DIRECTORY_GAP : room, DIRECTORY_MAX_HEIGHT)}px`,
      '--claudian-directory-top': covers ? `${DIRECTORY_GAP}px` : up ? 'auto' : `${bottom + DIRECTORY_GAP}px`,
      '--claudian-directory-bottom': up && !covers ? `${frame.height - top + DIRECTORY_GAP}px` : 'auto',
    });
  }

  /** Lists the prompts and marks the one `button` belongs to. Returns that item, or the first without one. */
  #renderDirectory(listEl: HTMLElement, entries: readonly ConversationDirectoryEntry[], button: HTMLElement): HTMLElement {
    listEl.empty();
    const items = entries.map((entry, index) => {
      const itemEl = listEl.createEl('button', {
        cls: 'claudian-nav-toc-item',
        text: `${index + 1}. ${entry.title}`,
        attr: { type: 'button', ...(entry.element?.contains(button) ? { 'aria-current': 'true' } : {}) },
      });
      itemEl.addEventListener('click', event => {
        this.#goTo(entry);
        // Only the keyboard needs its place back; focus would keep the old prompt's action row showing.
        this.#closeDirectory(event.detail === 0);
      });
      return itemEl;
    });
    return items.find(item => item.hasAttribute('aria-current')) ?? items[0];
  }

  #goTo(entry: ConversationDirectoryEntry): void {
    this.mount?.onNavigate?.('away');
    const element = entry.reveal();
    if (element) this.#scrollToElement(element);
  }

  /** Rereads the prompts; an open directory keeps its place and only its list is rebuilt. */
  #refreshDirectory(): void {
    if (!this.directory) return;
    const entries = this.#readEntries();
    const { button, listEl } = this.directory;
    // A rerender replaces the prompt with its button.
    if (entries.length === 0 || !button.isConnected) {
      this.#closeDirectory();
      return;
    }
    const focused = Array.from(listEl.children).indexOf(listEl.ownerDocument.activeElement as Element);
    this.#renderDirectory(listEl, entries, button);
    if (focused >= 0) (listEl.children[Math.min(focused, entries.length - 1)] as HTMLElement).focus({ preventScroll: true });
  }

  #closeDirectory(restoreFocus = false): void {
    if (!this.directory) return;
    const { button, el } = this.directory;
    this.directory = null;
    el.remove();
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus({ preventScroll: true });
  }

  #scrollToElement(el: HTMLElement): void {
    this.messagesEl.scrollTo({
      top: Math.max(el.offsetTop - 10, 0),
      behavior: 'smooth',
    });
  }

  setOnNavigate(callback: SidebarMount['onNavigate'] | null): void {
    if (this.mount) this.mount.onNavigate = callback ?? undefined;
  }

  destroy(): void {
    const mount = this.mount;
    if (!mount) return;
    this.mount = null;
    if (mount.frame) cancelScheduledAnimationFrame(mount.frame);
    this.#closeDirectory();
    for (const cleanup of mount.cleanups) cleanup();
    this.container.remove();
  }
}
