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

/** Resting on the rail opens the directory; crossing it on the way elsewhere does not. */
const HOVER_OPEN_DELAY_MS = 120;
/** Time to cross the gap between the rail and the directory. */
const HOVER_CLOSE_DELAY_MS = 220;
/** The rail shows at most this many prompts, centred on the one being read. */
const MAX_TICKS = 40;
/** A prompt counts as being read once it passes this share of the viewport. */
const READING_LINE = 0.35;
/** Close enough to the end that a button back to it would only cover text. */
const AT_END_DISTANCE = 24;

interface HoverTimer {
  readonly id: number;
  readonly view: Window;
}

type DirectoryState =
  | { phase: 'closed' }
  | { phase: 'opening'; timer: HoverTimer }
  | { phase: 'open'; el: HTMLElement; listEl: HTMLElement; items: HTMLElement[]; closing?: HoverTimer };

/**
 * The transcript's navigation: a rail with one tick per prompt, its directory and
 * previous/next controls, and a button back to the latest message.
 */
export class NavigationSidebar {
  private container: HTMLElement;
  private topBtn!: HTMLButtonElement;
  private prevBtn!: HTMLButtonElement;
  private tocBtn!: HTMLButtonElement;
  private nextBtn!: HTMLButtonElement;
  private bottomBtn!: HTMLButtonElement;
  private railEl!: HTMLElement;
  private ticksEl!: HTMLElement;
  private directory: DirectoryState = { phase: 'closed' };
  private mount: SidebarMount | null;
  /** Null until the next frame reads the prompts again. */
  private entries: readonly ConversationDirectoryEntry[] | null = null;
  private current = -1;
  /** The reader's own disclosure is growing the transcript; that is not new content. */
  private readerResized = false;
  private lastView?: { height: number; width: number; below: number; unread: boolean };

  constructor(
    private parentEl: HTMLElement,
    private messagesEl: HTMLElement,
    /** Includes unrendered prompts; choosing an entry reveals only the needed transcript window. */
    private readonly getDirectoryEntries?: () => readonly ConversationDirectoryEntry[],
  ) {
    this.container = this.parentEl.createDiv({ cls: 'claudian-nav-sidebar' });

    this.mount = { cleanups: [] };
    try {
      this.railEl = this.container.createDiv({ cls: 'claudian-nav-rail' });
      this.topBtn = this.#createButton(this.railEl, 'claudian-nav-btn-top', 'chevrons-up', t('chat.navigation.scrollToTop'));
      this.prevBtn = this.#createButton(this.railEl, 'claudian-nav-btn-prev', 'chevron-up', t('chat.navigation.previousMessage'));
      this.tocBtn = this.#createButton(this.railEl, 'claudian-nav-btn-toc', null, t('chat.navigation.directory'));
      this.ticksEl = this.tocBtn.createSpan({ cls: 'claudian-nav-ticks', attr: { 'aria-hidden': 'true' } });
      this.tocBtn.setAttribute('aria-expanded', 'false');
      this.nextBtn = this.#createButton(this.railEl, 'claudian-nav-btn-next', 'chevron-down', t('chat.navigation.nextMessage'));
      this.bottomBtn = this.#createButton(this.container, 'claudian-nav-btn-bottom', 'arrow-down', t('chat.navigation.scrollToBottom'));

      this.#setupEventListeners(this.mount.cleanups);
      this.#applyVisibility();
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  #createButton(parent: HTMLElement, cls: string, icon: string | null, label: string): HTMLButtonElement {
    const btn = parent.createEl('button', {
      cls: `claudian-nav-btn ${cls}`,
      attr: { type: 'button', 'aria-label': label },
    });
    if (icon) setIcon(btn, icon);
    return btn;
  }

  #setupEventListeners(cleanups: SidebarMount['cleanups']): void {
    const onScroll = () => this.updateVisibility();
    this.messagesEl.addEventListener('scroll', onScroll, { passive: true });
    cleanups.push(() => this.messagesEl.removeEventListener('scroll', onScroll));

    // Button clicks
    this.topBtn.addEventListener('click', () => {
      this.mount?.onNavigate?.('away');
      this.messagesEl.scrollTo({ top: 0, behavior: 'smooth' });
    });

    this.bottomBtn.addEventListener('click', () => {
      this.mount?.onNavigate?.('bottom');
      this.messagesEl.scrollTo({ top: this.messagesEl.scrollHeight, behavior: 'smooth' });
    });

    this.prevBtn.addEventListener('click', () => this.#scrollToMessage('prev'));
    this.nextBtn.addEventListener('click', () => this.#scrollToMessage('next'));
    this.tocBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      // A mouse can pick a tick, since hovering already shows the directory; touch and keyboard open it.
      const tick = event.pointerType === 'touch' ? null
        : (event.target as HTMLElement).closest<HTMLElement>('.claudian-nav-tick');
      const entry = tick && this.entries?.[Number(tick.dataset.index)];
      if (entry) this.#goTo(entry);
      else this.#toggleDirectory();
    });
    this.railEl.addEventListener('mouseenter', () => this.#hoverDirectory());
    this.railEl.addEventListener('mouseleave', () => this.#leaveDirectory());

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
      const popoverContainsTarget = this.directory.phase === 'open' && this.directory.el.contains(target);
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
    if (clientHeight > 0) this.lastView = { height: scrollHeight, width: clientWidth, below, unread };
    const isScrollable = unread || scrollHeight > clientHeight + 50;
    const entries = this.entries ??= this.#readEntries();
    // Read every position before the writes below invalidate layout.
    const current = isScrollable ? this.#findCurrent(entries, scrollTop, clientHeight, below) : -1;
    this.bottomBtn.classList.toggle('claudian-nav-new-content', unread);
    this.bottomBtn.classList.toggle('claudian-nav-at-end', below <= AT_END_DISTANCE);
    this.container.classList.toggle('visible', isScrollable);
    this.#showCurrent(entries, current);
  }

  #readEntries(): readonly ConversationDirectoryEntry[] {
    return this.getDirectoryEntries?.() ?? getRenderedConversationDirectory(this.messagesEl);
  }

  /** The last prompt above the reading line; only rendered prompts have a position. */
  #findCurrent(
    entries: readonly ConversationDirectoryEntry[], scrollTop: number, clientHeight: number, below: number,
  ): number {
    if (below <= 1) return entries.length - 1;
    const line = scrollTop + clientHeight * READING_LINE;
    let current = entries.findIndex(entry => entry.element);
    for (let index = current + 1; index > 0 && index < entries.length; index += 1) {
      const { element } = entries[index];
      if (!element || element.offsetTop > line) break;
      current = index;
    }
    return current;
  }

