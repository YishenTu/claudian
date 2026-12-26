import { loadWidgetLibrary, widgetLibraryNames } from 'claudian:widget-libraries';
import { type App, type Component, type MarkdownPostProcessorContext, MarkdownRenderChild } from 'obsidian';

import { enhanceRenderedCodeFence } from '@/features/chat/rendering/markdown/CopyableCodeFence';
import {
  type DisplayOnlyCodeFence,
  highlightCode,
  type RestoredCodeFence,
} from '@/features/chat/rendering/markdown/DisplayOnlyCodeFences';
import { WidgetActions } from '@/features/chat/rendering/widgets/WidgetActions';
import { buildWidgetShell, WIDGET_FRAME_SANDBOX } from '@/features/chat/rendering/widgets/widgetDocument';
import { type HostedWidget, WidgetFrameHost } from '@/features/chat/rendering/widgets/WidgetFrameHost';
import { decodeWidgetFrameMessage, widgetContentMessage, widgetExpandedMessage } from '@/features/chat/rendering/widgets/widgetProtocol';
import type { WidgetTheme } from '@/features/chat/rendering/widgets/WidgetTheme';
import { scheduleAnimationFrame, type ScheduledAnimationFrame } from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';

export { widgetLibraryNames as WIDGET_LIBRARIES };

/** Shared fence language for assistant replies and note embeds. */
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

function widgetMarkdown(attributes: string, body: string): string {
  // The source can contain Markdown examples, including a closing fence of its own.
  const marker = attributes.includes('`') ? '~' : '`';
  let fence = marker.repeat(3);
  while (body.includes(fence)) fence += marker;
  // Move the paste cursor past the closer so Live Preview renders the widget.
  return `${fence}${WIDGET_FENCE_LANGUAGE}${attributes ? ' ' + attributes : ''}\n${body}\n${fence}\n`;
}

/** A widget fence at the start of a text: its opener line, its body so far, and where it ends. */
export interface WidgetFenceBlock {
  opener: string;
  attributes: string;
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
  const opening = source.match(/^(`{3,}|~{3,})[ \t]*claudian-widget(?=[ \t\r\n])([^\n]*)\n/i);
  if (!opening) return null;
  const [line, marker] = opening;
  // A backtick fence's info string cannot hold a backtick; such a line opens no fence.
  if (marker[0] === '`' && line.slice(marker.length).includes('`')) return null;
  const opener = line.replace(/\r?\n$/, '');
  const attributes = opening[2].trim();
  const rest = source.slice(line.length);
  const closing = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*\\r?$`, 'm').exec(rest);
  const closerEnd = closing ? line.length + closing.index + closing[0].length : -1;
  // While text is still arriving, a closer whose line has not ended may yet grow into body text, as `~~~js`.
  if (!closing || (!complete && closerEnd === source.length)) return { opener, attributes, body: rest, closed: false, end: source.length };
  // Keep blank lines with this fence, preserving indentation of the next block.
  const separator = source.slice(closerEnd).match(/^(?:[ \t]*\r?\n)*/)?.[0] ?? '';
  return {
    opener,
    attributes,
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
    const widget = mountWidget(wrapper, code, host(), {
      surface: 'chat',
      body: live?.body ?? code.textContent ?? '',
      closed: live?.closed ?? fence.closed,
      attributes: fence.attributes,
    }, scope);
    if (live) return widget;
  }
}

/** Obsidian passes only the body to code block processors, even when there is no closing fence. */
export function createNoteWidgetProcessor(app: App, enabled: () => boolean, lifetime: AbortSignal) {
  return (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext): void => {
    const pre = el.createEl('pre');
    const code = pre.createEl('code', { cls: `language-${WIDGET_FENCE_LANGUAGE}`, text: source });
    const wrapper = enhanceRenderedCodeFence(pre);
    const readFence = () => {
      const section = ctx.getSectionInfo(el);
      if (!section) return null;
      const markdown = section.text.split('\n').slice(section.lineStart, section.lineEnd + 1).join('\n');
      return readWidgetFenceBlock(markdown.trimStart());
    };
    const fence = readFence();
    if (!fence || lifetime.aborted) return;

    el.addClass('claudian-note-widget');
    const scope = new MarkdownRenderChild(el);
    ctx.addChild(scope);
    const unload = () => scope.unload();
    lifetime.addEventListener('abort', unload);
    scope.register(() => lifetime.removeEventListener('abort', unload));

    // Obsidian can reuse a section when only the opening or closing line changes.
    // Preserve the running frame and its inputs across unrelated edits.
    let mounted: { attributes: string; host: WidgetFrameHost } | undefined;
    const refresh = (block: WidgetFenceBlock | null) => {
      const attributes = block?.closed ? block.attributes : undefined;
      if (attributes === mounted?.attributes) return;
      if (mounted) {
        scope.removeChild(mounted.host);
        el.appendChild(wrapper);
        mounted = undefined;
      }
      if (attributes === undefined) return;
      const host = scope.addChild(new WidgetFrameHost(app, el, enabled));
      mountWidget(wrapper, code, host, { surface: 'note', body: source, closed: true, attributes });
      mounted = { attributes, host };
    };
    refresh(fence);
    // Reading view can update section info after the metadata event, before the next paint.
    let pending: ScheduledAnimationFrame | undefined;
    scope.register(() => pending?.cancel());
    scope.registerEvent(app.metadataCache.on('changed', file => {
      if (file.path !== ctx.sourcePath || pending) return;
      pending = scheduleAnimationFrame(() => {
        pending = undefined;
        refresh(readFence());
      }, el.ownerDocument.defaultView);
    }));
  };
}

interface WidgetContent {
  surface: 'chat' | 'note';
  body: string;
  closed: boolean;
  attributes: string;
}

function mountWidget(
  wrapper: HTMLElement,
  code: HTMLElement,
  host: WidgetFrameHost,
  content: WidgetContent,
  scope: Component = host,
): LiveWidget {
  const widget = new WidgetFrame(wrapper, code, host, content);
  host.add(widget);
  scope.register(() => host.remove(widget));
  return widget;
}

// Runtime readiness is independent of whether the Markdown fence has closed.
type WidgetRuntime =
  | { phase: 'dormant'; element: HTMLDivElement }
  | { phase: 'booting' | 'ready'; element: HTMLIFrameElement };

class WidgetFrame implements LiveWidget, HostedWidget {
  readonly container: HTMLElement;
  #runtime: WidgetRuntime;
  readonly #source: HTMLElement;
  readonly #notice: HTMLElement;
  readonly #actions: WidgetActions;
  // Values belong to this fence, independently of a frame's visibility or theme.
  #values?: number[];
  readonly #code: HTMLElement;
  readonly #host: WidgetFrameHost;
  readonly #title: string;
  readonly #libraries: readonly string[];
  /** The fence's text so far, an input owned by the Markdown renderer; varies independently of `#runtime`. */
  #body: string;
  #closed: boolean;

