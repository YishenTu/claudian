import { loadWidgetLibrary, widgetLibraryNames } from 'claudian:widget-libraries';
import type { Component } from 'obsidian';
import { setIcon } from 'obsidian';

import {
  type DisplayOnlyCodeFence,
  highlightCode,
  type RestoredCodeFence,
} from '@/features/chat/rendering/markdown/DisplayOnlyCodeFences';
import { buildWidgetShell, WIDGET_FRAME_SANDBOX } from '@/features/chat/rendering/widgets/widgetDocument';
import { decodeWidgetFrameMessage, widgetContentMessage } from '@/features/chat/rendering/widgets/widgetProtocol';
import { readWidgetTheme, type WidgetTheme } from '@/features/chat/rendering/widgets/WidgetTheme';
import { t } from '@/i18n/i18n';

/** Fence language for model-written widgets; namespaced so it never matches a user's own code block processor. */
export const WIDGET_FENCE_LANGUAGE = 'claudian-widget';

export function isWidgetFence(fence: DisplayOnlyCodeFence): boolean {
  return fence.originalLanguage.toLowerCase() === WIDGET_FENCE_LANGUAGE;
}


/** Libraries a widget may declare with `libs="…"`: those the build embeds, never fetched. */
export const WIDGET_LIBRARIES: readonly string[] = widgetLibraryNames;

/** An attribute of a widget fence's info string, quoted or bare. */
function widgetAttribute(attributes: string, name: string): string | undefined {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)'|(\\S+))`));
  return (match?.[1] ?? match?.[2] ?? match?.[3])?.trim() || undefined;
}

/** The declared libraries this build embeds, in declaration order; unknown names are ignored. */
function widgetLibraries(attributes: string): string[] {
  const declared = (widgetAttribute(attributes, 'libs') ?? '').split(',').map(name => name.trim().toLowerCase());
  return WIDGET_LIBRARIES.filter(name => declared.includes(name));
}

/** A widget fence at the start of a text: its opener line, its body so far, and where it ends. */
export interface WidgetFenceBlock {
  opener: string;
  body: string;
  closed: boolean;
  /** The offset after the closing fence's line, or the text's length while the fence is open. */
  end: number;
}

/**
 * Reads a top-level widget fence that opens `source` with a complete opener line, or null; while text is still
 * arriving (`complete: false`) a closer counts only once its line ends. Streaming uses it to
 * keep a live widget current, so the body it returns matches the code text the host renders for the fence.
 */
