import { Menu, Notice, setIcon } from 'obsidian';

import type { ChatRewindMode } from '@/core/execution';
import type { ProviderCapabilities } from '@/core/providers/types';
import type { ChatMessage } from '@/core/types';
import { bindCopyFeedback } from '@/features/chat/rendering/markdown/CopyableCodeFence';
import { getResponseElementKind } from '@/features/chat/rendering/ResponseLayout';
import { formatConversationDirectoryTitle } from '@/features/chat/utils/conversationDirectoryTitle';
import { findRewindContext } from '@/features/chat/utils/rewind';
import { getLocale, t } from '@/i18n/i18n';

export interface MessageActionCallbacks {
  rewind?: (messageId: string, mode?: ChatRewindMode) => Promise<void>;
  fork?: (messageId: string) => Promise<void>;
  /** Shows or hides the conversation's directory beside a prompt's button; `takeFocus` for the keyboard. */
  toggleDirectory?: (button: HTMLElement, takeFocus: boolean) => void;
  branches?: {
    navigate(messageId: string, branchMessageId?: string): Promise<void>;
    isBusy(): boolean;
  };
}

function runAction(action: () => Promise<void>): void {
  void action().catch(() => {
    // UI actions already surface expected failures locally.
  });
}

/** Rounds to tenths before splitting so 119.96s reads "2m 0s", not "1m 60s". */
function formatTurnDuration(durationMs: number): string {
  const tenths = Math.round(durationMs / 100);
  const seconds = `${(tenths % 600) / 10}s`;
  return tenths < 600 ? seconds : `${Math.floor(tenths / 600)}m ${seconds}`;
}

/** Built once: creating a formatter per message dominates rendering a long transcript. */
let timestampFormats: { locale: string; label: Intl.DateTimeFormat; full: Intl.DateTimeFormat } | null = null;

/**
 * Owns each message's action toolbar: copy, rewind, fork and branch controls,
 * timestamps and the table-of-contents title, plus the live user messages whose
 * rewind and branch actions still await their saved identity.
 */
export class MessageActions {
  readonly #pendingLiveMessages = new Map<string, HTMLElement>();

  constructor(
    private readonly messagesEl: HTMLElement,
    private readonly getCapabilities: () => ProviderCapabilities,
    private readonly callbacks: MessageActionCallbacks,
    /** Whether prompts precede the first rendered one, so it is not the conversation's first. */
    private readonly hasEarlierMessages: () => boolean,
  ) {}

  /** Image-only prompts keep a bubble only when it can carry branch controls. */
  get branchesEnabled(): boolean {
    return !!this.callbacks.branches && !!this.getCapabilities().supportsConversationBranches;
  }

  /**
   * Adds a user prompt's toolbar. Live prompts wait for their saved identity
   * (see `refreshActionButtons`); replayed prompts get rewind immediately.
   */
  decorateUserMessage(
    msgEl: HTMLElement,
    msg: ChatMessage,
    text: string,
    replay?: { allMessages?: ChatMessage[]; index?: number },
  ): void {
    if (text) {
      this.#addUserCopyButton(msgEl, text);
      this.applyTocTitle(msgEl, text);
      // Only a prompt with a title is in the directory.
      this.#addDirectoryButton(msgEl);
    }
    if (!replay) {
      if (this.callbacks.rewind || this.callbacks.fork || this.callbacks.branches) {
        this.#pendingLiveMessages.set(msg.id, msgEl);
      }
      this.#addBranchButtons(msgEl, msg, true);
    } else {
      this.#addBranchButtons(msgEl, msg);
      const { allMessages, index } = replay;
      if (msg.userMessageId && this.callbacks.rewind && allMessages && index !== undefined
        && findRewindContext(allMessages, index).hasResponse) {
        this.#addRewindButton(msgEl, msg.id);
      }
    }
    this.appendTimestamp(msgEl, msg.timestamp);
  }

