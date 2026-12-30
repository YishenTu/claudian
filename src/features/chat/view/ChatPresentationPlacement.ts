import type { NarrowChatContextPlacement } from '@/core/types/settings';
import type { ChatTab, TabTranscriptPlacement } from '@/features/chat/tabs/ChatTab';
import type { ZenModeSlots } from '@/features/chat/zen/types';

/** The zen slots that receive tab presentation; the view lends its session controls itself. */
type ZenTabSlots = Pick<ZenModeSlots, 'historyEl' | 'composerEl' | 'sideChatChipEl'>;

export interface ChatPresentationContext {
  getActiveTab(): ChatTab | null;
  isWide(): boolean;
  /** Where a single-pane chat shows its project and files. */
  getContextPlacement(): NarrowChatContextPlacement;
  getTabCount(): number | null;
}

/**
 * The view's placement authority: where the active tab's composer, transcript, context row,
 * and side-chat chip live, in the view header and footer or in attached zen slots.
 */
export class ChatPresentationPlacement {
  private footer: {
    chatPanelEl: HTMLElement;
    contextHeaderEl: HTMLElement;
    inputFooterEl: HTMLElement;
    sideChatChipHostEl: HTMLElement;
    backgroundTasksPanelHostEl: HTMLElement;
    inputNavRowHostEl: HTMLElement;
    activeInputSlotEl: HTMLElement;
    navRowContentEl: HTMLElement | null;
  } | null = null;
  /**
   * The runtime whose composer sits in the active input slot. Held by reference, not by id: a
   * rebind installs a new runtime under the same tab id, so an id match cannot tell whether the
   * composer in the slot still belongs to the active tab.
   */
  private activeInputTab: ChatTab | null = null;
  // Chip hosts move independently on layout changes. A placed transcript survives until restored.
  private sideChatChipTab: ChatTab | null = null;
  private contextTab: ChatTab | null = null;
  private zenSlots: ZenTabSlots | null = null;
  private zenTranscript: { tab: ChatTab; placement: TabTranscriptPlacement } | null = null;

  constructor(private readonly context: ChatPresentationContext) {}

  /** Builds the view-owned context header over the transcript, and the footer: background tasks panel slot, chip slot, navigation row host, and composer slot. */
  mount(chatPanelEl: HTMLElement): void {
    const contextHeaderEl = chatPanelEl.createDiv({ cls: 'claudian-chat-context-header-slot' });
    chatPanelEl.prepend(contextHeaderEl);
    const inputFooterEl = chatPanelEl.createDiv({ cls: 'claudian-input-footer' });
    this.footer = {
      chatPanelEl,
      contextHeaderEl,
      inputFooterEl,
      // Full width above the chip row, wherever the chip row sits.
      backgroundTasksPanelHostEl: inputFooterEl.createDiv({ cls: 'claudian-background-tasks-panel-slot' }),
      sideChatChipHostEl: inputFooterEl.createDiv({ cls: 'claudian-side-chat-chip-slot' }),
      inputNavRowHostEl: inputFooterEl.createDiv({
        cls: 'claudian-input-nav-row claudian-view-input-nav-row',
      }),
      activeInputSlotEl: inputFooterEl.createDiv({ cls: 'claudian-active-input-slot' }),
      navRowContentEl: null,
    };
  }

  /** Moves the shared navigation row content into the footer's navigation host. */
  attachNavRow(navRowContentEl: HTMLElement): void {
    if (!this.footer) return;
    this.footer.navRowContentEl = navRowContentEl;
    this.footer.inputNavRowHostEl.appendChild(navRowContentEl);
  }

  /** View controls that keep the active tab's selection context while focused. */
  getSharedFocusScopeEls(): HTMLElement[] {
    return this.footer ? [this.footer.inputNavRowHostEl] : [];
  }

  /** Places the active composer in the footer slot, or the zen slot while zen owns presentation. */
  update(): void {
    const activeTab = this.context.getActiveTab();
    const activeInputSlotEl = this.footer?.activeInputSlotEl;
    if (!activeInputSlotEl) return;
    this.updateChip();
    this.updateContext();
    this.updateZenTranscript(activeTab);
    const zenComposerSlotEl = this.zenSlots?.composerEl ?? null;
    const inputSlotEl = zenComposerSlotEl ?? activeInputSlotEl;

    if (!activeTab) {
      activeInputSlotEl.empty();
      zenComposerSlotEl?.empty();
      this.activeInputTab = null;
      return;
    }

    if (this.activeInputTab && this.activeInputTab !== activeTab) {
      this.#closeComposerPopups(this.activeInputTab);
      this.activeInputTab.placement.restoreComposer();
    }

    if (this.activeInputTab === activeTab) {
      if (!activeTab.placement.isComposerPlacedIn(inputSlotEl)) {
        this.#closeComposerPopups(activeTab);
        activeTab.placement.placeComposer(inputSlotEl);
      }
      return;
    }

    inputSlotEl.empty();
    activeTab.placement.placeComposer(inputSlotEl);
    this.activeInputTab = activeTab;
  }

