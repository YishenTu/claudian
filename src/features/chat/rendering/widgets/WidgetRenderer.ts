import { loadWidgetLibrary, widgetLibraryNames } from 'claudian:widget-libraries';
import type { Component } from 'obsidian';
import { setIcon } from 'obsidian';

import {
  type DisplayOnlyCodeFence,
  highlightCode,
  type RestoredCodeFence,
} from '@/features/chat/rendering/markdown/DisplayOnlyCodeFences';
import { buildWidgetShell, WIDGET_FRAME_SANDBOX } from '@/features/chat/rendering/widgets/widgetDocument';
import type { HostedWidget, WidgetFrameHost } from '@/features/chat/rendering/widgets/WidgetFrameHost';
import { decodeWidgetFrameMessage, widgetContentMessage } from '@/features/chat/rendering/widgets/widgetProtocol';
import type { WidgetTheme } from '@/features/chat/rendering/widgets/WidgetTheme';
import { t } from '@/i18n/i18n';

export { widgetLibraryNames as WIDGET_LIBRARIES };

/** Fence language for model-written widgets; namespaced so it never matches a user's own code block processor. */
export const WIDGET_FENCE_LANGUAGE = 'claudian-widget';

export function isWidgetFence(fence: DisplayOnlyCodeFence): boolean {
  return fence.originalLanguage.toLowerCase() === WIDGET_FENCE_LANGUAGE;
}

/** An attribute of a widget fence's info string, quoted or bare. */
function widgetAttribute(attributes: string, name: string): string | undefined {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)'|(\\S+))`));
  return (match?.[1] ?? match?.[2] ?? match?.[3])?.trim() || undefined;
}

/** The declared libraries this build embeds, in declaration order; unknown names are ignored. */
function widgetLibraries(attributes: string): string[] {
  const declared = (widgetAttribute(attributes, 'libs') ?? '').split(',').map(name => name.trim().toLowerCase());
  return widgetLibraryNames.filter(name => declared.includes(name));
}

/** A widget fence at the start of a text: its opener line, its body so far, and where it ends. */
export interface WidgetFenceBlock {
  opener: string;
  body: string;
  closed: boolean;
  /** The offset after the closing fence and any complete blank lines, or the text's length while the fence is open. */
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
  // Keep blank lines with this fence, preserving indentation of the next block.
  const separator = source.slice(closerEnd).match(/^(?:[ \t]*\r?\n)*/)?.[0] ?? '';
  return {
    opener,
    body: rest.slice(0, closing.index).replace(/\r?\n$/, ''),
    closed: true,
    end: closerEnd + separator.length,
  };
}

/** The widget fence that is all of `source` but trailing whitespace, or null. */
export function readWholeWidgetFence(source: string): WidgetFenceBlock | null {
  const fence = readWidgetFenceBlock(source, { complete: false });
  return fence && !source.slice(fence.end).trim() ? fence : null;
}

/** A mounted widget whose body can still grow while its fence streams. */
export interface LiveWidget {
  update(body: string, closed: boolean): boolean;
}

/**
 * Replaces widget fences with sandboxed widgets, keeping each code block as the widget's source view.
 * Closed fences always render; an open one renders only as `live`, the reading of the streaming block that is
 * exactly this fence, and the returned handle keeps it current. `host`, asked for only once a widget mounts,
 * runs each widget while it is wanted; releasing `scope` removes it there.
 */
export function renderWidgets(
  restored: readonly RestoredCodeFence[],
  scope: Component,
  host: () => WidgetFrameHost,
  live: WidgetFenceBlock | null,
): LiveWidget | undefined {
  for (const { fence, code } of restored) {
    if ((!fence.closed && !live) || !isWidgetFence(fence)) continue;
    const wrapper = code.closest<HTMLElement>('.claudian-code-wrapper');
    if (!wrapper) continue;
    // A live fence's own reading decides its body and whether it closed; the host's may already see a closer.
    const widget = new WidgetFrame(wrapper, code, {
      body: live?.body ?? code.textContent ?? '',
      closed: live?.closed ?? fence.closed,
      title: widgetAttribute(fence.attributes, 'title') ?? t('chat.widget.frameTitle'),
      libraries: widgetLibraries(fence.attributes),
    });
    const owner = host();
    owner.add(widget);
    scope.register(() => owner.remove(widget));
    if (live) return widget;
  }
}

// Runtime readiness is independent of whether the Markdown fence has closed.
type WidgetPhase = 'dormant' | 'booting' | 'ready';

class WidgetFrame implements LiveWidget, HostedWidget {
  readonly container: HTMLElement;
  #frame: HTMLIFrameElement;
  readonly #source: HTMLElement;
  readonly #notice: HTMLElement;
  readonly #toggle: HTMLButtonElement;
  readonly #code: HTMLElement;
  readonly #title: string;
  readonly #libraries: readonly string[];
  /** The fence's text so far, an input owned by the Markdown renderer; varies independently of `#phase`. */
  #body: string;
  #closed: boolean;
  #phase: WidgetPhase = 'dormant';

