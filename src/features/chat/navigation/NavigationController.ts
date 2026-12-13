import type { KeyboardNavigationSettings } from '@/core/types';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';
import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

/** Scroll speed in pixels per frame (~60fps = 480px/sec). */
const SCROLL_SPEED = 8;

export interface NavigationControllerDeps {
  getMessagesEl: () => HTMLElement;
  getInputEl: () => ComposerInputElement;
  getSettings: () => KeyboardNavigationSettings;
  isStreaming: () => boolean;
  onScrollUp?: () => void;
  /** Returns true if a UI component (dropdown, modal, mode) should handle Escape instead. */
  shouldSkipEscapeHandling?: () => boolean;
}

export class NavigationController {
  private deps: NavigationControllerDeps;
  private binding:
    | { phase: 'uninitialized' | 'disposed' }
    | { phase: 'bound'; unbind: () => void; scroll?: { direction: 'up' | 'down'; frame: ScheduledAnimationFrame } }
    = { phase: 'uninitialized' };

  // Bound handlers for cleanup
  private boundMessagesKeydown: (e: KeyboardEvent) => void;
  private boundKeyup: (e: KeyboardEvent) => void;
  private boundInputKeydown: (e: KeyboardEvent) => void;
  private readonly boundWindowBlur = () => this.stopScrolling();

  constructor(deps: NavigationControllerDeps) {
    this.deps = deps;
    this.boundMessagesKeydown = (e) => this.handleMessagesKeydown(e);
    this.boundKeyup = (e) => this.handleKeyup(e);
    this.boundInputKeydown = (e) => this.handleInputKeydown(e);
  }

  initialize(): void {
    if (this.binding.phase !== 'uninitialized') return;

    const messagesEl = this.deps.getMessagesEl();
    const inputEl = this.deps.getInputEl();

    // Guard against missing DOM elements
    if (!messagesEl || !inputEl) return;

    // Make messages panel focusable (focus style handled in CSS)
    messagesEl.setAttribute('tabindex', '0');
    messagesEl.addClass('claudian-messages-focusable');

    // Attach event listeners
    messagesEl.addEventListener('keydown', this.boundMessagesKeydown);
    // Release and blur arrive through the window that holds the transcript, which zen can change.
    const unbindKeyboardDocument = bindToOwnerDocument(messagesEl, (doc) => {
      const view = doc.defaultView;
      doc.addEventListener('keyup', this.boundKeyup);
      view?.addEventListener('blur', this.boundWindowBlur);
      return () => {
        this.stopScrolling();
        doc.removeEventListener('keyup', this.boundKeyup);
        view?.removeEventListener('blur', this.boundWindowBlur);
      };
    });

    // Use capture phase to run before other handlers
    inputEl.addEventListener('keydown', this.boundInputKeydown, { capture: true });

    this.binding = {
      phase: 'bound',
      unbind: () => {
        unbindKeyboardDocument();
        messagesEl.removeEventListener('keydown', this.boundMessagesKeydown);
        messagesEl.removeClass('claudian-messages-focusable');
        inputEl.removeEventListener('keydown', this.boundInputKeydown, { capture: true });
      },
    };
  }

  dispose(): void {
    this.stopScrolling();
    if (this.binding.phase === 'bound') this.binding.unbind();
    this.binding = { phase: 'disposed' };
  }

  // ============================================
  // Messages Panel Keyboard Handling
  // ============================================

  private handleMessagesKeydown(e: KeyboardEvent): void {
    const eventTarget = e.target as HTMLElement | null;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(eventTarget?.tagName ?? '')
      || eventTarget?.isContentEditable
      || eventTarget?.closest?.('[contenteditable]:not([contenteditable="false"])')) return;

    // Ignore if any modifier is held - allow system shortcuts (Ctrl+W, Cmd+W, etc.)
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

    const settings = this.deps.getSettings();
    const key = e.key.toLowerCase();

    // Scroll up
    if (key === settings.scrollUpKey.toLowerCase()) {
      e.preventDefault();
      this.deps.onScrollUp?.();
      this.startScrolling('up');
      return;
    }

    // Scroll down
    if (key === settings.scrollDownKey.toLowerCase()) {
      e.preventDefault();
      this.startScrolling('down');
      return;
    }

    // Native smooth scrolling may start with a sub-pixel step. Leave it to the browser.
    if (eventTarget === this.deps.getMessagesEl() && !e.defaultPrevented
      && (key === 'arrowup' || key === 'pageup' || key === 'home')) {
      this.deps.onScrollUp?.();
      return;
    }

    // Focus input (vim 'i' for insert mode)
    if (key === settings.focusInputKey.toLowerCase()) {
      e.preventDefault();
      this.deps.getInputEl().focus();
      return;
    }
  }

  private handleKeyup(e: KeyboardEvent): void {
    const settings = this.deps.getSettings();
    const key = e.key.toLowerCase();

    // Stop scrolling when scroll key is released
    if (
      key === settings.scrollUpKey.toLowerCase() ||
      key === settings.scrollDownKey.toLowerCase()
    ) {
      this.stopScrolling();
    }
  }

  // ============================================
  // Input Keyboard Handling (Escape)
  // ============================================

  private handleInputKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;

    // Ignore if composing (IME support for Chinese, Japanese, Korean, etc.)
    if (e.isComposing) return;

    // If streaming, let existing handler interrupt (don't interfere)
    if (this.deps.isStreaming()) {
      return;
    }

    if (this.deps.shouldSkipEscapeHandling?.()) {
      return;
    }

    // Not streaming, no active UI: blur input and focus messages panel
    e.preventDefault();
    e.stopPropagation();
    this.deps.getInputEl().blur();
    this.deps.getMessagesEl().focus();
  }

  // ============================================
  // Continuous Scrolling with requestAnimationFrame
  // ============================================

  private startScrolling(direction: 'up' | 'down'): void {
    if (this.binding.phase !== 'bound' || this.binding.scroll?.direction === direction) return;
    this.stopScrolling();
    this.scrollStep(direction);
  }

  private stopScrolling(): void {
    if (this.binding.phase !== 'bound' || !this.binding.scroll) return;
    cancelScheduledAnimationFrame(this.binding.scroll.frame);
    delete this.binding.scroll;
  }

  private scrollStep(direction: 'up' | 'down'): void {
    if (this.binding.phase !== 'bound') return;
    const messagesEl = this.deps.getMessagesEl();
    if (!messagesEl) {
      this.stopScrolling();
      return;
    }

    messagesEl.scrollTop += direction === 'up' ? -SCROLL_SPEED : SCROLL_SPEED;
    const frame = scheduleAnimationFrame(() => this.scrollStep(direction), messagesEl.ownerDocument.defaultView);
    this.binding.scroll = { direction, frame };
  }
}
