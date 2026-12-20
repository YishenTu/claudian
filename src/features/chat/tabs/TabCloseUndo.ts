import { Notice, setIcon } from 'obsidian';

import type { TabGroup } from '@/core/bootstrap/tabManagerState';
import type { ChatFeatureHost, TabId } from '@/features/chat/ChatFeatureHost';
import { getTabTitle } from '@/features/chat/tabs/TabLifecycle';
import type { TabManager } from '@/features/chat/tabs/TabManager';
import { t } from '@/i18n/i18n';
import { SerialQueue } from '@/utils/SerialQueue';

/** What reopening a user-closed tab needs: its saved conversation, where it sat, and its name. */
interface ClosedTab {
  readonly conversationId: string;
  readonly index: number;
  readonly label: string | null;
  /** Recreated on reopen when the close removed its last tab. */
  readonly group: TabGroup | null;
  /** Closing the only tab installs a blank replacement, which reopening then reuses. */
  readonly wasOnlyTab: boolean;
  /** The name its badge showed: the label when set, else the conversation title. */
  readonly displayName: string;
}

const UNDO_VISIBLE_MS = 8_000;
const HISTORY_LIMIT = 10;

type Countdown =
  | { readonly phase: 'running'; readonly deadline: number; readonly timer: number }
  | { readonly phase: 'paused'; readonly remainingMs: number };

interface PendingUndo {
  readonly closed: ClosedTab;
  readonly buttonEl: HTMLButtonElement;
  countdown: Countdown;
  // Pointer and focus pause independently; the countdown resumes when neither holds it.
  hovered: boolean;
  focused: boolean;
}

type ClosableTabs = Pick<
  TabManager,
  'closeTab' | 'getTabIdentities' | 'getActiveTab' | 'openConversation' | 'setTabLabel' | 'moveTab' | 'getTabGroup'
>;

export interface TabCloseUndoHost {
  readonly plugin: ChatFeatureHost;
  /** The compact tabs; null while the wide layout owns navigation. */
  getTabs(): ClosableTabs | null;
}

/**
 * User-initiated tab closes and their reopening. Remembers recently closed saved tabs, newest
 * first and in memory only; the newest close also gets a transient Undo control, which a newer
 * close replaces and which disappears after a pausable timeout. The control and the reopen
 * command draw from the same history, so each close reopens once.
 */
export class TabCloseUndo {
  #history: ClosedTab[] = [];
  #pending: PendingUndo | null = null;
  // Each reopen restores its tab's place from the order it sees, and a newer navigation would
  // supersede one still loading, so reopens run one at a time.
  readonly #reopens = new SerialQueue();

  constructor(
    private readonly containerEl: HTMLElement,
    private readonly host: TabCloseUndoHost,
  ) {}

  /**
   * Closes a tab for the user, remembering it when it held a saved conversation. Programmatic
   * closes (archive, previews) call the manager directly and are never remembered.
   */
  async close(tabId: TabId): Promise<void> {
    const tabs = this.host.getTabs();
    if (!tabs) return;
    const closed = this.#describe(tabs, tabId);
    if (await tabs.closeTab(tabId) && closed && this.host.getTabs() === tabs) this.#offer(closed);
  }

  /** Whether a remembered close can still be reopened. */
  canReopen(): boolean {
    return !!this.host.getTabs() && this.#history.some(closed => this.#isReopenable(closed));
  }

  /** Reopens the newest reopenable close, discarding newer ones whose conversation was deleted or archived. */
  reopenLatest(): void {
    if (!this.host.getTabs()) return;
    const index = this.#history.findIndex(closed => this.#isReopenable(closed));
    const removed = index < 0 ? this.#history : this.#history.slice(0, index + 1);
    this.#history = index < 0 ? [] : this.#history.slice(index + 1);
    if (this.#pending && removed.includes(this.#pending.closed)) this.hide();
    if (index < 0) return;
    const closed = removed[index];
    void this.#reopens.run(() => this.#reopen(closed));
  }

  /** Hides the Undo control; the close stays in the history. */
  hide(): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    if (pending.countdown.phase === 'running') this.#window().clearTimeout(pending.countdown.timer);
    pending.buttonEl.remove();
  }