  constructor(
    wrapper: HTMLElement,
    code: HTMLElement,
    host: WidgetFrameHost,
    options: WidgetContent,
  ) {
    this.#code = code;
    this.#host = host;
    if (code.textContent !== options.body) code.setText(options.body);
    this.#body = options.body;
    this.#closed = options.closed;
    this.#title = widgetAttribute(options.attributes, 'title') ?? t('chat.widget.frameTitle');
    this.#libraries = widgetLibraries(options.attributes);
    this.container = (wrapper.ownerDocument.win as typeof window).createDiv();

    const reset = () => {
      this.#values = undefined;
      this.suspend();
      host.restart(this);
    };
    this.#actions = new WidgetActions(this.container, {
      reset,
      expanded: open => this.#announceExpanded(open),
      chat: options.surface === 'chat' ? {
        markdown: () => widgetMarkdown(options.attributes, this.#body),
        source: () => {
          const showSource = this.#source.hidden;
          this.#source.hidden = !showSource;
          this.#runtime.element.hidden = showSource;
          this.#actions.chat?.source.setAttribute('aria-pressed', String(showSource));
        },
      } : undefined,
    });
    if (this.#actions.chat) this.#actions.chat.copy.disabled = !this.#closed;
    this.#actions.setReady(false);
    this.#runtime = { phase: 'dormant', element: this.container.createDiv({ cls: 'claudian-widget-frame' }) };
    this.#notice = this.container.createDiv({ cls: 'claudian-widget-error', attr: { role: 'alert' } });
    this.#notice.createSpan();
    const retry = this.#notice.createEl('button', { text: t('common.retry'), attr: { type: 'button' } });
    retry.addEventListener('click', reset);
    this.#source = this.container.createDiv({ cls: 'claudian-widget-source' });
    wrapper.before(this.container);
    this.#source.appendChild(wrapper);
  }

  /** Keep the code block and its copy control in place even when widgets are disabled. */
  setEnabled(enabled: boolean): void {
    this.container.toggleClass('claudian-widget', enabled);
    this.#source.hidden = enabled;
    if (!enabled) {
      this.suspend();
      if (this.container.hasAttribute('popover')) this.container.hidePopover();
      this.container.removeAttribute('aria-busy');
      this.#actions.toolbar.hidden = true;
      this.#notice.hidden = true;
      this.#runtime.element.hidden = true;
      this.container.querySelector('.claudian-widget-generating')?.remove();
      return;
    }
    this.#runtime.element.hidden = false;
    this.#notice.hidden = true;
    this.#actions.toolbar.hidden = false;
    this.#actions.chat?.source.setAttribute('aria-pressed', 'false');
    if (!this.#closed) {
      this.container.setAttribute('aria-busy', 'true');
      this.container.createSpan({ cls: 'claudian-widget-generating', text: t('chat.widget.generating') });
      this.#runtime.element.setCssProps({ '--claudian-widget-height': '0px' });
    }
  }

