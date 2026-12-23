import { setIcon } from 'obsidian';

import { getSelectionTextWithMath, rangeHasMath } from '@/features/chat/rendering/markdown/renderedMath';
import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

const MESSAGE_SELECTOR = '.claudian-message';
const BUTTON_GAP_PX = 6;
const EDGE_PADDING_PX = 8;

export interface MessageQuoteControllerOptions {
  messagesEl: HTMLElement;
  label: string;
  onQuote: (text: string) => void;
  /** Second action, offered only while the conversation can open a side chat. */
  sideChat: {
    label: string;
    isAvailable: () => boolean;
    onAsk: (text: string) => void;
  };
}

interface QuoteActions {
  readonly rootEl: HTMLElement;
  readonly sideChatButton: HTMLButtonElement;
}

/** Formats selected message text as a Markdown blockquote. */
export function formatSelectionQuote(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (line ? `> ${line}` : '>'))
    .join('\n');
}

/** Appends a quote block to the composer, leaving the caret on a fresh line below it. */
export function appendQuoteToComposer(inputEl: ComposerInputElement, quote: string): void {
  const currentValue = inputEl.value;
  let separator = '';
  if (currentValue.trim()) {
    if (currentValue.endsWith('\n\n')) separator = '';
    else if (currentValue.endsWith('\n')) separator = '\n';
    else separator = '\n\n';
  }
  const insertion = `${separator}${quote}\n\n`;
  if (inputEl.replaceText) inputEl.replaceText(currentValue.length, currentValue.length, insertion);
  else inputEl.value = `${currentValue}${insertion}`;

  const cursorPosition = inputEl.value.length;
  inputEl.selectionStart = cursorPosition;
  inputEl.selectionEnd = cursorPosition;

  const EventConstructor = inputEl.ownerDocument.defaultView?.Event ?? Event;
  inputEl.dispatchEvent(new EventConstructor('input', { bubbles: true }));
  inputEl.focus();
}

/**
 * Shows floating quote actions over text selected inside chat messages.
 * The buttons never take focus, so the selection survives until it is quoted.
 */
export class MessageQuoteController {
  readonly #messagesEl: HTMLElement;
  readonly #options: MessageQuoteControllerOptions;
  readonly #unbindDocument: () => void;
  #presentation: { actions?: QuoteActions } | null = {};