  /** A retained tab with a saved conversation can be reopened; blank drafts and previews cannot. */
  #describe(tabs: ClosableTabs, tabId: TabId): ClosedTab | null {
    const identities = tabs.getTabIdentities();
    const index = identities.findIndex(identity => identity.id === tabId);
    const identity = identities[index];
    if (!identity?.conversationId || identity.lifecycleState !== 'open') return null;
    return {
      conversationId: identity.conversationId,
      index,
      label: identity.label ?? null,
      group: tabs.getTabGroup(tabId),
      wasOnlyTab: identities.length === 1,
      displayName: identity.label ?? getTabTitle(identity, this.host.plugin),
    };
  }

  /** Deleted conversations are gone and archived ones must be restored from History first. */
  #isReopenable(closed: ClosedTab): boolean {
    const summary = this.host.plugin.getConversationSummary(closed.conversationId);
    return !!summary && !summary.isArchived;
  }

  /**
   * Reopens a closed tab's conversation: revealed where it is already open, else in the blank
   * replacement that closing the only tab installed, else in a new tab at its old position.
   */
  async #reopen(closed: ClosedTab): Promise<void> {
    const tabs = this.host.getTabs();
    if (!tabs || !this.#isReopenable(closed)) return;
    const idsBefore = tabs.getTabIdentities().map(identity => identity.id);
    const active = tabs.getActiveTab();
    // Reuse only the untouched replacement; a draft the user typed in stays in its own tab.
    const reusesBlank = closed.wasOnlyTab && idsBefore.length === 1 && !!active && !active.conversationId
      && active.state.messages.length === 0 && !active.session.isUserClaimed;
    try {
      await tabs.openConversation(closed.conversationId, {
        preferNewTab: !reusesBlank,
        placement: { index: closed.index, group: closed.group },
      });
    } catch {
      new Notice(t('chat.tabNavigation.createTabFailed'));
      return;
    }
    // Identify the tab this reopen filled or created, not whichever tab the user has since selected;
    // a conversation revealed where it was already open keeps its own label and place.
    const reopened = tabs.getTabIdentities().find(identity => (
      identity.conversationId === closed.conversationId
      && (reusesBlank ? identity.id === idsBefore[0] : !idsBefore.includes(identity.id))
    ));
    if (!reopened) return;
    if (closed.label !== null && !reopened.label) tabs.setTabLabel(reopened.id, closed.label);
    // A new tab opened in its old place; the reused blank is the only tab, so it can only regain its group.
    if (reusesBlank && closed.group && !tabs.getTabGroup(reopened.id)) {
      tabs.moveTab(reopened.id, null, { ...closed.group, collapsed: false });
    }
  }

  #offer(closed: ClosedTab): void {
    this.hide();
    this.#history = [closed, ...this.#history].slice(0, HISTORY_LIMIT);
    const buttonEl = createEl('button', {
      cls: 'claudian-tab-undo-close',
      attr: {
        type: 'button',
        'aria-label': t('chat.tabNavigation.undoCloseName', { title: closed.displayName }),
      },
    });
    buttonEl.style.setProperty('--claudian-tab-undo-duration', `${UNDO_VISIBLE_MS}ms`);
    setIcon(buttonEl.createSpan({ cls: 'claudian-tab-undo-close-icon' }), 'undo-2');
    buttonEl.createSpan({ text: t('chat.tabNavigation.undoClose') });
    this.containerEl.prepend(buttonEl);

    const pending: PendingUndo = {
      closed,
      buttonEl,
      countdown: { phase: 'paused', remainingMs: UNDO_VISIBLE_MS },
      hovered: false,
      focused: false,
    };
    this.#pending = pending;
    const hold = (key: 'hovered' | 'focused', value: boolean) => () => {
      if (this.#pending !== pending) return;
      pending[key] = value;
      if (pending.hovered || pending.focused) this.#pause(pending);
      else this.#resume(pending);
    };
    buttonEl.addEventListener('pointerenter', hold('hovered', true));
    buttonEl.addEventListener('pointerleave', hold('hovered', false));
    buttonEl.addEventListener('focusin', hold('focused', true));
    buttonEl.addEventListener('focusout', hold('focused', false));
    // The control always shows the newest close, so it reopens what the command would next;
    // a deleted conversation must not fall through to an older close.
    buttonEl.addEventListener('click', () => {
      if (this.#pending !== pending) return;
      if (this.#isReopenable(closed)) this.reopenLatest();
      else this.hide();
    });
    this.#resume(pending);
  }

  #resume(pending: PendingUndo): void {
    const { countdown } = pending;
    if (countdown.phase === 'running') return;
    pending.buttonEl.removeClass('is-paused');
    const timer = this.#window().setTimeout(() => {
      if (this.#pending === pending) this.hide();
    }, countdown.remainingMs);
    pending.countdown = { phase: 'running', deadline: Date.now() + countdown.remainingMs, timer };
  }

  #pause(pending: PendingUndo): void {
    const { countdown } = pending;
    if (countdown.phase === 'paused') return;
    this.#window().clearTimeout(countdown.timer);
    pending.countdown = { phase: 'paused', remainingMs: Math.max(0, countdown.deadline - Date.now()) };
    pending.buttonEl.addClass('is-paused');
  }

  #window(): Window {
    return this.containerEl.ownerDocument.defaultView ?? window;
  }
}