  constructor(
    wrapper: HTMLElement,
    code: HTMLElement,
    options: { body: string; closed: boolean; title: string; libraries: string[] },
  ) {
    this.#code = code;
    if (code.textContent !== options.body) code.setText(options.body);
    this.#body = options.body;
    this.#closed = options.closed;
    this.#title = options.title;
    this.#libraries = options.libraries;
    this.container = (wrapper.ownerDocument.win as Window & { createDiv: typeof createDiv }).createDiv();

    const toggle = this.#toggle = this.container.createEl('button', {
      cls: 'claudian-widget-toggle',
      attr: { type: 'button', 'aria-label': t('chat.widget.showSource'), 'aria-pressed': 'false' },
    });
    setIcon(toggle, 'code-2');
    this.#frame = this.#createFrame();
    this.#notice = this.container.createDiv({ cls: 'claudian-widget-error' });
    const source = this.#source = this.container.createDiv({ cls: 'claudian-widget-source' });
    wrapper.before(this.container);
    source.appendChild(wrapper);

    toggle.addEventListener('click', () => {
      const showSource = source.hidden;
      source.hidden = !showSource;
      this.#frame.hidden = showSource;
      toggle.setAttribute('aria-pressed', String(showSource));
    });
  }

  /** Keep the code block and its copy control in place even when widgets are disabled. */
  setEnabled(enabled: boolean): void {
    this.container.toggleClass('claudian-widget', enabled);
    this.#source.hidden = enabled;
    if (!enabled) {
      this.suspend();
      this.container.removeAttribute('aria-busy');
      this.container.replaceChildren(this.#source);
      return;
    }
    this.#frame.hidden = false;
    this.#notice.hidden = true;
    this.#toggle.setAttribute('aria-pressed', 'false');
    if (!this.#frame.parentElement) this.container.prepend(this.#toggle, this.#frame, this.#notice);
    if (!this.#closed) {
      this.container.setAttribute('aria-busy', 'true');
      this.container.createSpan({ cls: 'claudian-widget-generating', text: t('chat.widget.generating') });
      this.#frame.setCssProps({ '--claudian-widget-height': '0px' });
    }
  }

  get running(): boolean {
    return this.#phase !== 'dormant';
  }

  update(body: string, closed: boolean): boolean {
    if (body === this.#body && closed === this.#closed) return true;
    // A corrected snapshot needs a fresh runtime once the previous scripts have run.
    if (this.#closed) return false;
    this.#body = body;
    this.#closed = closed;
    // The source view and its copy control show the fence as it is now.
    this.#code.setText(body);
    if (closed) {
      this.container.querySelector('.claudian-widget-generating')?.remove();
      this.container.removeAttribute('aria-busy');
      void highlightCode(this.#code);
    }
    // A booting runtime gets the body when it reports ready, and a dormant frame when it boots.
    if (this.#phase === 'ready') this.#deliver();
    return true;
  }

  boot(theme: WidgetTheme): void {
    if (this.#phase === 'dormant') this.#load(theme);
  }

  retheme(theme: WidgetTheme): void {
    if (this.#phase === 'dormant') return;
    this.suspend();
    this.#load(theme);
  }

  /**
   * Unloads the frame's documents by replacing its element with an empty one of the same height and visibility, so
   * the transcript does not move. Every load then starts on a fresh element: in Chromium, a loaded frame whose
   * element later changes scheme keeps an opaque backdrop.
   */
  suspend(): void {
    if (this.#phase === 'dormant') return;
    const previous = this.#frame;
    // A reader working in the widget keeps their place at its toggle rather than losing focus to the page.
    const focused = previous.ownerDocument.activeElement === previous;
    this.#frame = this.#createFrame();
    this.#frame.hidden = previous.hidden;
    const height = previous.style.getPropertyValue('--claudian-widget-height');
    if (height) this.#frame.setCssProps({ '--claudian-widget-height': height });
    previous.replaceWith(this.#frame);
    if (focused) this.#toggle.focus({ preventScroll: true });
    this.#phase = 'dormant';
  }

  receives(source: MessageEventSource | null): boolean {
    // Only the outer frame speaks for the widget; its origin is opaque, so identity is the window itself.
    return source !== null && source === this.#frame.contentWindow;
  }

  receive(data: unknown): void {
    // An unloaded document's messages may still be queued.
    if (this.#phase === 'dormant') return;
    const message = decodeWidgetFrameMessage(data);
    switch (message?.type) {
      case 'ready':
        // A frame reloads when the transcript moves it; each fresh runtime gets the body again.
        this.#phase = 'ready';
        this.#notice.hidden = true;
        this.#deliver();
        break;
      case 'height':
        this.#frame.setCssProps({ '--claudian-widget-height': `${message.value}px` });
        break;
      case 'error':
        this.#notice.setText(t('chat.widget.scriptError', { message: message.message }));
        this.#notice.hidden = false;
        break;
    }
  }

  #createFrame(): HTMLIFrameElement {
    return this.container.createEl('iframe', {
      cls: 'claudian-widget-frame',
      attr: { sandbox: WIDGET_FRAME_SANDBOX, title: this.#title },
    });
  }

  #load(theme: WidgetTheme): void {
    // The element's scheme must match its documents', or the frame paints an opaque backdrop.
    this.#frame.addClass(`claudian-widget-frame--${theme.colorScheme}`);
    this.#frame.srcdoc = buildWidgetShell({ title: this.#title, theme });
    this.#phase = 'booting';
  }

  /** Sends the runtime the current body: a preview while the fence streams, then the final body once. */
  #deliver(): void {
    const frameWindow = this.#frame.contentWindow;
    if (!frameWindow) return;
    // Library sources decompress on first use and are cached for every later widget.
    const libraries = this.#closed ? this.#libraries.map(loadWidgetLibrary) : [];
    frameWindow.postMessage(widgetContentMessage(this.#body, libraries, this.#closed), '*');
  }
}
