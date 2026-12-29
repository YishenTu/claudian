/** @vitest-environment jsdom */


import type { ChatTab } from '@/features/chat/tabs/ChatTab';
import { createTabPlacementPort } from '@/features/chat/tabs/runtime/TabRuntimePorts';
import { ChatPresentationPlacement } from '@/features/chat/view/ChatPresentationPlacement';

/** A tab fake whose placement is the real port over DOM nodes. */
function createPlacedTab(id: string) {
  const contentEl = document.body.createDiv();
  const messagesWrapperEl = contentEl.createDiv({ cls: 'messages' });
  const inputComposerEl = contentEl.createDiv({ cls: 'composer' });
  const setChipHost = vi.fn();
  const setBackgroundTasksPanelHost = vi.fn();
  const setFullHeightHost = vi.fn();
  const setBackgroundTasksPresented = vi.fn();
  const dom = {
    contentEl,
    inputComposerEl,
    messagesWrapperEl,
    inputEl: inputComposerEl.createEl('textarea'),
  };
  // These tabs open no menus or suggestions, so there is nothing for a zen move to close.
  const composer = { closeOpenMenu: () => false, dismissDropdownFor: () => undefined };
  // ChatContext.dom.test.ts covers where the row goes.
  const chatContext = { setPlacement: () => undefined };
  const tab = { id, dom, composer, chatContext, placement: createTabPlacementPort(dom, { setChipHost, setBackgroundTasksPanelHost, setBackgroundTasksPresented, setFullHeightHost }) };
  return { dom, setChipHost, setBackgroundTasksPanelHost, setBackgroundTasksPresented, setFullHeightHost, tab: tab as unknown as ChatTab };
}

function createPlacement(tabs: ReturnType<typeof createPlacedTab>[]) {
  let active: ChatTab | null = tabs[0]?.tab ?? null;
  let isWide = false;
  const placement = new ChatPresentationPlacement({
    getActiveTab: () => active,
    isWide: () => isWide,
    getContextPlacement: () => 'footer',
    getTabCount: () => tabs.length,
  });
  const chatPanelEl = document.body.createDiv();
  placement.mount(chatPanelEl);
  const footerEl = chatPanelEl.querySelector<HTMLElement>('.claudian-input-footer')!;
  return {
    chatPanelEl,
    chipHostEl: footerEl.querySelector<HTMLElement>('.claudian-side-chat-chip-slot')!,
    panelHostEl: footerEl.querySelector<HTMLElement>('.claudian-background-tasks-panel-slot')!,
    footerEl,
    navHostEl: footerEl.querySelector<HTMLElement>('.claudian-view-input-nav-row')!,
    placement,
    setActive: (tab: ChatTab | null) => { active = tab; },
    setWide: (wide: boolean) => { isWide = wide; },
    slotEl: footerEl.querySelector<HTMLElement>('.claudian-active-input-slot')!,
  };
}