  setHovered(hovered: boolean): void {
    this.container.toggleClass('claudian-widget--hovered', hovered);
  }

  get running(): boolean {
    return this.#runtime.phase !== 'dormant';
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
      if (this.#actions.chat) this.#actions.chat.copy.disabled = false;
      this.container.querySelector('.claudian-widget-generating')?.remove();
      this.container.removeAttribute('aria-busy');
      void highlightCode(this.#code);
    }
    // A booting runtime gets the body when it reports ready, and a dormant frame when it boots.
    this.#deliver();
    return true;
  }

  boot(theme: WidgetTheme): void {
    if (this.#runtime.phase === 'dormant') this.#load(theme);
  }

  retheme(theme: WidgetTheme): void {
    if (this.#runtime.phase === 'dormant') return;
    this.#load(theme);
  }

  /** Keep the transcript height without keeping even an about:blank browsing context. */
  suspend(): void {
    if (this.#runtime.phase === 'dormant') return;
    const win = this.container.ownerDocument.win as typeof window;
    this.#replace({ phase: 'dormant', element: win.createDiv() });
  }

  receives(source: MessageEventSource | null): boolean {
    // Only the outer frame speaks for the widget; its origin is opaque, so identity is the window itself.
    return this.#runtime.phase !== 'dormant' && source !== null && source === this.#runtime.element.contentWindow;
  }

  receive(data: unknown): void {
    // An unloaded document's messages may still be queued.
    if (this.#runtime.phase === 'dormant') return;
    const message = decodeWidgetFrameMessage(data);
    switch (message?.type) {
      case 'ready':
        // A frame reloads when the transcript moves it; each fresh runtime gets the body again.
        this.#runtime.phase = 'ready';
        this.#notice.hidden = true;
        if (this.container.hasAttribute('popover')) this.#announceExpanded(true);
        this.#deliver();
        break;
      case 'state':
        if (this.#runtime.phase === 'ready') this.#values = message.values;
        break;
      case 'collapse':
        if (this.container.hasAttribute('popover')) this.container.hidePopover();
        break;
      case 'rendered':
        if (this.#closed && this.#runtime.phase === 'ready') this.#actions.setReady(true);
        // The final body arrived in a new document, which has not heard this yet.
        if (this.container.hasAttribute('popover')) this.#announceExpanded(true);
        break;
      case 'hover':
        this.#host.point(this, message.value);
        break;
      case 'height':
        this.#runtime.element.setCssProps({ '--claudian-widget-height': `${message.value}px` });
        break;
      case 'error':
        this.#notice.querySelector('span')!.setText(t('chat.widget.scriptError', { message: message.message }));
        this.#notice.hidden = false;
        break;
    }
  }

  #announceExpanded(open: boolean): void {
    if (this.#runtime.phase === 'ready') this.#runtime.element.contentWindow?.postMessage(widgetExpandedMessage(open), '*');
  }

  #replace(next: WidgetRuntime): void {
    const previous = this.#runtime.element;
    const focused = previous.ownerDocument.activeElement === previous;
    next.element.addClass('claudian-widget-frame');
    next.element.hidden = previous.hidden;
    const height = previous.style.getPropertyValue('--claudian-widget-height');
    if (height) next.element.setCssProps({ '--claudian-widget-height': height });
    this.#actions.setReady(false);
    this.#host.point(this, false);
    this.#runtime = next;
    previous.replaceWith(next.element);
    if (focused) {
      const target = this.#actions.chat?.source ?? this.#actions.toolbar.querySelector<HTMLButtonElement>('button:enabled');
      target?.focus({ preventScroll: true });
    }
  }

  #load(theme: WidgetTheme): void {
    // Set the scheme before insertion. Chromium can keep an opaque backdrop if it changes after load.
    const win = this.container.ownerDocument.win as typeof window;
    const frame = win.createEl('iframe');
    frame.setAttribute('sandbox', WIDGET_FRAME_SANDBOX);
    frame.title = this.#title;
    frame.addClass(`claudian-widget-frame--${theme.colorScheme}`);
    frame.srcdoc = buildWidgetShell({ title: this.#title, theme, noVisibleData: t('chat.widget.noVisibleData') });
    this.#replace({ phase: 'booting', element: frame });
  }

  /** Sends the runtime the current body: a preview while the fence streams, then the final body once. */
  #deliver(): void {
    if (this.#runtime.phase !== 'ready') return;
    const frameWindow = this.#runtime.element.contentWindow;
    if (!frameWindow) return;
    // Library sources decompress on first use and are cached for every later widget.
    const libraries = this.#closed ? this.#libraries.map(loadWidgetLibrary) : [];
    this.#actions.setReady(false);
    frameWindow.postMessage(widgetContentMessage(this.#body, libraries, this.#closed, this.#values), '*');
  }
}