  /**
   * The response toolbar copies and forks from the final answer, leaving per-block
   * copy inside history. A response without an answer (interrupted) offers neither.
   */
  decorateResponse(
    msgEl: HTMLElement,
    contentEl: HTMLElement,
    msg: ChatMessage,
    answer: string | null,
  ): void {
    const toolbar = this.#getOrCreateToolbar(msgEl);
    toolbar.empty();
    for (const child of Array.from(contentEl.children)) {
      if (getResponseElementKind(child as HTMLElement) === 'text') {
        child.querySelector('.claudian-text-copy-btn')?.remove();
      }
    }
    if (answer?.trim()) this.addTextCopyButton(toolbar, answer);
    if (answer !== null && this.callbacks.fork && msg.assistantMessageId) {
      this.#addForkButton(msgEl, msg.id);
    }
    const stats = msg.turnStats;
    if (msg.role === 'assistant' && !msg.isInterrupt && stats && this.getCapabilities().supportsResponseThroughput) {
      const rate = (stats.outputTokens / (stats.durationMs / 1000)).toFixed(1);
      const details = [t('chat.subagentUI.tokens', { value: stats.outputTokens.toLocaleString(getLocale()) }), formatTurnDuration(stats.durationMs)];
      if (stats.reasoningTokens !== undefined) {
        details.push(t('chat.throughput.reasoning', { count: stats.reasoningTokens.toLocaleString(getLocale()) }));
      }
      if (stats.firstOutputMs !== undefined) {
        details.push(t('chat.throughput.firstOutput', { time: formatTurnDuration(stats.firstOutputMs) }));
      }
      // Obsidian renders aria-label as its tooltip; a title would duplicate it.
      toolbar.createSpan({
        cls: 'claudian-response-throughput', text: `${rate} tok/s`,
        attr: { 'aria-label': details.join(' · ') },
      });
    }
    this.appendTimestamp(msgEl, msg.role === 'user' ? msg.timestamp : msg.completedAt);
  }

  appendTimestamp(msgEl: HTMLElement, timestampMs: number | undefined): void {
    if (timestampMs === undefined) return;
    const toolbar = this.#getOrCreateToolbar(msgEl);
    const timestampEl = toolbar.createDiv({ cls: 'claudian-message-timestamp' });
    const timestamp = new Date(timestampMs);
    const locale = getLocale();
    if (!timestampFormats || timestampFormats.locale !== locale) timestampFormats = {
      locale,
      label: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
      // `toLocaleString`'s default fields, spelled out for a reusable formatter.
      full: new Intl.DateTimeFormat(locale, {
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
      }),
    };
    timestampEl.setText(timestampFormats.label.format(timestamp));
    timestampEl.setAttribute('aria-label', timestampFormats.full.format(timestamp));
  }

  applyTocTitle(msgEl: HTMLElement, text: string): void {
    const tocTitle = formatConversationDirectoryTitle(text);
    if (tocTitle) {
      msgEl.setAttribute('data-toc-title', tocTitle);
    } else {
      msgEl.removeAttribute('data-toc-title');
    }
  }

  /** Adds a copy button that copies `markdown` and briefly shows "Copied!". */
  addTextCopyButton(textEl: HTMLElement, markdown: string): void {
    const copyBtn = textEl.createEl('button', {
      cls: 'claudian-text-copy-btn',
      attr: {
        'aria-label': t('chat.copyMessage'),
        type: 'button',
      },
    });
    setIcon(copyBtn, 'copy');
    this.#bindCopy(copyBtn, markdown);
  }

  /** Adds rewind once a live prompt's response makes it eligible. */
  refreshActionButtons(msg: ChatMessage, allMessages?: ChatMessage[], index?: number): void {
    this.refreshBranchButtons([msg]);
    if (!msg.userMessageId || !allMessages || index === undefined
      || !findRewindContext(allMessages, index).hasResponse) return;
    const msgEl = this.#pendingLiveMessages.get(msg.id);
    if (!msgEl) return;
    if (this.callbacks.rewind && !msgEl.querySelector('.claudian-message-rewind-btn')) {
      this.#addRewindButton(msgEl, msg.id);
    }
    this.#pendingLiveMessages.delete(msg.id);
  }

  refreshBranchButtons(messages: readonly ChatMessage[]): void {
    if (!this.branchesEnabled) return;
    const elements = new Map(Array.from(this.messagesEl.querySelectorAll<HTMLElement>('[data-message-id]'))
      .map(element => [element.dataset.messageId, element]));
    for (const message of messages) {
      const element = this.#pendingLiveMessages.get(message.id) ?? elements.get(message.id);
      if (element) this.#addBranchButtons(element, message, this.#pendingLiveMessages.has(message.id));
    }
    this.refreshBranchButtonState();
  }