  /** Shows the active tab's project and files where the layout and the user's preference put them. */
  updateContext(): void {
    if (!this.footer) return;
    const { contextHeaderEl } = this.footer;
    const activeTab = this.context.getActiveTab();
    // The header belongs to the view, so the tab that leaves takes its row back.
    if (this.contextTab !== activeTab) this.contextTab?.chatContext.setPlacement({ kind: 'footer' });
    this.contextTab = activeTab;
    activeTab?.chatContext.setPlacement(this.zenSlots ? { kind: 'zen' }
      : this.context.isWide() ? { kind: 'sidebar' }
      : this.context.getContextPlacement() === 'header' ? { kind: 'header', hostEl: contextHeaderEl } : { kind: 'footer' });
  }

  /** Lends the side-chat chip and full height hosts to the active tab for the current layout. */
  updateChip(): void {
    if (!this.footer) return;
    const { sideChatChipHostEl: hostEl, navRowContentEl, inputFooterEl, inputNavRowHostEl } = this.footer;
    const isWide = this.context.isWide();
    if (navRowContentEl) {
      const useNavRow = !isWide && this.context.getTabCount() === 1;
      const parent = useNavRow ? navRowContentEl : inputFooterEl;
      if (hostEl.parentElement !== parent) {
        parent.insertBefore(hostEl, useNavRow ? parent.firstChild : inputNavRowHostEl);
      }
    }
    const chipTab = this.context.getActiveTab();
    if (this.sideChatChipTab !== chipTab) {
      this.#releaseHosts(this.sideChatChipTab);
    }
    this.sideChatChipTab = chipTab;
    // Zen provides its own chip slot; the wide layout keeps the chip inside the composer. Outside
    // the footer, the background tasks panel opens right above its pill.
    chipTab?.placement.setChipHost(this.zenSlots?.sideChatChipEl ?? (isWide ? null : hostEl));
    chipTab?.placement.setBackgroundTasksPanelHost(this.zenSlots || isWide ? null : this.footer.backgroundTasksPanelHostEl);
    // Zen keeps only the chat: no background tasks pill or panel.
    chipTab?.placement.setBackgroundTasksPresented(!this.zenSlots);
    // The floating zen composer has no transcript of its own to give up.
    chipTab?.placement.setFullHeightHost(this.zenSlots ? null : this.footer.chatPanelEl);
  }

  /** Whether zen currently presents this view's chat. */
  get isZenAttached(): boolean {
    return this.zenSlots !== null;
  }

  /** Lends presentation to zen slots until the returned release runs. */
  attachZen(slots: ZenTabSlots): () => void {
    this.zenSlots = slots;
    this.update();
    return () => {
      if (this.zenSlots !== slots) return;
      this.zenSlots = null;
      this.update();
    };
  }

  /**
   * Open menus and suggestions listen in the window they opened in and keep their keys while
   * open; a composer leaving its host (tab switch, or zen moving it, possibly to another window)
   * closes them first.
   */
  #closeComposerPopups(tab: ChatTab): void {
    tab.composer.closeOpenMenu();
    tab.composer.dismissDropdownFor(null);
  }

  /** Returns the chip row, panel, and the active composer to their tab-owned locations. */
  restoreAll(): void {
    this.#releaseHosts(this.sideChatChipTab);
    this.sideChatChipTab = null;
    this.contextTab?.chatContext.setPlacement({ kind: 'footer' });
    this.contextTab = null;
    if (!this.activeInputTab) return;

    this.#closeComposerPopups(this.activeInputTab);
    this.activeInputTab.placement.restoreComposer();
    this.footer?.activeInputSlotEl.empty();
    this.activeInputTab = null;
  }

  #releaseHosts(tab: ChatTab | null): void {
    tab?.placement.setChipHost(null);
    tab?.placement.setBackgroundTasksPanelHost(null);
    tab?.placement.setBackgroundTasksPresented(true);
    tab?.placement.setFullHeightHost(null);
  }

  /** Moves the active transcript into zen history, restoring any other placement first. */
  private updateZenTranscript(activeTab: ChatTab | null): void {
    const historyEl = this.zenSlots?.historyEl ?? null;
    const placed = this.zenTranscript;
    if (placed && (placed.tab !== activeTab || !placed.placement.isPlacedIn(historyEl))) {
      placed.placement.restore();
      this.zenTranscript = null;
    }
    if (!historyEl || !activeTab || this.zenTranscript) return;

    this.zenTranscript = { tab: activeTab, placement: activeTab.placement.placeTranscript(historyEl) };
  }
}
