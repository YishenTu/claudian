/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { createEvent, fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';
import type { Mock } from 'vitest';

import type { SessionStatusKind } from '@/features/chat/state/sessionStatus';
import { DualPaneLayout, type DualPaneLayoutSettings } from '@/features/chat/view/DualPaneLayout';
import { setLocale, t } from '@/i18n/i18n';

function createLayoutHarness(options: {
  settings?: DualPaneLayoutSettings;
  width?: number;
  releaseViewerSlot?: () => Promise<void> | void;
} = {}) {
  let width = options.width ?? 400;
  const containerEl = document.createElement('div');
  containerEl.getBoundingClientRect = vi.fn(() => new DOMRect(0, 0, width, 0));
  vi.spyOn(containerEl.style, 'setProperty');
  const resizerEl = document.createElement('div');
  const sidebarEl = document.body.createDiv();
  const edgeEl = document.createElement('button');
  const toggleEl = sidebarEl.createEl('button');
  sidebarEl.getBoundingClientRect = vi.fn().mockReturnValue(new DOMRect(0, 0, 240, 0));
  const calls: string[] = [];
  const hooks = {
    getSettings: () => options.settings ?? {},
    onWideChanged: vi.fn(() => { calls.push('wide-changed'); }),
    onEnterWide: vi.fn(() => { calls.push('enter-wide'); }),
    renderSidebar: vi.fn(() => { calls.push('render-sidebar'); }),
    onLeaveWideRequested: vi.fn(() => { calls.push('leave-wide'); }),
    releaseViewerSlot: vi.fn(() => {
      calls.push('discard');
      return options.releaseViewerSlot?.();
    }),
    onSidebarHiddenChanged: vi.fn(),
    isSidebarDragging: vi.fn(() => false),
    getHiddenStatus: vi.fn((): SessionStatusKind | null => null),
  };
  const layout = new DualPaneLayout(hooks);
  onTestFinished(() => layout.dispose());
  return {
    calls,
    containerEl,
    edgeEl,
    hooks,
    layout,
    resizerEl,
    setWidth: (next: number) => { width = next; },
    sidebarEl,
    toggleEl,
    initialize: () => layout.initialize({ containerEl, resizerEl, sidebarEl, edgeEl, toggleEl }),
  };
}

/** Initializes compact, then observes a wide container through the resize observer. */
function observeWidths(harness: ReturnType<typeof createLayoutHarness>) {
  let resizeCallback: ResizeObserverCallback = () => {};
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) {
      resizeCallback = callback;
    }

    observe = observe;
    disconnect = disconnect;
    unobserve() {}
  });
  harness.initialize();
  harness.layout.startObserving();
  return {
    disconnect,
    observe,
    resize: (width: number) => resizeCallback(
      [{ contentRect: { width } } as ResizeObserverEntry],
      {} as ResizeObserver,
    ),
  };
}