  refreshBranchButtonState(): void {
    this.messagesEl.querySelectorAll<HTMLButtonElement>('[data-branch-action]').forEach(button => {
      this.#updateBranchButtonState(button);
    });
  }

  /** Drops a removed message's pending live actions. */
  forget(messageId: string): void {
    this.#pendingLiveMessages.delete(messageId);
  }

  clear(): void {
    this.#pendingLiveMessages.clear();
  }

  #bindCopy(copyBtn: HTMLElement, text: string): void {
    copyBtn.addEventListener('click', event => event.stopPropagation());
    bindCopyFeedback(
      copyBtn,
      () => text,
      () => {
        copyBtn.empty();
        copyBtn.setText(t('chat.codeBlock.copied'));
        copyBtn.setAttribute('aria-label', t('chat.codeBlock.copied'));
        copyBtn.classList.add('copied');
      },
      () => {
        copyBtn.empty();
        setIcon(copyBtn, 'copy');
        copyBtn.setAttribute('aria-label', t('chat.copyMessage'));
        copyBtn.classList.remove('copied');
      },
    );
  }

  #updateBranchButtonState(button: HTMLButtonElement): void {
    const busy = !!this.callbacks.branches?.isBusy();
    const unavailable = button.dataset.branchUnavailable === 'true';
    button.disabled = busy || unavailable;
    // Obsidian uses aria-label for its tooltip; title would add a second one.
    button.setAttribute('aria-description', busy ? t('chat.branching.busy')
      : unavailable ? button.dataset.branchUnavailableReason ?? '' : '');
  }

  #addBranchButtons(element: HTMLElement, message: ChatMessage, pendingNativeIdentity = false): void {
    const branchActions = this.callbacks.branches;
    if (!branchActions || !this.getCapabilities().supportsConversationBranches
      || message.role !== 'user' || (!message.treeBranches && !pendingNativeIdentity)) return;
    const active = element.ownerDocument.activeElement as HTMLElement | null;
    const focusedAction = active && element.contains(active) ? active.dataset.branchAction : undefined;
    element.querySelectorAll('[data-branch-action], .claudian-branch-position, .claudian-branch-marker').forEach(child => child.remove());
    element.classList.remove('claudian-message-branched');
    const toolbar = this.#getOrCreateToolbar(element);
    if (element === this.messagesEl.querySelector('[data-role="user"]') && !this.hasEarlierMessages()) return;
    const anchor = toolbar.querySelector('.claudian-user-msg-copy-btn, .claudian-message-timestamp');
    const addButton = (label: string, icon: string, target?: string, unavailable = false, reason = '') => {
      const button = toolbar.createEl('button', {
        attr: { type: 'button', 'aria-label': label, 'data-branch-action': label, 'data-branch-unavailable': String(unavailable), 'data-branch-unavailable-reason': reason },
      });
      toolbar.insertBefore(button, anchor);
      setIcon(button, icon);
      this.#updateBranchButtonState(button);
      button.addEventListener('click', event => {
        event.stopPropagation();
        if (branchActions.isBusy() || unavailable) return;
        runAction(() => branchActions.navigate(message.id, target));
      });
    };
    const branches = message.treeBranches ?? [];
    const index = message.userMessageId ? branches.indexOf(message.userMessageId) : -1;
    if (branches.length > 1 && index >= 0) {
      element.classList.add('claudian-message-branched');
      const marker = element.querySelector('.claudian-message-content')?.createSpan({
        cls: 'claudian-branch-marker', attr: { 'aria-hidden': 'true' },
      });
      if (marker) setIcon(marker, 'git-branch');
      addButton(t('chat.branching.previous'), 'chevron-left', branches[index - 1], index === 0, t('chat.branching.noPrevious'));
      const position = toolbar.createSpan({ cls: 'claudian-branch-position', text: `${index + 1}/${branches.length}`,
        attr: { 'aria-label': t('chat.branching.position', { index: index + 1, count: branches.length }) } });
      toolbar.insertBefore(position, anchor);
      addButton(t('chat.branching.next'), 'chevron-right', branches[index + 1], index === branches.length - 1, t('chat.branching.noNext'));
    }
    addButton(t('chat.branching.fromPrompt'), 'git-branch', undefined, !message.userMessageId,
      t('chat.branching.savedRequired'));
    if (focusedAction) {
      Array.from(toolbar.querySelectorAll<HTMLButtonElement>('[data-branch-action]'))
        .find(button => button.dataset.branchAction === focusedAction && !button.disabled)
        ?.focus({ preventScroll: true });
    }
  }

  #getOrCreateToolbar(msgEl: HTMLElement): HTMLElement {
    const existing = Array.from(msgEl.children).find(child => child.classList.contains('claudian-user-msg-actions')) as HTMLElement | undefined;
    if (existing) return existing;
    return msgEl.createDiv({ cls: 'claudian-user-msg-actions claudian-message-actions' });
  }

  #addUserCopyButton(msgEl: HTMLElement, content: string): void {
    const toolbar = this.#getOrCreateToolbar(msgEl);
    const copyBtn = toolbar.createEl('button', {
      cls: 'claudian-user-msg-copy-btn',
      attr: { type: 'button' },
    });
    setIcon(copyBtn, 'copy');
    copyBtn.setAttribute('aria-label', t('chat.copyMessage'));
    this.#bindCopy(copyBtn, content);
  }

  #addDirectoryButton(msgEl: HTMLElement): void {
    const { toggleDirectory } = this.callbacks;
    if (!toggleDirectory) return;
    const button = this.#getOrCreateToolbar(msgEl).createEl('button', {
      cls: 'claudian-message-directory-btn',
      attr: { type: 'button', 'aria-label': t('chat.navigation.directory'), 'aria-expanded': 'false' },
    });
    setIcon(button, 'list');
    button.addEventListener('click', event => {
      event.stopPropagation();
      toggleDirectory(button, event.detail === 0);
    });
  }

  #addRewindButton(msgEl: HTMLElement, messageId: string): void {
    if (!this.getCapabilities().rewindModes?.length) return;
    const toolbar = this.#getOrCreateToolbar(msgEl);
    const btn = toolbar.createEl('button', {
      cls: 'claudian-message-rewind-btn',
      attr: { type: 'button' },
    });
    if (toolbar.firstChild !== btn) toolbar.insertBefore(btn, toolbar.firstChild);
    setIcon(btn, 'rotate-ccw');
    btn.setAttribute('aria-label', t('chat.rewind.ariaLabel'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.#showRewindMenu(e, messageId, btn);
    });
  }

  #showRewindMenu(
    event: MouseEvent,
    messageId: string,
    anchor: HTMLButtonElement,
  ): void {
    const menu = new Menu().setUseNativeMenu(false);
    for (const mode of this.getCapabilities().rewindModes ?? []) this.#addRewindMenuItem(menu, messageId, mode);
    if (event.detail > 0) {
      menu.showAtMouseEvent(event);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchor.ownerDocument);
  }

  #addRewindMenuItem(menu: Menu, messageId: string, mode: ChatRewindMode): void {
    menu.addItem((item) => {
      item
        .setTitle(
          mode === 'conversation'
            ? t('chat.rewind.menuConversationOnly')
            : t('chat.rewind.menuCodeAndConversation')
        )
        .setIcon(mode === 'conversation' ? 'message-square' : 'rotate-ccw')
        .onClick(() => {
          runAction(async () => {
            try {
              await this.callbacks.rewind?.(messageId, mode);
            } catch (err) {
              new Notice(t('chat.rewind.failed', { error: err instanceof Error ? err.message : 'Unknown error' }));
            }
          });
        });
    });
  }

  #addForkButton(msgEl: HTMLElement, messageId: string): void {
    if (!this.getCapabilities().supportsFork) return;
    const toolbar = this.#getOrCreateToolbar(msgEl);
    const btn = toolbar.createEl('button', {
      cls: 'claudian-message-fork-btn',
      attr: { type: 'button' },
    });
    setIcon(btn, 'git-fork');
    btn.setAttribute('aria-label', t('chat.fork.ariaLabel'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      runAction(async () => {
        try {
          await this.callbacks.fork?.(messageId);
        } catch (err) {
          new Notice(t('chat.fork.failed', { error: err instanceof Error ? err.message : 'Unknown error' }));
        }
      });
    });
  }
}