export function readWidgetFenceBlock(source: string, { complete = true } = {}): WidgetFenceBlock | null {
  const opening = source.match(/^(`{3,}|~{3,})[ \t]*claudian-widget(?=[ \t\r\n])[^\n]*\n/i);
  if (!opening) return null;
  const [line, marker] = opening;
  // A backtick fence's info string cannot hold a backtick; such a line opens no fence.
  if (marker[0] === '`' && line.slice(marker.length).includes('`')) return null;
  const opener = line.replace(/\r?\n$/, '');
  const rest = source.slice(line.length);
  const closing = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*\\r?$`, 'm').exec(rest);
  const closerEnd = closing ? line.length + closing.index + closing[0].length : -1;
  // While text is still arriving, a closer whose line has not ended may yet grow into body text, as `~~~js`.
  if (!closing || (!complete && closerEnd === source.length)) return { opener, body: rest, closed: false, end: source.length };
  return {
    opener,
    body: rest.slice(0, closing.index).replace(/\r?\n$/, ''),
    closed: true,
    end: source[closerEnd] === '\n' ? closerEnd + 1 : closerEnd,
  };
}

/** The widget fence that is all of `source` but trailing whitespace, or null. */
export function readWholeWidgetFence(source: string, options: { complete?: boolean } = {}): WidgetFenceBlock | null {
  const fence = readWidgetFenceBlock(source, options);
  return fence && !source.slice(fence.end).trim() ? fence : null;
}

/** A mounted widget whose body can still grow while its fence streams. */
export interface LiveWidget {
  update(body: string, closed: boolean): void;
}

/**
 * Replaces widget fences with sandboxed widgets, keeping each code block as the widget's source view.
 * Closed fences always render; an open one renders only as `live`, the reading of the streaming block that is
 * exactly this fence, and the returned handles keep it current. Every widget's message listener belongs
 * to `scope`, so releasing the render stops it.
 */
export function renderWidgets(
  restored: readonly RestoredCodeFence[],
  scope: Component,
  themeSource: HTMLElement,
  options: { live?: WidgetFenceBlock } = {},
): LiveWidget[] {
  const { live } = options;
  const widgets = restored.filter(({ fence }) => (fence.closed || live !== undefined) && isWidgetFence(fence));
  if (widgets.length === 0) return [];
  const theme = readWidgetTheme(themeSource);
  const mounted: LiveWidget[] = [];
  for (const { fence, code } of widgets) {
    const wrapper = code.closest<HTMLElement>('.claudian-code-wrapper');
    if (!wrapper) continue;
    // A live fence's own reading decides its body and whether it closed; the host's may already see a closer.
    mounted.push(new WidgetFrame(wrapper, code, {
      body: live?.body ?? code.textContent ?? '',
      closed: live?.closed ?? fence.closed,
      title: widgetAttribute(fence.attributes, 'title') ?? t('chat.widget.frameTitle'),
      libraries: widgetLibraries(fence.attributes),
      theme,
    }, scope));
  }
  return mounted;
}

class WidgetFrame implements LiveWidget {
  readonly #frame: HTMLIFrameElement;
  readonly #code: HTMLElement;
  readonly #libraries: readonly string[];
  /** The fence's text so far, an input owned by the Markdown renderer; varies independently of `#runtime`. */
  #body: string;
  #closed: boolean;
  /**
   * What the current frame runtime has: nothing yet, a preview of the streaming body, or the final body
   * with its scripts run. A frame that reloads boots a fresh runtime and starts over at `booting`.
   */
  #runtime: 'booting' | 'preview' | 'final' = 'booting';

  constructor(
    wrapper: HTMLElement,
    code: HTMLElement,
    options: { body: string; closed: boolean; title: string; libraries: string[]; theme: WidgetTheme },
    scope: Component,
  ) {
    this.#code = code;
    if (code.textContent !== options.body) code.setText(options.body);
    this.#body = options.body;
    this.#closed = options.closed;
    this.#libraries = options.libraries;
    const { title, theme } = options;
    const widget = (wrapper.ownerDocument.win as Window & { createDiv: typeof createDiv }).createDiv({ cls: 'claudian-widget' });
    wrapper.before(widget);

    const toggle = widget.createEl('button', {
      cls: 'claudian-widget-toggle',
      attr: { type: 'button', 'aria-label': t('chat.widget.showSource'), 'aria-pressed': 'false' },
    });
    setIcon(toggle, 'code-2');
    // The element's scheme is fixed with its documents', so a later theme switch cannot make them differ.
    this.#frame = widget.createEl('iframe', {
      cls: ['claudian-widget-frame', `claudian-widget-frame--${theme.colorScheme}`],
      attr: { sandbox: WIDGET_FRAME_SANDBOX, title },
    });
    this.#frame.srcdoc = buildWidgetShell({ title, theme });
    const notice = widget.createDiv({ cls: 'claudian-widget-error' });
    notice.hidden = true;
    const source = widget.createDiv({ cls: 'claudian-widget-source' });
    source.hidden = true;
    source.appendChild(wrapper);

    toggle.addEventListener('click', () => {
      const showSource = source.hidden;
      source.hidden = !showSource;
      this.#frame.hidden = showSource;
      toggle.setAttribute('aria-pressed', String(showSource));
    });

    const ownerWindow = wrapper.ownerDocument.defaultView;
    if (!ownerWindow) return;
    scope.registerDomEvent(ownerWindow, 'message', event => {
      // Only the outer frame speaks for the widget; its origin is opaque, so identity is the window itself.
      const frameWindow = this.#frame.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      const message = decodeWidgetFrameMessage(event.data);
      switch (message?.type) {
        case 'ready':
          // A frame reloads when the transcript moves it; each fresh runtime gets the body again.
          this.#runtime = 'booting';
          notice.hidden = true;
          this.#deliver();
          break;
        case 'height':
          this.#frame.setCssProps({ '--claudian-widget-height': `${message.value}px` });
          break;
        case 'error':
          notice.setText(t('chat.widget.scriptError', { message: message.message }));
          notice.hidden = false;
          break;
      }
    });
  }

  update(body: string, closed: boolean): void {
    if (this.#closed || (body === this.#body && closed === this.#closed)) return;
    this.#body = body;
    this.#closed = closed;
    // The source view and its copy control show the fence as it is now.
    this.#code.setText(body);
    if (closed) void highlightCode(this.#code);
    if (this.#runtime !== 'booting') this.#deliver();
  }

  /** Sends the runtime the current body: a preview while the fence streams, then the final body once. */
  #deliver(): void {
    const frameWindow = this.#frame.contentWindow;
    if (!frameWindow || this.#runtime === 'final') return;
    // Library sources decompress on first use and are cached for every later widget.
    const libraries = this.#closed ? this.#libraries.map(loadWidgetLibrary) : [];
    frameWindow.postMessage(widgetContentMessage(this.#body, libraries, this.#closed), '*');
    this.#runtime = this.#closed ? 'final' : 'preview';
  }
}