describe('DualPaneLayout', () => {
  it('measures on initialize without rendering the sidebar', () => {
    const harness = createLayoutHarness({ width: 640 });

    harness.initialize();

    expect(harness.layout.isWide).toBe(true);
    expect(harness.containerEl.hasClass('claudian-wide-session-layout')).toBe(true);
    expect(harness.hooks.onWideChanged).toHaveBeenCalledTimes(1);
    expect(harness.hooks.onEnterWide).toHaveBeenCalledTimes(1);
    expect(harness.hooks.renderSidebar).not.toHaveBeenCalled();
    expect(harness.resizerEl.getAttribute('role')).toBe('separator');
    expect(harness.resizerEl.getAttribute('aria-label')).toBe('Resize conversation sessions');
  });

  it('observes the container width and disconnects the observer on dispose', () => {
    const harness = createLayoutHarness({ width: 400 });
    const observer = observeWidths(harness);

    expect(observer.observe).toHaveBeenCalledWith(harness.containerEl);
    expect(harness.layout.isWide).toBe(false);

    observer.resize(900);
    expect(harness.layout.isWide).toBe(true);
    expect(harness.calls).toEqual(['wide-changed', 'enter-wide', 'render-sidebar']);

    harness.layout.dispose();
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
  });

  it('refreshes the sidebar on later wide measurements', () => {
    const harness = createLayoutHarness({ width: 900 });
    const observer = observeWidths(harness);
    harness.hooks.renderSidebar.mockClear();

    observer.resize(1000);

    expect(harness.hooks.renderSidebar).toHaveBeenCalledTimes(1);
    expect(harness.hooks.onEnterWide).toHaveBeenCalledTimes(1);
  });

  it('keeps the single-panel layout when dual-pane mode is disabled', () => {
    const harness = createLayoutHarness({
      settings: { enableDualPane: false, dualPaneSide: 'right' },
      width: 900,
    });
    observeWidths(harness);

    expect(harness.layout.isWide).toBe(false);
    expect(harness.containerEl.hasClass('claudian-wide-session-layout')).toBe(false);
    expect(harness.hooks.renderSidebar).not.toHaveBeenCalled();
  });

  it('attaches the session column to the configured left side', () => {
    const harness = createLayoutHarness({
      settings: { enableDualPane: true, dualPaneSide: 'left' },
      width: 900,
    });
    harness.initialize();

    expect(harness.containerEl.hasClass('claudian-session-sidebar-left')).toBe(true);
    expect(harness.containerEl.hasClass('claudian-wide-session-layout')).toBe(true);
  });

  it('keeps dual-mode controls in place until provisional cleanup finishes', async () => {
    const cleanup = deferred();
    const harness = createLayoutHarness({
      width: 900,
      releaseViewerSlot: () => cleanup.promise,
    });
    const observer = observeWidths(harness);
    harness.calls.length = 0;
    document.body.append(harness.containerEl);
    harness.containerEl.append(harness.resizerEl, harness.sidebarEl);
    const separator = within(harness.containerEl).getByRole('separator', { name: t('chat.tabNavigation.resize') });

    observer.resize(559);

    expect(harness.layout.isWide).toBe(true);
    expect(harness.containerEl.hasClass('claudian-wide-session-layout')).toBe(true);
    expect(harness.calls).toEqual(['leave-wide', 'discard']);

    // The separator is still visible, but its sidebar no longer owns interactions.
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    fireEvent(separator, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500 }));
    cleanup.resolve();
    await waitFor(() => expect(harness.layout.isWide).toBe(false));

    fireEvent(document, new MouseEvent('pointermove', { clientX: 470 }));
    expect(separator.getAttribute('aria-valuenow')).toBeNull();
    expect(harness.containerEl.hasClass('claudian-wide-session-layout')).toBe(false);
    expect(harness.calls).toEqual(['leave-wide', 'discard', 'wide-changed']);
  });

  it('switches once, not on every wobble, when resized around the width that opens dual mode', async () => {
    const harness = createLayoutHarness({ width: 599 });
    const observer = observeWidths(harness);
    expect(harness.layout.isWide).toBe(false);

    for (const width of [600, 599, 601, 598, 560]) observer.resize(width);
    expect(harness.layout.isWide).toBe(true);
    expect(harness.hooks.onEnterWide).toHaveBeenCalledOnce();
    expect(harness.hooks.releaseViewerSlot).not.toHaveBeenCalled();

    observer.resize(559);
    await waitFor(() => expect(harness.layout.isWide).toBe(false));
    for (const width of [560, 599]) observer.resize(width);
    expect(harness.layout.isWide).toBe(false);
    expect(harness.hooks.onEnterWide).toHaveBeenCalledOnce();
    expect(harness.hooks.releaseViewerSlot).toHaveBeenCalledOnce();
  });

  it('keeps dual mode and its previews while the view has no width, as in a collapsed sidebar', () => {
    const harness = createLayoutHarness({ width: 900 });
    const observer = observeWidths(harness);

    observer.resize(0);

    expect(harness.hooks.releaseViewerSlot).not.toHaveBeenCalled();
    expect(harness.layout.isWide).toBe(true);
    expect(harness.containerEl.hasClass('claudian-wide-session-layout')).toBe(true);
  });

  it.each(['en', 'zh-CN'] as const)('reports one %s failure when overlapping compact transitions share a failed preview cleanup', async locale => {
    setLocale('en');
    const englishMessage = t('chat.tabNavigation.previewCloseFailed');
    setLocale(locale);
    const message = t('chat.tabNavigation.previewCloseFailed');
    expect(message !== englishMessage).toBe(locale !== 'en');
    const sharedCleanup = deferred();
    const harness = createLayoutHarness({
      width: 900,
      releaseViewerSlot: () => sharedCleanup.promise,
    });
    const observer = observeWidths(harness);
    (Notice as unknown as Mock).mockClear();

    observer.resize(559);
    observer.resize(600);
    observer.resize(559);
    sharedCleanup.reject(new Error('close failed'));
    await waitFor(() => expect(harness.layout.isWide).toBe(false));

    expect(harness.hooks.releaseViewerSlot).toHaveBeenCalledTimes(2);
    expect(Notice).toHaveBeenCalledExactlyOnceWith(message);
  });

  it('cancels a pending compact transition when the view becomes wide again', async () => {
    const cleanup = deferred();
    const harness = createLayoutHarness({
      width: 900,
      releaseViewerSlot: () => cleanup.promise,
    });
    const observer = observeWidths(harness);
    harness.hooks.renderSidebar.mockClear();

    observer.resize(559);
    observer.resize(600);
    cleanup.resolve();
    await cleanup.promise;

    expect(harness.containerEl.hasClass('claudian-wide-session-layout')).toBe(true);
    expect(harness.layout.isWide).toBe(true);
    expect(harness.hooks.renderSidebar).toHaveBeenCalledTimes(1);
  });

  it('abandons a pending compact transition once disposed', async () => {
    const cleanup = deferred();
    const harness = createLayoutHarness({
      width: 900,
      releaseViewerSlot: () => cleanup.promise,
    });
    const observer = observeWidths(harness);

    observer.resize(559);
    harness.layout.dispose();
    cleanup.resolve();
    await cleanup.promise;

    expect(harness.layout.isWide).toBe(true);
  });

  it('handles a keyboard resize once after the layout is reopened', () => {
    const harness = createLayoutHarness({ width: 800 });
    harness.containerEl.append(harness.resizerEl);
    harness.initialize();
    const separator = within(harness.containerEl).getByRole('separator', { name: 'Resize conversation sessions' });
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(separator.getAttribute('aria-valuenow')).toBe('256');

    harness.layout.dispose();
    harness.initialize();
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(separator.getAttribute('aria-valuenow')).toBe('272');
  });

  it('resizes chat and session columns without changing the total view width', () => {
    const harness = createLayoutHarness({ width: 800 });
    harness.initialize();

    fireEvent(harness.resizerEl, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500 }));
    const layoutReads = vi.mocked(harness.containerEl.getBoundingClientRect).mock.calls.length;
    // Each move writes the width, so reading the container's layout per move would force a reflow every frame.
    fireEvent(document, new MouseEvent('pointermove', { clientX: 470 }));
    fireEvent(document, new MouseEvent('pointermove', { clientX: 150 }));
    expect(harness.resizerEl.getAttribute('aria-valuenow')).toBe('475');
    fireEvent(document, new MouseEvent('pointermove', { clientX: 450 }));
    expect(vi.mocked(harness.containerEl.getBoundingClientRect).mock.calls.length).toBe(layoutReads);

    expect(harness.containerEl.style.setProperty).toHaveBeenLastCalledWith(
      '--claudian-session-sidebar-width',
      '290px',
    );
    expect(harness.resizerEl.getAttribute('aria-valuenow')).toBe('290');
    expect(harness.containerEl.hasClass('claudian-resizing-session-sidebar')).toBe(true);

    fireEvent.pointerUp(document);
    expect(harness.containerEl.hasClass('claudian-resizing-session-sidebar')).toBe(false);
    fireEvent(document, new MouseEvent('pointermove', { clientX: 400 }));
    expect(harness.resizerEl.getAttribute('aria-valuenow')).toBe('290');
  });

  it.each([true, false])('clamps a drag to a container that narrowed while it was held (moved first: %s)', movedFirst => {
    const harness = createLayoutHarness({ width: 800 });
    const observer = observeWidths(harness);

    fireEvent(harness.resizerEl, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500 }));
    if (movedFirst) fireEvent(document, new MouseEvent('pointermove', { clientX: 150 }));

    harness.setWidth(700);
    observer.resize(700);
    fireEvent(document, new MouseEvent('pointermove', { clientX: 100 }));

    expect(harness.resizerEl.getAttribute('aria-valuenow')).toBe('375');
    expect(harness.resizerEl.getAttribute('aria-valuemax')).toBe('375');
  });

  it('uses the opposite drag direction when the session column is on the left', () => {
    const harness = createLayoutHarness({ settings: { dualPaneSide: 'left' }, width: 800 });
    harness.initialize();

    fireEvent(harness.resizerEl, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500 }));
    fireEvent(document, new MouseEvent('pointermove', { clientX: 550 }));

    expect(harness.containerEl.style.setProperty).toHaveBeenLastCalledWith(
      '--claudian-session-sidebar-width',
      '290px',
    );
  });

  it.each(['en', 'zh-CN'] as const)('clamps the session column through the %s separator', async locale => {
    setLocale('en');
    const englishName = t('chat.tabNavigation.resize');
    setLocale(locale);
    const name = t('chat.tabNavigation.resize');
    expect(name !== englishName).toBe(locale !== 'en');
    const harness = createLayoutHarness({ width: 700 });
    document.body.append(harness.containerEl);
    harness.containerEl.append(harness.resizerEl, harness.sidebarEl);
    harness.initialize();
    const separator = within(harness.containerEl).getByRole('separator', { name });
    expect(separator.getAttribute('aria-orientation')).toBe('vertical');
    expect(separator.getAttribute('tabindex')).toBe('0');
    const event = createEvent.keyDown(separator, { key: 'ArrowLeft' });
    const preventDefault = vi.spyOn(event, 'preventDefault');

    for (let step = 0; step < 20; step += 1) {
      fireEvent(separator, event);
    }

    expect(preventDefault).toHaveBeenCalled();
    expect(harness.containerEl.style.setProperty).toHaveBeenLastCalledWith(
      '--claudian-session-sidebar-width',
      '375px',
    );
    expect(separator.getAttribute('aria-valuemax')).toBe('375');
    expect(separator.getAttribute('aria-valuenow')).toBe('375');
    expect(await axe(harness.containerEl)).toHaveNoViolations();
  });

  it('ignores resize input while compact', () => {
    const harness = createLayoutHarness({ width: 400 });
    harness.initialize();
    const event = createEvent.keyDown(harness.resizerEl, { key: 'ArrowLeft' });
    const preventDefault = vi.spyOn(event, 'preventDefault');

    fireEvent(harness.resizerEl, event);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(harness.containerEl.style.setProperty).not.toHaveBeenCalled();
  });
});