  readonly #onMouseUp = (): void => {
    this.#showForCurrentSelection();
  };

  readonly #onSelectionChange = (): void => {
    if (this.#presentation?.actions && !this.#presentation.actions.rootEl.hidden) this.#showForCurrentSelection();
  };

  readonly #onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') this.#hide();
  };

  readonly #onScroll = (): void => {
    this.#hide();
  };

  constructor(options: MessageQuoteControllerOptions) {
    this.#messagesEl = options.messagesEl;
    this.#options = options;

    this.#messagesEl.addEventListener('mouseup', this.#onMouseUp);
    this.#messagesEl.addEventListener('scroll', this.#onScroll, { passive: true });
    // Zen can move the transcript into a pop-out window; its selection changes arrive there.
    this.#unbindDocument = bindToOwnerDocument(this.#messagesEl, (doc) => {
      doc.addEventListener('selectionchange', this.#onSelectionChange);
      doc.addEventListener('keydown', this.#onKeyDown);
      return () => {
        this.#hide();
        doc.removeEventListener('selectionchange', this.#onSelectionChange);
        doc.removeEventListener('keydown', this.#onKeyDown);
      };
    });
  }

  dispose(): void {
    if (!this.#presentation) return;
    const { actions } = this.#presentation;
    this.#presentation = null;
    this.#messagesEl.removeEventListener('mouseup', this.#onMouseUp);
    this.#messagesEl.removeEventListener('scroll', this.#onScroll);
    this.#unbindDocument();
    actions?.rootEl.remove();
  }

  #showForCurrentSelection(): void {
    const range = this.#getMessageSelectionRange();
    if (!range) {
      this.#hide();
      return;
    }
    const hostEl = this.#messagesEl.parentElement;
    if (!hostEl || !this.#presentation) return;

    const { rootEl, sideChatButton } = this.#ensureActions(hostEl, this.#presentation);
    sideChatButton.hidden = !this.#options.sideChat.isAvailable();
    rootEl.hidden = false;
    this.#position(rootEl, hostEl, range);
  }

  #getMessageSelectionRange(): Range | null {
    const selection = this.#messagesEl.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!this.#isInsideMessage(range.startContainer) || !this.#isInsideMessage(range.endContainer)) {
      return null;
    }
    // Typeset formulas carry no text, so a selection of only formulas reads as empty.
    return selection.toString().trim() || rangeHasMath(range, this.#messagesEl) ? range : null;
  }

  #isInsideMessage(node: Node): boolean {
    const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
    const messageEl = el?.closest(MESSAGE_SELECTOR);
    return !!messageEl && this.#messagesEl.contains(messageEl);
  }

  #ensureActions(hostEl: HTMLElement, presentation: { actions?: QuoteActions }): QuoteActions {
    if (presentation.actions?.rootEl.parentElement === hostEl) return presentation.actions;
    presentation.actions?.rootEl.remove();
    const { label, onQuote, sideChat } = this.#options;
    const rootEl = hostEl.createDiv({ cls: 'claudian-message-quote-actions' });
    // Pressing a button must not move focus, which would clear the selection.
    rootEl.addEventListener('mousedown', event => event.preventDefault());

    const quoteIcon = this.#addButton(rootEl, label, onQuote).iconEl.createSvg('svg', {
      attr: { viewBox: '0 0 24 24', fill: 'currentColor' },
    });
    quoteIcon.createSvg('path', {
      attr: {
        d: 'M9 2 11 5C7 7 5.5 9.5 5.5 13H10.5V22H1V13C1 8.5 3.5 5 9 2Z'
          + 'M21 2 23 5C19 7 17.5 9.5 17.5 13H22.5V22H13V13C13 8.5 15.5 5 21 2Z',
      },
    });
    const { button, iconEl } = this.#addButton(rootEl, sideChat.label, sideChat.onAsk);
    setIcon(iconEl, 'message-square');
    return presentation.actions = { rootEl, sideChatButton: button };
  }

  #addButton(rootEl: HTMLElement, label: string, run: (text: string) => void): { button: HTMLButtonElement; iconEl: HTMLElement } {
    const button = rootEl.createEl('button', { cls: 'claudian-message-quote-btn', attr: { type: 'button' } });
    const iconEl = button.createSpan({ cls: 'claudian-message-quote-btn-icon', attr: { 'aria-hidden': 'true' } });
    button.createSpan({ cls: 'claudian-message-quote-btn-label', text: label });
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const text = this.#takeSelection();
      if (text) run(text);
    });
    return { button, iconEl };
  }

  #position(rootEl: HTMLElement, hostEl: HTMLElement, range: Range): void {
    const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
    const anchor = rects.at(-1);
    if (!anchor) return;
    const hostRect = hostEl.getBoundingClientRect();
    const width = rootEl.offsetWidth;
    const height = rootEl.offsetHeight;

    let top = anchor.bottom - hostRect.top + BUTTON_GAP_PX;
    if (top + height > hostRect.height - EDGE_PADDING_PX) {
      const first = rects[0];
      top = first.top - hostRect.top - height - BUTTON_GAP_PX;
    }
    const maxLeft = Math.max(EDGE_PADDING_PX, hostRect.width - width - EDGE_PADDING_PX);
    const left = Math.min(Math.max(anchor.right - hostRect.left - width / 2, EDGE_PADDING_PX), maxLeft);

    rootEl.style.setProperty('--claudian-quote-actions-top', `${Math.round(Math.max(top, EDGE_PADDING_PX))}px`);
    rootEl.style.setProperty('--claudian-quote-actions-left', `${Math.round(left)}px`);
  }

  /** Returns the selected message text, then clears the selection and hides the actions. */
  #takeSelection(): string {
    const selection = this.#messagesEl.ownerDocument.getSelection();
    // Revalidate after selection changes or re-renders; Selection preserves rendered line breaks.
    const text = this.#getMessageSelectionRange()
      ? getSelectionTextWithMath(selection, this.#messagesEl) ?? selection!.toString()
      : '';
    selection?.removeAllRanges();
    this.#hide();
    return text;
  }

  #hide(): void {
    if (this.#presentation?.actions) this.#presentation.actions.rootEl.hidden = true;
  }
}