  /** Marks the prompt being read on the rail and in an open directory. */
  #showCurrent(entries: readonly ConversationDirectoryEntry[], current: number): void {
    const start = Math.max(0, Math.min(current - MAX_TICKS / 2, entries.length - MAX_TICKS));
    const count = Math.min(entries.length, MAX_TICKS);
    if (this.ticksEl.childElementCount !== count) {
      this.ticksEl.empty();
      for (let index = 0; index < count; index += 1) this.ticksEl.createSpan({ cls: 'claudian-nav-tick' });
    }
    Array.from(this.ticksEl.children).forEach((tick, offset) => {
      (tick as HTMLElement).dataset.index = String(start + offset);
      tick.classList.toggle('is-current', start + offset === current);
    });
    this.current = current;
    if (this.directory.phase === 'open') this.#markCurrentItem(this.directory.items);
  }

  #markCurrentItem(items: readonly HTMLElement[]): void {
    items.forEach((item, index) => {
      if (index === this.current) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    });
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
    if (this.directory.phase !== 'open') return false;
    // The pointer can open it while the user types elsewhere, and their focus stays there.
    const { el } = this.directory;
    this.#closeDirectory(el.contains(el.ownerDocument.activeElement));
    return true;
  }

  #toggleDirectory(): void {
    if (this.directory.phase === 'open') this.#closeDirectory();
    else this.#openDirectory();
  }

  #hoverDirectory(): void {
    if (this.directory.phase === 'open') {
      this.#cancelTimer(this.directory.closing);
      this.directory.closing = undefined;
    } else if (this.directory.phase === 'closed') {
      this.directory = { phase: 'opening', timer: this.#startTimer(() => this.#openDirectory(), HOVER_OPEN_DELAY_MS) };
    }
  }

  #leaveDirectory(): void {
    if (this.directory.phase === 'opening') {
      this.#closeDirectory();
    } else if (this.directory.phase === 'open') {
      this.#cancelTimer(this.directory.closing);
      this.directory.closing = this.#startTimer(() => {
        // Keyboard focus inside keeps the directory open after the pointer leaves.
        if (this.directory.phase === 'open'
          && !this.directory.el.contains(this.directory.el.ownerDocument.activeElement)) this.#closeDirectory();
      }, HOVER_CLOSE_DELAY_MS);
    }
  }

  #startTimer(run: () => void, delay: number): HoverTimer {
    const view = this.parentEl.ownerDocument.defaultView ?? window;
    return { view, id: view.setTimeout(run, delay) };
  }

  #cancelTimer(timer: HoverTimer | undefined): void {
    timer?.view.clearTimeout(timer.id);
  }

  #openDirectory(): void {
    this.#closeDirectory();
    this.tocBtn.setAttribute('aria-expanded', 'true');
    const el = this.parentEl.createDiv({ cls: 'claudian-nav-toc-popover' });
    el.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      this.#closeDirectory(true);
    });
    el.addEventListener('mouseenter', () => this.#hoverDirectory());
    el.addEventListener('mouseleave', () => this.#leaveDirectory());
    el.createDiv({ cls: 'claudian-nav-toc-title', text: t('chat.navigation.directory') });
    const listEl = el.createDiv({ cls: 'claudian-nav-toc-list' });
    this.entries = this.#readEntries();
    const items = this.#renderDirectory(listEl, this.entries);
    this.directory = { phase: 'open', el, listEl, items };
    const item = items[this.current];
    if (item) listEl.scrollTop = item.offsetTop - listEl.offsetTop - (listEl.clientHeight - item.offsetHeight) / 2;
  }

  #renderDirectory(listEl: HTMLElement, entries: readonly ConversationDirectoryEntry[]): HTMLElement[] {
    listEl.empty();
    if (entries.length === 0) {
      listEl.createDiv({
        cls: 'claudian-nav-toc-empty',
        text: t('chat.navigation.emptyDirectory'),
      });
      return [];
    }

    const items = entries.map((entry, index) => {
      const itemEl = listEl.createEl('button', {
        cls: 'claudian-nav-toc-item',
        text: `${index + 1}. ${entry.title}`,
        attr: { type: 'button' },
      });
      itemEl.addEventListener('click', () => {
        this.#goTo(entry);
        this.#closeDirectory(true);
      });
      return itemEl;
    });
    this.#markCurrentItem(items);
    return items;
  }

  #goTo(entry: ConversationDirectoryEntry): void {
    this.mount?.onNavigate?.('away');
    const element = entry.reveal();
    if (element) this.#scrollToElement(element);
  }

  /** Rereads the prompts; an open directory keeps its place and only its list is rebuilt. */
  #refreshDirectory(): void {
    this.entries = null;
    this.updateVisibility();
    if (this.directory.phase !== 'open') return;
    this.entries = this.#readEntries();
    this.directory.items = this.#renderDirectory(this.directory.listEl, this.entries);
  }

  #closeDirectory(restoreFocus = false): void {
    if (this.directory.phase === 'opening') this.#cancelTimer(this.directory.timer);
    if (this.directory.phase === 'open') {
      this.#cancelTimer(this.directory.closing);
      this.directory.el.remove();
    }
    this.directory = { phase: 'closed' };
    // Construction can fail before the toggle exists; destroy() still closes the directory.
    this.tocBtn?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.tocBtn?.focus({ preventScroll: true });
  }

  #scrollToElement(el: HTMLElement): void {
    this.messagesEl.scrollTo({
      top: Math.max(el.offsetTop - 10, 0),
      behavior: 'smooth',
    });
  }

  /**
   * Scrolls to previous or next user message, skipping assistant messages.
   */
  #scrollToMessage(direction: 'prev' | 'next'): void {
    const messages = Array.from(this.messagesEl.querySelectorAll<HTMLElement>('.claudian-message-user'));

    if (messages.length === 0) return;

    const scrollTop = this.messagesEl.scrollTop;
    const threshold = 30;
    const target = direction === 'prev'
      // The last message strictly above the current scroll position
      ? [...messages].reverse().find(message => message.offsetTop < scrollTop - threshold)
      // The first message strictly below the current scroll position
      : messages.find(message => message.offsetTop > scrollTop + threshold);
    if (target) {
      this.mount?.onNavigate?.('away');
      this.#scrollToElement(target);
      return;
    }
    // Past the last prompt in that direction, jump to the transcript's edge.
    const toBottom = direction === 'next';
    this.mount?.onNavigate?.(toBottom ? 'bottom' : 'away');
    this.messagesEl.scrollTo({ top: toBottom ? this.messagesEl.scrollHeight : 0, behavior: 'smooth' });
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