describe('hidden session sidebar', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function createHiddenHarness(settings: DualPaneLayoutSettings = {}) {
    const harness = createLayoutHarness({ settings, width: 900 });
    const { containerEl, edgeEl, layout, resizerEl, sidebarEl } = harness;
    document.body.append(containerEl);
    const chatInput = containerEl.createEl('input', { attr: { 'aria-label': 'Message' } });
    containerEl.append(resizerEl, edgeEl, sidebarEl);
    const newControl = document.createElement('button');
    newControl.textContent = 'New';
    sidebarEl.prepend(newControl);
    edgeEl.getBoundingClientRect = () => (
      settings.dualPaneSide === 'left' ? new DOMRect(0, 0, 12, 600) : new DOMRect(888, 0, 12, 600)
    );
    harness.initialize();
    layout.setSidebarHidden(true);
    // The pointer that hid the sidebar moves on to the chat.
    fireEvent(document, new MouseEvent('pointermove', { clientX: 450 }));
    const button = (name: string) => within(containerEl).getByRole('button', { name });
    return { ...harness, button, chatInput, newControl };
  }

  it('hides and pins from one button without leaving the wide layout, at the width it had', () => {
    const harness = createHiddenHarness();
    const { button, hooks, layout, resizerEl } = harness;
    layout.setSidebarHidden(false);
    fireEvent.keyDown(resizerEl, { key: 'ArrowLeft' });

    fireEvent.click(button('Hide sidebar'));
    expect(layout.isWide).toBe(true);
    expect(layout.isSidebarShown).toBe(false);
    expect(hooks.onSidebarHiddenChanged).toHaveBeenLastCalledWith(true);
    expect(hooks.releaseViewerSlot).not.toHaveBeenCalled();

    // The hidden sidebar takes its button with it, so the way back is through the edge.
    fireEvent.click(button('Show sessions'));
    expect(button('Show sessions').getAttribute('aria-expanded')).toBe('true');
    hooks.renderSidebar.mockClear();
    fireEvent.click(button('Pin sidebar'));
    expect(button('Show sessions').getAttribute('aria-expanded')).toBe('false');
    expect(layout.isSidebarShown).toBe(true);
    expect(hooks.renderSidebar).toHaveBeenCalledOnce();
    expect(hooks.onSidebarHiddenChanged).toHaveBeenLastCalledWith(false);
    expect(resizerEl.getAttribute('aria-valuenow')).toBe('256');
  });

  it.each([false, true])('returns to the chosen width once it fits again after a narrower view (hidden: %s)', hidden => {
    const harness = createHiddenHarness();
    const { layout, resizerEl } = harness;
    layout.setSidebarHidden(false);
    for (let step = 0; step < 10; step += 1) fireEvent.keyDown(resizerEl, { key: 'ArrowLeft' });
    expect(resizerEl.getAttribute('aria-valuenow')).toBe('400');
    layout.setSidebarHidden(hidden);

    harness.setWidth(640);
    layout.refresh();
    expect(resizerEl.getAttribute('aria-valuenow')).toBe('315');
    harness.setWidth(900);
    layout.refresh();
    layout.setSidebarHidden(false);
    expect(resizerEl.getAttribute('aria-valuenow')).toBe('400');
  });

  it('resizes from the width on screen, not a wider choice that does not fit', () => {
    const harness = createHiddenHarness();
    const { layout, resizerEl } = harness;
    layout.setSidebarHidden(false);
    for (let step = 0; step < 10; step += 1) fireEvent.keyDown(resizerEl, { key: 'ArrowLeft' });
    harness.setWidth(640);
    layout.refresh();

    fireEvent.keyDown(resizerEl, { key: 'ArrowRight' });

    expect(resizerEl.getAttribute('aria-valuenow')).toBe('299');
  });

  it('opens a restored hidden sidebar on the first hover, without saving it again', () => {
    const harness = createLayoutHarness({ width: 900 });
    harness.initialize();
    harness.layout.restoreHiddenSidebar();

    fireEvent.pointerEnter(harness.edgeEl);
    vi.runAllTimers();

    expect(harness.layout.isSidebarShown).toBe(true);
    expect(harness.hooks.onSidebarHiddenChanged).not.toHaveBeenCalled();
  });

  it('stays closed after Escape while the pointer is still at the edge', () => {
    const { edgeEl, layout } = createHiddenHarness();
    fireEvent.pointerEnter(edgeEl);
    vi.runAllTimers();
    expect(layout.handleEscape()).toBe(true);

    // The closing sidebar uncovers the edge under the pointer.
    fireEvent.pointerEnter(edgeEl);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(false);

    fireEvent(document, new MouseEvent('pointermove', { clientX: 450 }));
    fireEvent.pointerEnter(edgeEl);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(true);
  });

  it('opens over the chat after the pointer rests on the edge and closes after it leaves', () => {
    const { edgeEl, hooks, layout, sidebarEl } = createHiddenHarness();
    hooks.renderSidebar.mockClear();

    fireEvent.pointerEnter(edgeEl);
    fireEvent.pointerLeave(edgeEl);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(false);

    fireEvent.pointerEnter(edgeEl);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(true);
    expect(hooks.renderSidebar).toHaveBeenCalledOnce();

    fireEvent.pointerLeave(edgeEl);
    fireEvent.pointerEnter(sidebarEl);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(true);

    fireEvent.pointerLeave(sidebarEl);
    expect(layout.isSidebarShown).toBe(true);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(false);
  });

  it('ignores the edge while a mouse button is held, as when selecting text or resizing panes', () => {
    const { edgeEl, layout } = createHiddenHarness();

    fireEvent(edgeEl, new MouseEvent('pointerenter', { buttons: 1 }));
    vi.runAllTimers();

    expect(layout.isSidebarShown).toBe(false);
  });

  it.each([['left', 40, 80], ['right', 860, 820]] as const)('needs the pointer to move away from the %s edge after hiding', (dualPaneSide, near, away) => {
    const { edgeEl, layout } = createHiddenHarness({ dualPaneSide });
    layout.setSidebarHidden(false);
    layout.setSidebarHidden(true);

    fireEvent(document, new MouseEvent('pointermove', { clientX: near }));
    fireEvent.pointerEnter(edgeEl);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(false);

    fireEvent(document, new MouseEvent('pointermove', { clientX: away }));
    fireEvent.pointerEnter(edgeEl);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(true);
  });

  it('stays open while a menu or drag is in progress, then closes', () => {
    const { edgeEl, hooks, layout, sidebarEl } = createHiddenHarness();
    fireEvent.pointerEnter(edgeEl);
    vi.runAllTimers();
    const menu = document.body.createDiv({ cls: 'menu' });
    fireEvent.pointerLeave(sidebarEl);
    fireEvent.pointerDown(menu);
    vi.advanceTimersByTime(2_000);
    expect(layout.isSidebarShown).toBe(true);

    menu.remove();
    hooks.isSidebarDragging.mockReturnValue(true);
    vi.advanceTimersByTime(2_000);
    expect(layout.isSidebarShown).toBe(true);

    hooks.isSidebarDragging.mockReturnValue(false);
    vi.runAllTimers();
    expect(layout.isSidebarShown).toBe(false);
  });

  it('opens from the keyboard into the sidebar and returns focus on Escape', async () => {
    const { button, layout, newControl, sidebarEl } = createHiddenHarness();
    const edge = button('Show sessions');
    expect(edge.getAttribute('aria-expanded')).toBe('false');
    expect(layout.handleEscape()).toBe(false);

    edge.focus();
    fireEvent.click(edge);
    expect(layout.isSidebarShown).toBe(true);
    expect(edge.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(newControl);
    vi.useRealTimers();
    expect(await axe(edge)).toHaveNoViolations();
    expect(await axe(sidebarEl)).toHaveNoViolations();

    expect(layout.handleEscape()).toBe(true);
    expect(layout.isSidebarShown).toBe(false);
    expect(document.activeElement).toBe(edge);
  });

  it('closes when the user presses in the chat, without waiting', () => {
    const { button, chatInput, layout } = createHiddenHarness();
    fireEvent.click(button('Show sessions'));

    fireEvent.pointerDown(chatInput);

    expect(layout.isSidebarShown).toBe(false);
  });

  it('follows the view into another window', () => {
    const { button, containerEl, layout } = createHiddenHarness();
    fireEvent.click(button('Show sessions'));
    const frame = document.body.createEl('iframe');
    const popout = frame.contentDocument!;
    popout.body.append(containerEl);
    startNodeInsertAnimations(containerEl);

    fireEvent.pointerDown(document.body);
    expect(layout.isSidebarShown).toBe(true);
    fireEvent.pointerDown(popout.body);
    expect(layout.isSidebarShown).toBe(false);
  });

  it('stays hidden across a narrow layout and drops the popup on the way', async () => {
    const harness = createHiddenHarness();
    const { button, layout } = harness;
    fireEvent.click(button('Show sessions'));

    harness.setWidth(400);
    layout.refresh();
    await vi.waitFor(() => expect(layout.isWide).toBe(false));
    harness.setWidth(900);
    layout.refresh();

    expect(layout.isWide).toBe(true);
    expect(layout.isSidebarHidden).toBe(true);
    expect(layout.isSidebarShown).toBe(false);
  });

  it('names the status of the sessions it hides', () => {
    const { button, hooks, layout } = createHiddenHarness();
    hooks.getHiddenStatus.mockReturnValue('action-required');
    layout.refreshHiddenStatus();
    expect(button('Show sessions, needs your input')).toBeDefined();

    hooks.getHiddenStatus.mockReturnValue(null);
    layout.refreshHiddenStatus();
    expect(button('Show sessions')).toBeDefined();
  });
});

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); setLocale('en'); });
