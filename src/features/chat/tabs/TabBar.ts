import { Menu } from 'obsidian';

import { normalizeTabLabel, type TabGroup } from '@/core/bootstrap/tabManagerState';
import { PROJECT_COLORS, type ProjectColor } from '@/core/types';
import type { TabId } from '@/features/chat/ChatFeatureHost';
import { applyProjectColor, projectColorClass } from '@/features/chat/projects/projectColor';
import { mostUrgentStatus, SESSION_STATUS_LABELS, type SessionStatusKind, sessionStatusKind } from '@/features/chat/state/sessionStatus';
import type { TabBarItem } from '@/features/chat/tabs/ChatTab';
import { scheduleAnimationFrame } from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';
import { LiveListSorter, type SortPlacement } from '@/shared/components/LiveListSorter';
import { createSubmenu } from '@/utils/obsidianCompat';

const EXPANDED_TITLE_MAX_LENGTH = 32;
const TRUNCATED_TITLE_SUFFIX = '...';
const MIDDLE_MOUSE_BUTTON = 1;
/** How long a click on a group's name waits for a second one, which renames instead of folding. */
const GROUP_DOUBLE_CLICK_MS = 200;
/** How long a held rename editor waits for the click after a pointer release before yielding. */
const HELD_EDITOR_CLICK_GRACE_MS = 100;

/** Callbacks for TabBar interactions. */
export interface TabBarCallbacks {
  /** Called when a tab badge is clicked. */
  onTabClick: (tabId: TabId) => void;

  /** Called when a tab is closed from its menu or by middle click. */
  onTabClose: (tabId: TabId) => void;

  /** Called when the user renames a tab (a normalized label) or resets its name (null). */
  onTabLabelChange: (tabId: TabId, label: string | null) => void;

  /** Called when the user moves a tab before another tab, or to the end (null), into `group` or out of any (null). */
  onTabMove: (tabId: TabId, beforeTabId: TabId | null, group: TabGroup | null) => void;

  /** Called when the user starts a group around a tab. */
  onTabGroupCreate: (tabId: TabId) => void;

  /** Called when the user renames, recolors, folds or unfolds a group. */
  onTabGroupChange: (groupId: string, patch: Partial<Omit<TabGroup, 'id'>>) => void;

  /** Called when the user moves a whole group before a tab, or to the end (null). */
  onTabGroupMove: (groupId: string, beforeTabId: TabId | null) => void;

  /** Called when the user dissolves a group, keeping its tabs open. */
  onTabGroupRemove: (groupId: string) => void;

  /** Called when the user closes every tab of a group. */
  onTabGroupClose: (groupId: string) => void;

  /** Called when persisted badge display state (title expansion) changes. */
  onDisplayStateChanged?: () => void;
}

/** One control in the bar, keyed by tab or group ID: a tab, or a group's name ahead of its tabs. */
type TabBarSlot =
  | { readonly kind: 'tab'; readonly key: TabId; readonly item: TabBarItem }
  | { readonly kind: 'group'; readonly key: string; readonly group: TabGroup; readonly items: readonly TabBarItem[] };

/** Lays out the bar; a folded group stands in for its tabs. */
function layOutSlots(items: readonly TabBarItem[]): TabBarSlot[] {
  const slots: TabBarSlot[] = [];
  let groupId: string | undefined;
  for (const item of items) {
    const { group } = item;
    if (group && group.id !== groupId) {
      const members = items.filter(candidate => candidate.group?.id === group.id);
      slots.push({ kind: 'group', key: group.id, group, items: members });
    }
    groupId = group?.id;
    if (!group?.collapsed) slots.push({ kind: 'tab', key: item.id, item });
  }
  return slots;
}

/** The unfolded group whose tray a slot sits in. */
function trayGroup(slot: TabBarSlot | undefined): TabGroup | null {
  const group = slot?.kind === 'group' ? slot.group : slot?.item.group;
  return group && !group.collapsed ? group : null;
}

type TabState = SessionStatusKind | 'idle';

const TAB_STATES: Readonly<Record<TabState, { className: string; label: TranslationKey }>> = {
  'action-required': { className: 'claudian-tab-badge-action-required', label: SESSION_STATUS_LABELS['action-required'] },
  running: { className: 'claudian-tab-badge-streaming', label: SESSION_STATUS_LABELS.running },
  error: { className: 'claudian-tab-badge-review-error', label: SESSION_STATUS_LABELS.error },
  unread: { className: 'claudian-tab-badge-review', label: SESSION_STATUS_LABELS.unread },
  idle: { className: 'claudian-tab-badge-idle', label: 'chat.tabNavigation.idle' },
};

