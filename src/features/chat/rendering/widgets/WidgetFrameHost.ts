import type { App } from 'obsidian';
import { Component } from 'obsidian';

import { readWidgetTheme, type WidgetTheme } from '@/features/chat/rendering/widgets/WidgetTheme';
import { bindToOwnerDocument, CHAT_FONT_SCALE_CHANGE } from '@/features/chat/utils/ownerDocument';

/**
 * Widgets kept running per transcript; beyond it the least recently seen off-screen ones are unloaded, while visible
 * widgets always run. Chosen, not measured: a few charts scrolled past stay instant to scroll back to.
 */
export const LIVE_WIDGET_CAP = 8;

/** A widget the host keeps: loaded when seen, unloaded when the cap needs room, reloaded when the theme changes. */
export interface HostedWidget {
  /** The element whose visibility decides when the widget runs, shown even while its source is. */
  readonly container: HTMLElement;
  readonly running: boolean;
  receives(source: MessageEventSource | null): boolean;
  receive(data: unknown): void;
  boot(theme: WidgetTheme): void;
  suspend(): void;
  retheme(theme: WidgetTheme): void;
}

/**
 * Owns every widget one Markdown renderer mounted: the one `message` listener, viewport observation, the running
 * widget cap, and the theme they boot with. Both listener and observer follow the transcript into another window.
 */
export class WidgetFrameHost extends Component {
  readonly #widgets = new Map<Element, HostedWidget>();
  /** When each widget was last in the viewport, by a counter; currently visible ones are in `#visible`. */
  readonly #seen = new Map<HostedWidget, number>();
  readonly #visible = new Set<HostedWidget>();
  #clock = 0;
  #observer: IntersectionObserver | null = null;
  /** The theme of the last boot or change; null until a widget needs one. */
  #theme: WidgetTheme | null = null;

  constructor(private readonly app: App, private readonly rootEl: HTMLElement) {
    super();
  }

  onload(): void {
    this.register(bindToOwnerDocument(this.rootEl, doc => this.#bind(doc)));
    this.registerEvent(this.app.workspace.on('css-change', () => this.#refreshTheme()));
  }

  add(widget: HostedWidget): void {
    this.#widgets.set(widget.container, widget);
    // Without viewport observation every widget runs, uncapped.
    if (this.#observer) this.#observer.observe(widget.container);
    else widget.boot(this.#currentTheme(widget));
  }

  remove(widget: HostedWidget): void {
    this.#widgets.delete(widget.container);
    this.#seen.delete(widget);
    this.#visible.delete(widget);
    this.#observer?.unobserve(widget.container);
  }

  #bind(doc: Document): () => void {
    const win = doc.defaultView;
    if (!win) return () => undefined;
    const onMessage = (event: MessageEvent) => {
      for (const widget of this.#widgets.values()) {
        if (widget.receives(event.source)) {
          widget.receive(event.data);
          return;
        }
      }
    };
    win.addEventListener('message', onMessage);
    const onFontScaleChange = () => this.#refreshTheme();
    doc.addEventListener(CHAT_FONT_SCALE_CHANGE, onFontScaleChange);
    // A widget's viewport is its window's, so a moved transcript is observed again from scratch.
    this.#visible.clear();
    this.#observer = win.IntersectionObserver
      ? new win.IntersectionObserver(entries => this.#onIntersection(entries))
      : null;
    for (const container of this.#widgets.keys()) this.#observer?.observe(container);
    // Another window can resolve another theme; on first binding no widget has one yet.
    this.#refreshTheme();
    return () => {
      win.removeEventListener('message', onMessage);
      doc.removeEventListener(CHAT_FONT_SCALE_CHANGE, onFontScaleChange);
      this.#observer?.disconnect();
      this.#observer = null;
    };
  }

  #onIntersection(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const widget = this.#widgets.get(entry.target);
      if (!widget) continue;
      if (entry.isIntersecting) {
        this.#visible.add(widget);
        this.#seen.set(widget, ++this.#clock);
        widget.boot(this.#currentTheme(widget));
      } else if (this.#visible.delete(widget)) {
        // Last seen as it leaves: scrolling back up, the widget that left first is the one seen longest ago.
        this.#seen.set(widget, ++this.#clock);
      }
    }
    const running = [...this.#widgets.values()].filter(widget => widget.running);
    let excess = running.length - LIVE_WIDGET_CAP;
    const hidden = running
      .filter(widget => !this.#visible.has(widget))
      .sort((a, b) => (this.#seen.get(a) ?? 0) - (this.#seen.get(b) ?? 0));
    for (const widget of hidden) {
      if (excess-- <= 0) break;
      widget.suspend();
    }
  }

  #currentTheme(widget: HostedWidget): WidgetTheme {
    // Reply text inherits the chat scale at the message content, below the transcript root.
    return this.#theme ??= readWidgetTheme(widget.container.closest<HTMLElement>('.claudian-message-content') ?? this.rootEl);
  }

  /** Reload running widgets only when their colors or typography actually changed. */
  #refreshTheme(): void {
    const previous = this.#theme;
    if (!previous) return;
    this.#theme = null;
    const first = this.#widgets.values().next().value;
    if (!first) return;
    const theme = this.#currentTheme(first);
    if (theme.colorScheme === previous.colorScheme && theme.css === previous.css) return;
    for (const widget of this.#widgets.values()) widget.retheme(theme);
  }
}
