import type { App, Events, TFile } from 'obsidian';
import { base64ToArrayBuffer, Component, normalizePath } from 'obsidian';

import { readWidgetTheme, type WidgetTheme } from '@/features/chat/rendering/widgets/WidgetTheme';
import { bindToOwnerDocument, CHAT_FONT_SCALE_CHANGE } from '@/features/chat/utils/ownerDocument';

/**
 * Widgets kept running per transcript; beyond it the least recently seen off-screen ones are unloaded, while visible
 * widgets always run. Chosen, not measured: a few charts scrolled past stay instant to scroll back to.
 */
export const LIVE_WIDGET_CAP = 8;
export const WIDGET_SETTING_CHANGE = 'claudian:widget-setting-change';

/** A widget the host keeps: loaded when seen, unloaded when the cap needs room, reloaded when the theme changes. */
export interface HostedWidget {
  /** The element whose visibility decides when the widget runs, shown even while its source is. */
  readonly container: HTMLElement;
  readonly running: boolean;
  setEnabled(enabled: boolean): void;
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
  /** Insertion order is exit order. Re-entering the viewport withdraws a frame from eviction. */
  readonly #offscreen = new Set<HostedWidget>();
  #observer: IntersectionObserver | null = null;
  /** The theme of the last boot or change; null until a widget needs one. */
  #theme: WidgetTheme | null = null;

  constructor(
    private readonly app: App,
    private readonly rootEl: HTMLElement,
    private readonly enabled: () => boolean,
    readonly insertResult?: (text: string) => void,
  ) {
    super();
  }

  /** The host chooses both paths. Keep the model's title and result out of active Markdown. */
  async saveResult(title: string, text: string, png?: string): Promise<string> {
    const { fileManager, vault, workspace } = this.app;
    const folder = fileManager.getNewFileParent(workspace.getActiveFile()?.path ?? '');
    const heading = Array.from(title.normalize().replace(/[^\p{L}\p{M}\p{N} -]+/gu, ' ').replace(/ +/g, ' '))
      .slice(0, 48).join('').trim() || 'Claudian';
    const date = new Date().toISOString().replace('T', ' ').replace(/:/g, '-').replace('Z', ' UTC');
    const name = heading + ' ' + date;
    const path = normalizePath(folder.path + '/' + name + '.md');
    const content = text.split(/\r\n?|\n/).map(line => '    ' + line).join('\n');
    let attachment: TFile | undefined;
    try {
      let image = '';
      if (png) {
        const destination = await fileManager.getAvailablePathForAttachment(name + '.png', path);
        attachment = await vault.createBinary(destination, base64ToArrayBuffer(png.slice(png.indexOf(',') + 1)));
        const link = fileManager.generateMarkdownLink(attachment, path);
        image = (link.startsWith('!') ? link : '!' + link) + '\n\n';
      }
      const file = await vault.create(path, '# ' + heading + '\n\n' + image + content + '\n');
      return file.path;
    } catch (error) {
      if (attachment) await fileManager.trashFile(attachment);
      throw error;
    }
  }

  onload(): void {
    this.register(bindToOwnerDocument(this.rootEl, doc => this.#bind(doc)));
    const workspace: Events = this.app.workspace;
    this.registerEvent(workspace.on('css-change', () => this.#refreshTheme()));
    this.registerEvent(workspace.on(WIDGET_SETTING_CHANGE, () => {
      this.#observer?.disconnect();
      this.#offscreen.clear();
      for (const widget of this.#widgets.values()) this.#present(widget);
    }));
  }

  add(widget: HostedWidget): void {
    this.#widgets.set(widget.container, widget);
    this.#present(widget);
  }

  #present(widget: HostedWidget): void {
    const enabled = this.enabled();
    widget.setEnabled(enabled);
    if (!enabled) return;
    // Without viewport observation every widget runs, uncapped.
    if (this.#observer) this.#observer.observe(widget.container);
    else widget.boot(this.#currentTheme(widget));
  }

  restart(widget: HostedWidget): void {
    if (this.enabled()) widget.boot(this.#currentTheme(widget));
  }

  remove(widget: HostedWidget): void {
    this.#widgets.delete(widget.container);
    this.#offscreen.delete(widget);
    this.#observer?.unobserve(widget.container);
    widget.container.remove();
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
    this.#offscreen.clear();
    this.#observer = win.IntersectionObserver
      ? new win.IntersectionObserver(entries => this.#onIntersection(entries))
      : null;
    if (this.enabled()) for (const container of this.#widgets.keys()) this.#observer?.observe(container);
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
    if (!this.enabled()) return;
    for (const entry of entries) {
      const widget = this.#widgets.get(entry.target);
      if (!widget) continue;
      if (entry.isIntersecting) {
        this.#offscreen.delete(widget);
        widget.boot(this.#currentTheme(widget));
      } else if (widget.running) {
        this.#offscreen.add(widget);
      }
    }
    if (!this.#offscreen.size || this.#widgets.size <= LIVE_WIDGET_CAP) return;
    let running = 0;
    for (const widget of this.#widgets.values()) if (widget.running) running++;
    for (const widget of this.#offscreen) {
      if (running-- <= LIVE_WIDGET_CAP) break;
      this.#offscreen.delete(widget);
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