/** The most urgent state among tabs, ranked as the session list ranks its rows. */
function tabState(items: readonly TabBarItem[]): TabState {
  return mostUrgentStatus(items.map(item => sessionStatusKind(item.isWorking, item.attention))) ?? 'idle';
}

/** A menu title with a color's dot before it. */
function colorTitle(color: ProjectColor, text: string): DocumentFragment {
  return createFragment((title) => {
    title.append(createSpan({ cls: ['claudian-tab-group-color', projectColorClass(color)] }), text);
  });
}

interface TabLabelEditor {
  /** The tab or group being renamed. */
  key: string;
  editorEl: HTMLElement;
  inputEl: HTMLInputElement;
  /** Ends the editor's document listeners and pending timer. */
  listeners: AbortController;
  /** A press outside blurs and commits the input. Hold its width until the click lands. */
  state: { phase: 'editing' | 'pressed' } | { phase: 'held'; graceTimer?: number };
}

/**
 * TabBar renders minimal numbered badge navigation with foldable groups, and edits tab labels and
 * group names, which the tab manager owns. It owns one piece of per-tab display state: whether a badge shows its title.
 */
export class TabBar {
  private containerEl: HTMLElement;
  private callbacks: TabBarCallbacks;
  private expandedTitleTabIds = new Set<TabId>();
  private items: TabBarItem[] = [];
  private slots: TabBarSlot[] = [];
  /** Tab badges and group chips by slot key. */
  private badgeEls = new Map<string, HTMLElement>();
  private labelEditor: TabLabelEditor | null = null;
  /** Drags a badge along the bar while the others slide aside; idle while a rename editor is open. */
  readonly #sorter = new LiveListSorter({
    axis: 'x',
    canStart: () => !this.labelEditor,
    // A tab moves among every slot; a group moves as one block among whole groups and ungrouped tabs.
    peerExtent: (dragged, peer) => {
      if (this.#findSlot(dragged.id)?.kind === 'tab') return 'row';
      const slot = this.#findSlot(peer.id);
      return slot?.kind === 'tab' && slot.item.group ? null : 'block';
    },
    onDrop: (key, targetKey, placement) => {
      this.#moveNextTo(key, targetKey, placement);
      return Promise.resolve();
    },
  });
  private lastKnownScrollLeft = 0;
  /** The current tab and shown title that were last scrolled into view. */
  private revealed = '';
  private resizeObserver: ResizeObserver | null = null;
  private readonly handleScroll = (): void => {
    this.captureScrollPosition();
  };

  constructor(containerEl: HTMLElement, callbacks: TabBarCallbacks) {
    this.containerEl = containerEl;
    this.callbacks = callbacks;
    this.build();
  }

  /** Builds the tab bar UI. */
  private build(): void {
    this.containerEl.addClass('claudian-tab-badges');
    this.containerEl.addEventListener('scroll', this.handleScroll);
    // A narrower pane can push the current tab out of view, and a hidden bar has nowhere to scroll until it shows.
    const Observer = this.containerEl.ownerDocument.defaultView?.ResizeObserver;
    this.resizeObserver = Observer ? new Observer(() => this.#revealCurrent(true)) : null;
    this.resizeObserver?.observe(this.containerEl);
  }

  /**
   * Updates the tab bar with new tab data.
   * @param items Tab items to render.
   */
  update(items: TabBarItem[]): void {
    // A lifted badge and the badges sliding beside it stay put until the drop settles.
    if (this.#sorter.deferRender(() => this.update(items))) return;
    this.#captureStableScrollPosition();
    const activeElement = this.containerEl.ownerDocument.activeElement;
    const focusedSlot = this.slots.find(slot => this.badgeEls.get(slot.key) === activeElement);
    this.#pruneDisplayState(items);
    this.#setItems(items);

    // An in-progress rename keeps its input node so focus and the typed draft survive refreshes.
    const editor = this.labelEditor;
    if (editor && !this.#findSlot(editor.key)) {
      this.#closeEditor(editor, false);
    }
    const editorEl = this.labelEditor?.editorEl ?? null;

    // Badges are reconciled by slot key so a node under the pointer survives a refresh; a click
    // whose mousedown triggered the refresh (by committing a rename) still lands on it.
    const previousBadgeEls = this.badgeEls;
    this.badgeEls = new Map();
    const orderedEls: HTMLElement[] = [];
    for (const slot of this.slots) {
      if (editorEl && slot.key === this.labelEditor?.key) {
        this.#applyTray(editorEl, slot);
        orderedEls.push(editorEl);
        continue;
      }
      const badgeEl = previousBadgeEls.get(slot.key) ?? this.#createSlotEl(slot);
      previousBadgeEls.delete(slot.key);
      this.#applySlot(badgeEl, slot);
      this.badgeEls.set(slot.key, badgeEl);
      orderedEls.push(badgeEl);
    }
    this.#attachSorter();
    for (const staleEl of previousBadgeEls.values()) this.#removeBadge(staleEl);

    // Only out-of-place nodes move, so stable badges and the rename input stay attached.
    let nextEl = this.containerEl.firstElementChild;
    for (const el of orderedEls) {
      if (el === nextEl) {
        nextEl = nextEl.nextElementSibling;
      } else {
        this.containerEl.insertBefore(el, nextEl);
      }
    }
    while (nextEl) {
      const staleEl = nextEl;
      nextEl = nextEl.nextElementSibling;
      staleEl.remove();
    }

    // Re-rendering keeps keyboard focus on the control that held it, even if it moved.
    const focusedBadgeEl = focusedSlot && this.#controlOf(focusedSlot);
    if (focusedBadgeEl && focusedBadgeEl !== this.containerEl.ownerDocument.activeElement) {
      focusedBadgeEl.focus();
      // A control taking over the focus may have been out of view; keep the scroll that reveals it.
      if (!this.badgeEls.has(focusedSlot.key)) this.captureScrollPosition();
    }
    this.restoreScrollPosition();
    this.#revealCurrent();
  }

  /** Scrolls to the current tab once it, its shown title or the bar's width changes; the user's own scrolling then stands. */
  #revealCurrent(resized = false): void {
    const current = Array.from(this.badgeEls).find(([, el]) => el.hasAttribute('aria-current'));
    if (!current) return;
    const [key, el] = current;
    const shown = `${key} ${el.textContent}`;
    if (shown === this.revealed && !resized) return;
    this.revealed = shown;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.captureScrollPosition();
  }

  getExpandedTitleTabIds(): TabId[] {
    return Array.from(this.expandedTitleTabIds);
  }

  /** Shows these tabs' titles; additive, so tabs created while a workspace restores keep theirs. */
  expandTitles(tabIds: readonly TabId[]): void {
    for (const tabId of tabIds) this.expandedTitleTabIds.add(tabId);
  }

  /** Replaces a tab's badge or a group's name with an inline name input. Returns false when it is not in the bar. */
  beginRename(key: string): boolean {
    const slot = this.#findSlot(key);
    if (!slot) return false;
    if (this.labelEditor?.key === key && this.labelEditor.state.phase !== 'held') {
      this.labelEditor.inputEl.focus();
      return true;
    }
    this.#finishRename(true, false);

    const badgeEl = this.badgeEls.get(key);
    if (!badgeEl) return false;

    const editorEl = this.containerEl.createDiv({ cls: 'claudian-tab-label-editor' });
    editorEl.toggleClass('claudian-tab-label-editor--group', slot.kind === 'group');
    const inputEl = editorEl.createEl('input', {
      cls: 'claudian-tab-label-input',
      attr: {
        type: 'text',
        'aria-label': t(slot.kind === 'group' ? 'chat.tabNavigation.groupName' : 'chat.tabNavigation.tabName'),
        placeholder: slot.kind === 'group' ? slot.group.name : slot.item.title,
        spellcheck: 'false',
      },
    });
    inputEl.value = slot.kind === 'group' ? slot.group.name : slot.item.label ?? '';
    this.#applyTray(editorEl, slot);
    badgeEl.replaceWith(editorEl);
    this.#sorter.detach(badgeEl);
    this.badgeEls.delete(key);
    const editor: TabLabelEditor = {
      key, editorEl, inputEl, listeners: new AbortController(),
      state: { phase: 'editing' },
    };
    this.labelEditor = editor;
    this.#trackPointer(editor);

    inputEl.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        this.#finishRename(true, true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.#finishRename(false, true);
      }
    });
    inputEl.addEventListener('blur', () => this.#finishRename(true, false, editor.state.phase === 'pressed'));

    inputEl.focus();
    inputEl.select();
    return true;
  }

  /**
   * Cancels a tab drag or an open rename, for the view's Escape chain; returns whether Escape was consumed. The
   * view's keymap can see Escape before the drag does, so the drag is cancelled here rather than the active turn.
   */
  handleEscape(): boolean {
    if (this.#sorter.cancelDrag()) return true;
    if (!this.labelEditor || this.labelEditor.state.phase === 'held') return false;
    this.#finishRename(false, true);
    return true;
  }

  #setItems(items: TabBarItem[]): void {
    this.items = items;
    this.slots = layOutSlots(items);
  }

  #findSlot(key: string): TabBarSlot | undefined {
    return this.slots.find(slot => slot.key === key);
  }

  /** A slot's control, else what now stands in for it: a dissolved group's first tab, or a folded tab's group. */
  #controlOf(slot: TabBarSlot): HTMLElement | undefined {
    const tabId = slot.kind === 'group' ? slot.items[0].id : slot.key;
    return this.badgeEls.get(slot.key)
      ?? this.badgeEls.get(tabId)
      ?? this.badgeEls.get(this.#findItem(tabId)?.group?.id ?? '');
  }

  #createSlotEl(slot: TabBarSlot): HTMLElement {
    return slot.kind === 'group' ? this.#createGroupChip(slot.key) : this.#createBadge(slot.key);
  }

  #applySlot(el: HTMLElement, slot: TabBarSlot): void {
    if (slot.kind === 'group') this.#applyGroupState(el, slot.group, slot.items);
    else this.#applyBadgeState(el, slot.item);
    this.#applyTray(el, slot);
  }

  /** Tints the slots of an unfolded group as one continuous tray. */
  #applyTray(el: HTMLElement, slot: TabBarSlot): void {
    const group = trayGroup(slot);
    const next = trayGroup(this.slots[this.slots.indexOf(slot) + 1]);
    el.toggleClass('claudian-tab-tray', !!group);
    el.toggleClass('claudian-tab-tray--continues', !!group && next?.id === group.id);
    applyProjectColor(el, (slot.kind === 'group' ? slot.group : group)?.color);
  }

  /** Registers every control for dragging; a group's name carries its visible tabs. */
  #attachSorter(): void {
    for (const slot of this.slots) {
      const el = this.badgeEls.get(slot.key);
      if (!el) continue;
      const memberEls = slot.kind === 'group'
        ? slot.items.flatMap(item => this.badgeEls.get(item.id) ?? [])
        : [];
      this.#sorter.attach([el, ...memberEls], { id: slot.key });
    }
  }

  /** Creates a group's name control; listeners read the group's current slot, so updates reuse it. */
  #createGroupChip(groupId: string): HTMLElement {
    const chipEl = this.containerEl.createEl('button', { attr: { type: 'button' } });
    chipEl.createSpan({ cls: 'claudian-tab-group-name' });
    chipEl.createSpan({ cls: 'claudian-tab-group-count' });
    const toggleFold = (): void => {
      const slot = this.#findSlot(groupId);
      if (slot?.kind !== 'group') return;
      this.captureScrollPosition();
      this.callbacks.onTabGroupChange(groupId, { collapsed: !slot.group.collapsed });
    };
    let pendingFold: number | undefined;
    chipEl.addEventListener('click', (e) => {
      const view = chipEl.ownerDocument.defaultView;
      // Keyboard and assistive clicks have no click count and cannot become a double click.
      if (e.detail === 0 || !view) {
        toggleFold();
        return;
      }
      if (pendingFold !== undefined) {
        view.clearTimeout(pendingFold);
        pendingFold = undefined;
        return;
      }
      pendingFold = view.setTimeout(() => {
        pendingFold = undefined;
        toggleFold();
      }, GROUP_DOUBLE_CLICK_MS);
    });
    chipEl.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.beginRename(groupId);
    });
    chipEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const slot = this.#findSlot(groupId);
      if (slot?.kind === 'group') this.#openGroupMenu(slot.group, e);
    });
    return chipEl;
  }

  /** A folded group reports its tabs' most urgent state, and whether the current tab is among them. */
  #applyGroupState(chipEl: HTMLElement, group: TabGroup, items: readonly TabBarItem[]): void {
    const state = TAB_STATES[tabState(items)];
    const holdsCurrent = group.collapsed && items.some(item => item.isActive);
    chipEl.className = `claudian-tab-badge claudian-tab-group ${group.collapsed ? state.className : 'claudian-tab-badge-idle'}`;
    this.#applyCurrent(chipEl, holdsCurrent);
    // The spans stay in place: a click lands only if its press and release hit the same element.
    const [nameEl, countEl] = Array.from(chipEl.children);
    nameEl.textContent = group.name;
    countEl.textContent = group.collapsed ? String(items.length) : '';
    chipEl.setAttribute('aria-expanded', group.collapsed ? 'false' : 'true');
    const title = t(items.length === 1 ? 'chat.tabNavigation.groupTabs' : 'chat.tabNavigation.groupTabsPlural', {
      name: group.name, count: String(items.length),
    });
    chipEl.setAttribute('aria-label', group.collapsed
      ? t('chat.tabNavigation.badge', { title, status: t(state.label) })
      : title);
  }

  /** Which tab is current is independent of its state, so both show. */
  #applyCurrent(el: HTMLElement, isCurrent: boolean): void {
    el.toggleClass('claudian-tab-badge-active', isCurrent);
    if (isCurrent) el.setAttribute('aria-current', 'true');
    else el.removeAttribute('aria-current');
  }

  /** Creates a badge for a tab; listeners read the tab's current item, so updates reuse it. */
  #createBadge(tabId: TabId): HTMLElement {
    // Callers move the badge into place.
    const badgeEl = this.containerEl.createEl('button', { attr: { type: 'button' } });

    badgeEl.addEventListener('click', () => {
      this.captureScrollPosition();
      this.callbacks.onTabClick(tabId);
    });

    badgeEl.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.#toggleBadgeTitle(tabId);
    });

    badgeEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const item = this.#findItem(tabId);
      if (item) this.#openBadgeMenu(item, e);
    });

    // Suppress middle-button autoscroll so the click can close the tab instead.
    badgeEl.addEventListener('mousedown', (e) => {
      if (e.button === MIDDLE_MOUSE_BUTTON && this.#findItem(tabId)?.canClose) e.preventDefault();
    });
    badgeEl.addEventListener('auxclick', (e) => {
      if (e.button !== MIDDLE_MOUSE_BUTTON || !this.#findItem(tabId)?.canClose) return;
      e.preventDefault();
      this.callbacks.onTabClose(tabId);
    });

    return badgeEl;
  }

  #findItem(tabId: TabId): TabBarItem | undefined {
    return this.items.find(candidate => candidate.id === tabId);
  }

  /** Applies a tab's state and display to its badge. */
  #applyBadgeState(badgeEl: HTMLElement, item: TabBarItem): void {
    badgeEl.className = `claudian-tab-badge ${TAB_STATES[tabState([item])].className}`;
    this.#applyCurrent(badgeEl, item.isActive);
    this.#applyBadgeDisplay(badgeEl, item);
  }

  #removeBadge(badgeEl: HTMLElement): void {
    this.#sorter.detach(badgeEl);
    badgeEl.remove();
  }

  /** Moves a dragged tab or group beside the slot it was dropped on; a group moves among whole groups and ungrouped tabs. */
  #moveNextTo(key: string, targetKey: string, placement: SortPlacement): void {
    const isGroup = this.#findSlot(key)?.kind === 'group';
    const others = this.slots.filter(slot => (
      slot.key !== key && !(isGroup && slot.kind === 'tab' && slot.item.group)
    ));
    const targetIndex = others.findIndex(slot => slot.key === targetKey);
    if (targetIndex >= 0) this.#moveTo(key, others, placement === 'before' ? targetIndex : targetIndex + 1);
  }

  /**
   * Places a tab or group ahead of `others[index]`. A tab joins a group when it lands between the group's name and
   * last tab. Just past the last tab it keeps the group it came from, and otherwise stays out.
   */
  #moveTo(key: string, others: readonly TabBarSlot[], index: number): void {
    const beforeTabId = others.slice(index)
      .flatMap(slot => (slot.kind === 'group' ? slot.items.map(item => item.id) : [slot.key]))
      .find(tabId => tabId !== key) ?? null;
    const slot = this.#findSlot(key);
    if (slot?.kind === 'group') this.callbacks.onTabGroupMove(key, beforeTabId);
    if (slot?.kind !== 'tab') return;
    const group = trayGroup(others[index - 1]);
    const next = others[index];
    const isInside = next?.kind === 'tab' && next.item.group?.id === group?.id;
    const joined = group && (isInside || slot.item.group?.id === group.id) ? group : null;
    this.callbacks.onTabMove(key, beforeTabId, joined);
  }

  #applyBadgeDisplay(badgeEl: HTMLElement, item: TabBarItem): void {
    // Expanded badges show the custom label when set, otherwise the conversation title.
    const label = item.label;
    const isTitleExpanded = this.expandedTitleTabIds.has(item.id);
    badgeEl.textContent = isTitleExpanded
      ? label ?? this.#truncateExpandedTitle(item.title)
      : String(item.index);
    badgeEl.toggleClass('claudian-tab-badge-expanded', isTitleExpanded);
    badgeEl.setAttribute('data-title-expanded', isTitleExpanded ? 'true' : 'false');
    // Obsidian uses aria-label for hover tooltips here; adding title causes duplicate tooltip text.
    const status = t(TAB_STATES[tabState([item])].label);
    badgeEl.setAttribute('aria-label', label === undefined
      ? t('chat.tabNavigation.badge', { title: item.title, status })
      : t('chat.tabNavigation.namedBadge', { label, title: item.title, status }));
  }

  #openBadgeMenu(item: TabBarItem, event: MouseEvent): void {
    const hasLabel = item.label !== undefined;
    const menu = new Menu().setUseNativeMenu(false);
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.tabNavigation.renameTab'))
      .setIcon('pencil')
      .onClick(() => {
        this.beginRename(item.id);
      }));
    if (hasLabel) {
      menu.addItem(menuItem => menuItem
        .setTitle(t('chat.tabNavigation.resetName'))
        .setIcon('rotate-ccw')
        .onClick(() => this.callbacks.onTabLabelChange(item.id, null)));
    }
    const isTitleExpanded = this.expandedTitleTabIds.has(item.id);
    menu.addItem(menuItem => menuItem
      .setTitle(isTitleExpanded ? t('chat.tabNavigation.showNumber') : hasLabel ? t('chat.tabNavigation.showName') : t('chat.tabNavigation.showTitle'))
      .setIcon(isTitleExpanded ? 'hash' : 'type')
      .onClick(() => this.#toggleBadgeTitle(item.id)));
    menu.addSeparator();
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.tabNavigation.newGroup'))
      .setIcon('folder-plus')
      .onClick(() => this.callbacks.onTabGroupCreate(item.id)));
    const targets = this.slots.flatMap(slot => (slot.kind === 'group' && slot.key !== item.group?.id ? [slot.group] : []));
    if (targets.length === 1) {
      menu.addItem(menuItem => menuItem
        .setTitle(t('chat.tabNavigation.moveToGroup', { name: targets[0].name }))
        .setIcon('folder-input')
        .onClick(() => this.callbacks.onTabMove(item.id, null, targets[0])));
    } else if (targets.length > 1) {
      menu.addItem((menuItem) => {
        const submenu = createSubmenu(menuItem.setTitle(t('chat.tabNavigation.moveToAnyGroup')).setIcon('folder-input'));
        for (const group of targets) {
          submenu.addItem(groupItem => groupItem
            .setTitle(colorTitle(group.color, group.name))
            .onClick(() => this.callbacks.onTabMove(item.id, null, group)));
        }
      });
    }
    if (item.group) {
      menu.addItem(menuItem => menuItem
        .setTitle(t('chat.tabNavigation.leaveGroup'))
        .setIcon('folder-minus')
        .onClick(() => {
          const index = this.items.findIndex(candidate => candidate.id === item.id);
          if (index >= 0) this.callbacks.onTabMove(item.id, this.items[index + 1]?.id ?? null, null);
        }));
    }
    if (item.canClose) {
      menu.addSeparator();
      menu.addItem(menuItem => menuItem
        .setTitle(t('chat.tabNavigation.closeTab'))
        .setIcon('x')
        .onClick(() => this.callbacks.onTabClose(item.id)));
    }
    menu.showAtMouseEvent(event);
  }

  #openGroupMenu(group: TabGroup, event: MouseEvent): void {
    const menu = new Menu().setUseNativeMenu(false);
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.tabNavigation.renameGroup'))
      .setIcon('pencil')
      .onClick(() => {
        this.beginRename(group.id);
      }));
    menu.addSeparator();
    for (const color of PROJECT_COLORS) {
      menu.addItem(menuItem => menuItem
        .setTitle(colorTitle(color, t(`chat.projects.editor.colors.${color}`)))
        .setChecked(color === group.color)
        .onClick(() => this.callbacks.onTabGroupChange(group.id, { color })));
    }
    menu.addSeparator();
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.tabNavigation.ungroup'))
      .setIcon('ungroup')
      .onClick(() => this.callbacks.onTabGroupRemove(group.id)));
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.tabNavigation.closeGroup'))
      .setIcon('x')
      .onClick(() => this.callbacks.onTabGroupClose(group.id)));
    menu.showAtMouseEvent(event);
  }

  /**
   * Ends the rename, committing the input when asked. A rename blurred by a pointer press
   * commits now but holds its slot until that press finishes; keyboard commits swap at once.
   */
  #finishRename(commit: boolean, restoreFocus: boolean, holdSlot = false): void {
    const editor = this.labelEditor;
    if (!editor) return;
    // A held rename already committed; finishing it only returns the badge.
    if (editor.state.phase === 'held') {
      this.#closeEditor(editor, restoreFocus);
      return;
    }

    const slot = this.#findSlot(editor.key);
    const label = commit ? normalizeTabLabel(editor.inputEl.value) : null;
    if (slot?.kind === 'group') {
      const changed = label !== null && label !== slot.group.name;
      if (changed) {
        // Shown until the owner's next update confirms the group's name.
        const group = { ...slot.group, name: label };
        this.#setItems(this.items.map(item => (item.group?.id === group.id ? { ...item, group } : item)));
      }
      this.#releaseEditor(editor, restoreFocus, holdSlot);
      if (changed) this.callbacks.onTabGroupChange(editor.key, { name: label });
      return;
    }
    const item = slot?.item;
    const changed = commit && !!item && (item.label ?? null) !== label;
    if (changed) {
      // Shown until the owner's next update confirms the tab's label.
      const labelled = { ...item };
      if (label === null) delete labelled.label;
      else labelled.label = label;
      this.#setItems(this.items.map(candidate => (candidate === item ? labelled : candidate)));
    }
    // Reveal a newly saved name; double click still returns the badge to its number.
    const revealsLabel = changed && label !== null && !this.expandedTitleTabIds.has(editor.key);
    if (revealsLabel) this.expandedTitleTabIds.add(editor.key);
    this.#releaseEditor(editor, restoreFocus, holdSlot);
    if (revealsLabel) this.callbacks.onDisplayStateChanged?.();
    // The tab owns its label; the next update renders it.
    if (changed) this.callbacks.onTabLabelChange(editor.key, label);
  }

  /** Swaps the finished editor for its control, or first holds its slot until the press that ended it lands. */
  #releaseEditor(editor: TabLabelEditor, restoreFocus: boolean, holdSlot: boolean): void {
    if (holdSlot && this.#findSlot(editor.key)) {
      editor.state = { phase: 'held' };
      editor.inputEl.readOnly = true;
    } else {
      this.#closeEditor(editor, restoreFocus);
    }
  }

  /** Removes the editor, returning the current control to its slot when the slot remains. */
  #closeEditor(editor: TabLabelEditor, restoreFocus: boolean): void {
    if (this.labelEditor === editor) this.labelEditor = null;
    editor.listeners.abort();

    const slot = this.#findSlot(editor.key);
    if (!slot) {
      editor.editorEl.remove();
      return;
    }
    const badgeEl = this.#createSlotEl(slot);
    this.#applySlot(badgeEl, slot);
    this.badgeEls.set(slot.key, badgeEl);
    editor.editorEl.replaceWith(badgeEl);
    this.#attachSorter();
    if (restoreFocus) badgeEl.focus();
  }

  /**
   * Follows pointer presses while the editor exists. A held editor yields once the click that
   * ends its press has reached its target, or shortly after a release that produces no click.
   */
  #trackPointer(editor: TabLabelEditor): void {
    const doc = this.containerEl.ownerDocument;
    const view = doc.defaultView;
    const { signal } = editor.listeners;
    const capture = { capture: true, signal };
    signal.addEventListener('abort', () => {
      if (editor.state.phase === 'held') view?.clearTimeout(editor.state.graceTimer);
    });
    const release = (): void => {
      if (editor.state.phase === 'held') this.#closeEditor(editor, false);
      else editor.state = { phase: 'editing' };
    };
    const press = (event: Event): void => {
      if (editor.state.phase === 'editing' && !event.composedPath().includes(editor.editorEl)) {
        editor.state = { phase: 'pressed' };
      }
    };
    const lift = (): void => {
      if (editor.state.phase !== 'held') {
        editor.state = { phase: 'editing' };
        return;
      }
      if (!view) return;
      view.clearTimeout(editor.state.graceTimer);
      editor.state.graceTimer = view.setTimeout(release, HELD_EDITOR_CLICK_GRACE_MS);
    };
    // Touch focuses on the compatibility mousedown that follows pointerup, so track both.
    doc.addEventListener('pointerdown', press, capture);
    doc.addEventListener('mousedown', press, capture);
    doc.addEventListener('pointerup', lift, capture);
    doc.addEventListener('mouseup', lift, capture);
    doc.addEventListener('pointercancel', release, capture);
    // Bubbling to the window, the click has already run its target's handlers.
    view?.addEventListener('click', release, { signal });
    view?.addEventListener('blur', release, { signal });
  }

  /** Destroys the tab bar. */
  destroy(): void {
    // Drop an open rename before emptying so its blur cannot publish display state.
    this.labelEditor?.listeners.abort();
    this.labelEditor = null;
    this.containerEl.empty();
    this.containerEl.removeClass('claudian-tab-badges');
    this.containerEl.removeEventListener('scroll', this.handleScroll);
    this.resizeObserver?.disconnect();
    this.#sorter.dispose();
    this.expandedTitleTabIds.clear();
    this.badgeEls.clear();
    this.#setItems([]);
    this.lastKnownScrollLeft = 0;
  }

  captureScrollPosition(): void {
    this.lastKnownScrollLeft = this.containerEl.scrollLeft;
  }

  restoreScrollPosition(): void {
    const scrollLeft = this.lastKnownScrollLeft;
    this.containerEl.scrollLeft = scrollLeft;
    if (scrollLeft <= 0) return;

    scheduleAnimationFrame(() => {
      if (this.containerEl.scrollLeft !== 0) return;
      this.containerEl.scrollLeft = this.lastKnownScrollLeft;
    }, this.containerEl.ownerDocument.defaultView ?? null);
  }

  #captureStableScrollPosition(): void {
    const currentScrollLeft = this.containerEl.scrollLeft;
    if (currentScrollLeft > 0 || this.lastKnownScrollLeft === 0) {
      this.lastKnownScrollLeft = currentScrollLeft;
    }
  }

  #pruneDisplayState(items: TabBarItem[]): void {
    const visibleTabIds = new Set(items.map(item => item.id));
    for (const tabId of this.expandedTitleTabIds) {
      if (!visibleTabIds.has(tabId)) {
        this.expandedTitleTabIds.delete(tabId);
      }
    }
  }

  #toggleBadgeTitle(tabId: TabId): void {
    if (this.expandedTitleTabIds.has(tabId)) {
      this.expandedTitleTabIds.delete(tabId);
    } else {
      this.expandedTitleTabIds.add(tabId);
    }

    this.#refreshBadge(tabId);
    this.#revealCurrent();
    this.callbacks.onDisplayStateChanged?.();
  }

  /** Re-applies display state to the tab's current badge; menus may outlive the badge they opened on. */
  #refreshBadge(tabId: TabId): void {
    const item = this.#findItem(tabId);
    const badgeEl = this.badgeEls.get(tabId);
    if (item && badgeEl) this.#applyBadgeDisplay(badgeEl, item);
  }

  #truncateExpandedTitle(title: string): string {
    const chars = Array.from(title);
    if (chars.length <= EXPANDED_TITLE_MAX_LENGTH) {
      return title;
    }

    return `${chars.slice(0, EXPANDED_TITLE_MAX_LENGTH - TRUNCATED_TITLE_SUFFIX.length).join('')}${TRUNCATED_TITLE_SUFFIX}`;
  }
}