function createZenSlots() {
  return {
    composerEl: document.body.createDiv(),
    historyEl: document.body.createDiv(),
    sideChatChipEl: document.body.createDiv(),
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('ChatPresentationPlacement', () => {
  it('moves only the active tab composer into the stable input slot', () => {
    const first = createPlacedTab('tab-1');
    const second = createPlacedTab('tab-2');
    const harness = createPlacement([first, second]);

    harness.placement.update();
    harness.setActive(second.tab);
    harness.placement.update();

    expect(second.dom.inputComposerEl.parentElement).toBe(harness.slotEl);
    expect(first.dom.inputComposerEl.parentElement).toBe(first.dom.contentEl);
  });

  it('preserves active pending prompt siblings during same-tab updates', () => {
    const entry = createPlacedTab('tab-1');
    const harness = createPlacement([entry]);
    harness.placement.update();
    const pendingPromptEl = entry.dom.inputComposerEl.createDiv({ cls: 'claudian-ask-question-inline' });

    harness.placement.update();

    expect(entry.dom.inputComposerEl.parentElement).toBe(harness.slotEl);
    expect(pendingPromptEl.parentElement).toBe(entry.dom.inputComposerEl);
  });

  it('replaces the footer composer when the active tab is rebound under the same id', () => {
    const original = createPlacedTab('tab-1');
    const tabs = [original];
    const harness = createPlacement(tabs);
    harness.placement.update();
    expect(harness.slotEl.children).toHaveLength(1);

    // Starting a new conversation rebuilds the runtime in place: same tab id, new DOM.
    const rebound = createPlacedTab('tab-1');
    tabs[0] = rebound;
    harness.setActive(rebound.tab);
    harness.placement.update();

    expect(Array.from(harness.slotEl.children)).toEqual([rebound.dom.inputComposerEl]);
    // The superseded composer returns to its own tab root, so destroying that root removes it.
    expect(original.dom.inputComposerEl.parentElement).toBe(original.dom.contentEl);
  });

  it('keeps exactly one footer composer across repeated same-id rebinds', () => {
    const tabs = [createPlacedTab('tab-1')];
    const harness = createPlacement(tabs);
    harness.placement.update();

    for (let i = 0; i < 3; i++) {
      const previous = tabs[0];
      const rebound = createPlacedTab('tab-1');
      tabs[0] = rebound;
      harness.setActive(rebound.tab);
      harness.placement.update();
      // The view then destroys the superseded runtime's root.
      previous.dom.contentEl.remove();
    }

    expect(harness.slotEl.children).toHaveLength(1);
  });

  it('clears the stable input slot when no tab is active', () => {
    const entry = createPlacedTab('tab-1');
    const harness = createPlacement([entry]);
    harness.placement.update();
    harness.setActive(null);

    harness.placement.update();

    expect(harness.slotEl.childElementCount).toBe(0);
    // A later activation of the same tab places it again rather than assuming it is placed.
    harness.setActive(entry.tab);
    harness.placement.update();
    expect(entry.dom.inputComposerEl.parentElement).toBe(harness.slotEl);
  });

  it('places the chip row and the panel above it in the footer for compact views and inside the composer when wide', () => {
    const entry = createPlacedTab('tab-1');
    const harness = createPlacement([entry, createPlacedTab('tab-2')]);

    harness.placement.updateChip();
    expect(entry.setChipHost).toHaveBeenLastCalledWith(harness.chipHostEl);
    expect(entry.setBackgroundTasksPanelHost).toHaveBeenLastCalledWith(harness.panelHostEl);
    // The panel opens upward: its slot leads the footer, ahead of the chip row and navigation.
    expect(harness.panelHostEl.parentElement?.firstElementChild).toBe(harness.panelHostEl);

    harness.setWide(true);
    harness.placement.updateChip();
    expect(entry.setChipHost).toHaveBeenLastCalledWith(null);
    expect(entry.setBackgroundTasksPanelHost).toHaveBeenLastCalledWith(null);
  });

  it('lends the composer, transcript, and chip to zen slots and restores them on release', () => {
    const entry = createPlacedTab('tab-1');
    const harness = createPlacement([entry]);
    harness.placement.update();
    const slots = createZenSlots();

    const release = harness.placement.attachZen(slots);

    expect(entry.dom.inputComposerEl.parentElement).toBe(slots.composerEl);
    expect(entry.dom.messagesWrapperEl.parentElement).toBe(slots.historyEl);
    expect(entry.setChipHost).toHaveBeenLastCalledWith(slots.sideChatChipEl);
    expect(entry.setBackgroundTasksPanelHost).toHaveBeenLastCalledWith(null);
    expect(entry.setFullHeightHost).toHaveBeenLastCalledWith(null);
    // Zen has no background tasks pill or panel.
    expect(entry.setBackgroundTasksPresented).toHaveBeenLastCalledWith(false);

    // A stale release from an earlier attachment must not undo a newer one.
    const newerSlots = createZenSlots();
    const releaseNewer = harness.placement.attachZen(newerSlots);
    release();
    expect(entry.dom.inputComposerEl.parentElement).toBe(newerSlots.composerEl);
    expect(entry.dom.messagesWrapperEl.parentElement).toBe(newerSlots.historyEl);

    releaseNewer();
    expect(entry.setFullHeightHost).toHaveBeenLastCalledWith(harness.chatPanelEl);
    expect(entry.setBackgroundTasksPresented).toHaveBeenLastCalledWith(true);
    expect(entry.dom.inputComposerEl.parentElement).toBe(harness.slotEl);
    expect(entry.dom.messagesWrapperEl.parentElement).toBe(entry.dom.contentEl);
    expect(entry.dom.contentEl.firstElementChild).toBe(entry.dom.messagesWrapperEl);
  });

  it('restores the transcript before placing another tab in zen', () => {
    const first = createPlacedTab('tab-1');
    const second = createPlacedTab('tab-2');
    const harness = createPlacement([first, second]);
    const slots = createZenSlots();
    harness.placement.attachZen(slots);

    harness.setActive(second.tab);
    harness.placement.update();

    expect(first.dom.messagesWrapperEl.parentElement).toBe(first.dom.contentEl);
    expect(first.dom.inputComposerEl.parentElement).toBe(first.dom.contentEl);
    expect(second.dom.messagesWrapperEl.parentElement).toBe(slots.historyEl);
    expect(second.dom.inputComposerEl.parentElement).toBe(slots.composerEl);
    expect(first.setChipHost).toHaveBeenLastCalledWith(null);
    expect(first.setBackgroundTasksPanelHost).toHaveBeenLastCalledWith(null);
  });

  it('returns the chip and composer to the tab on restoreAll', () => {
    const entry = createPlacedTab('tab-1');
    const harness = createPlacement([entry]);
    harness.placement.update();

    harness.placement.restoreAll();

    expect(entry.dom.inputComposerEl.parentElement).toBe(entry.dom.contentEl);
    expect(entry.setChipHost).toHaveBeenLastCalledWith(null);
    expect(entry.setBackgroundTasksPanelHost).toHaveBeenLastCalledWith(null);
    expect(harness.slotEl.childElementCount).toBe(0);
  });

  it('keeps navigation controls in the footer host as the shared focus scope', () => {
    const harness = createPlacement([]);
    const navRowContentEl = document.createElement('div');

    harness.placement.attachNavRow(navRowContentEl);

    expect(navRowContentEl.parentElement).toBe(harness.navHostEl);
    expect(harness.placement.getSharedFocusScopeEls()).toEqual([harness.navHostEl]);
  });
});
