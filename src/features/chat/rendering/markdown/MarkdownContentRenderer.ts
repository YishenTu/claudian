import type { App, Component } from 'obsidian';
import { MarkdownRenderer } from 'obsidian';

import type { ClaudianSettings } from '@/core/types';
import { enhanceRenderedCodeFence } from '@/features/chat/rendering/markdown/CopyableCodeFence';
import {
  getPluginFenceLanguageSet,
  prepareDisplayOnlyCodeFences,
  restoreDisplayOnlyCodeFences,
} from '@/features/chat/rendering/markdown/DisplayOnlyCodeFences';
import { escapeRawHTMLTags } from '@/features/chat/rendering/markdown/markdownHTML';
import { renderMermaidDiagrams } from '@/features/chat/rendering/markdown/MermaidRenderer';
import { makeImagesPreviewable } from '@/features/chat/rendering/markdown/previewableImages';
import { renderCapturingMath } from '@/features/chat/rendering/markdown/renderedMath';
import { scrollWideInlineMath } from '@/features/chat/rendering/markdown/wideInlineMath';
import { WidgetFrameHost } from '@/features/chat/rendering/widgets/WidgetFrameHost';
import {
  isWidgetFence,
  type LiveWidget,
  readWholeWidgetFence,
  readWidgetFenceBlock,
  renderWidgets,
  WIDGET_FENCE_LANGUAGE,
} from '@/features/chat/rendering/widgets/WidgetRenderer';
import { t } from '@/i18n/i18n';
import { MarkdownRenderScope } from '@/shared/components/MarkdownRenderScope';
import { escapeWikilinkPipesForTables, processFileLinks } from '@/utils/fileLink';
import { replaceImageEmbedsWithHTML } from '@/utils/imageEmbed';
import {
  escapeMathDelimitersForStreaming,
  normalizeLatexMathDelimiters,
} from '@/utils/markdownMath';
import { blankCode, findSettledBlockBoundary } from '@/utils/markdownSegments';

const RENDER_SCOPE_ATTRIBUTE = 'data-chat-markdown-scope';

export interface RenderContentOptions {
  deferMath?: boolean;
  deferDiagrams?: boolean;
  /**
   * Renders closed widget fences as sandboxed widgets, and while streaming, a trailing block that is one
   * widget fence as a widget that grows in place. Only assistant reply text sets it: a fence quoted from a
   * user message, a tool result or a fetched page must stay code.
   */
  widgets?: boolean;
}

type FinalRenderOptions = Pick<RenderContentOptions, 'widgets'>;

/** Footnotes, including Obsidian's inline `^[…]` footnotes, resolve across blocks, so separate block renders miss them. */
const FOOTNOTE_PATTERN = /\[\^|\^\[/;
/**
 * A link reference definition's label opens its line after any blockquote or list markers; `]:` elsewhere, as in
 * `-> list[int]:`, cannot end one. Label grammar (escapes, line breaks, length) is the host's: any such line with a
 * `]:` anywhere counts, since an extra match only costs a whole render.
 */
const LINE_LEADING_BRACKET_PATTERN = /^(?:[ \t]*(?:>|[-+*]|\d+[.)]))*[ \t]*\[/m;

function mayHoldReference(markdown: string): boolean {
  return FOOTNOTE_PATTERN.test(markdown) || (markdown.includes(']:') && LINE_LEADING_BRACKET_PATTERN.test(markdown));
}

/** Whether `markdown` may hold references that resolve across blocks; code, such as a widget's script, holds none. */
function hasCrossBlockReference(markdown: string): boolean {
  // Code is found as rendering parses it: escaping raw HTML can expose fences an HTML block had absorbed.
  return mayHoldReference(markdown) && mayHoldReference(blankCode(escapeRawHTMLTags(markdown)));
}

interface RendererLifetime {
  widgets?: WidgetFrameHost;
}

/**
 * Which render of a text this is: a final one, or while streaming, a settled block that renders once or the
 * trailing block that re-renders as text arrives.
 */
type RenderStage = 'final' | 'settled' | 'trailing';

// Only a live widget can be updated in place. Deferred widgets need a new render at
// settlement, while deferred math and diagrams can wait until the reply finishes.
type RenderOutcome =
  | { kind: 'ready' | 'deferred' | 'deferred-widgets' }
  | { kind: 'widget'; opener: string; frame: LiveWidget };

/** One Markdown render of a streaming block, detached until it replaces the previous active block. */
interface StreamingBlock {
  source: string;
  scope: MarkdownRenderScope;
  nodes: ChildNode[];
  outcome: RenderOutcome;
}

/**
 * What an element currently shows: one whole render, or a streaming render whose settled leading
 * blocks stay frozen while only the trailing active block re-renders as text arrives.
 */
type RenderTarget =
  | { kind: 'whole'; scope: MarkdownRenderScope }
  | {
    kind: 'streaming';
    /** What the stream renders with; a snapshot with other options starts over. */
    options: Required<Pick<RenderContentOptions, 'deferMath' | 'deferDiagrams' | 'widgets'>>;
    /** The source of `frozen`, always a prefix of each later snapshot of the same stream. */
    frozenSource: string;
    frozen: StreamingBlock[];
    active: StreamingBlock | null;
    /** Scopes of block renders still in progress, so releasing the target releases them too. */
    pending: Set<MarkdownRenderScope>;
    /** Increments per update so an overlapping update cannot apply stale blocks. */
    version: number;
  };

type StreamingTarget = Extract<RenderTarget, { kind: 'streaming' }>;

/**
 * Renders chat Markdown into elements under one root and owns each element's
 * render scopes until it is replaced, released, removed, or the renderer is disposed.
 */
export class MarkdownContentRenderer {
  readonly #renders = new Map<HTMLElement, RenderTarget>();
  /** Created with the first widget, so renders without widgets observe nothing. */
  #owner: RendererLifetime | null = {};

  constructor(
    private readonly app: App,
    private readonly component: Component,
    private readonly rootEl: HTMLElement,
    private readonly getSettings: () => Pick<ClaudianSettings, 'mediaFolder' | 'pluginRenderedFenceLanguages' | 'enableWidgets'>,
  ) {}

  get isDisposed(): boolean {
    return this.#owner === null;
  }

  /** Renders Markdown with code block enhancements, replacing any earlier render of `el`. */
  async render(
    el: HTMLElement,
    markdown: string,
    options?: RenderContentOptions
  ): Promise<void> {
    if (!this.#owner) return;
    this.#releaseOne(el);
    const target: RenderTarget = { kind: 'whole', scope: new MarkdownRenderScope() };
    this.#adopt(el, target, target.scope);
    const isCurrent = () => this.#isCurrent(el, target) && !target.scope.isReleased;
    el.empty();

    try {
      await this.#renderMarkdown(el, markdown, target.scope, isCurrent, options);
    } catch {
      if (isCurrent()) this.#showRenderError(el);
    }
  }

  /**
   * Renders a streaming snapshot of `el`'s text. Blocks that later text cannot change render once
   * and stay; only the trailing block re-renders, so a reply costs linear rather than quadratic work.
   * A snapshot that does not extend the frozen text starts over.
   */
  async renderStreaming(el: HTMLElement, markdown: string, options: RenderContentOptions): Promise<void> {
    if (!this.#owner) return;
    const streamOptions = {
      deferMath: options.deferMath === true,
      deferDiagrams: options.deferDiagrams === true,
      widgets: options.widgets === true,
    };
    let target = this.#renders.get(el);
    if (
      target?.kind !== 'streaming'
      || !sameStreamOptions(target.options, streamOptions)
      || !markdown.startsWith(target.frozenSource)
    ) {
      this.#releaseOne(el);
      el.empty();
      target = { kind: 'streaming', options: streamOptions, frozenSource: '', frozen: [], active: null, pending: new Set(), version: 0 };
      this.#adopt(el, target);
    }
    await this.#updateStream(el, target, markdown, true);
  }

  /**
   * Leaves `el` rendered as a final render of `markdown` would. Frozen streaming blocks are kept
   * when they already match it; otherwise the whole text renders again.
   */
  async finishStreaming(el: HTMLElement, markdown: string, options: FinalRenderOptions = {}): Promise<void> {
    if (!this.#owner) return;
    const target = this.#renders.get(el);
    if (
      target?.kind === 'streaming'
      // Blocks rendered under another widget policy cannot stand for this render.
      && target.options.widgets === (options.widgets === true)
      && markdown.startsWith(target.frozenSource)
      && target.frozen.every(block => block.outcome.kind === 'ready')
      && (target.frozen.length === 0 || !hasCrossBlockReference(markdown))
    ) {
      await this.#updateStream(el, target, markdown, false);
      return;
    }
    await this.render(el, markdown, { widgets: options.widgets });
  }

  /** Releases renders at or inside `container`, or every render when omitted. */
  release(container?: HTMLElement): void {
    if (!container) {
      for (const el of this.#renders.keys()) this.#releaseOne(el);
      return;
    }
    const descendants = container.querySelectorAll<HTMLElement>(`[${RENDER_SCOPE_ATTRIBUTE}]`);
    this.#releaseOne(container);
    descendants.forEach(el => this.#releaseOne(el));
  }

  /** Makes images added inside an owned render after it finished (loaded embeds) previewable. */
  prepareAdded(el: Element): void {
    // A leaf other than an image (such as a highlighted code token) cannot hold one.
    if (el.firstElementChild === null && el.localName !== 'img') return;
    if (el.closest(`[${RENDER_SCOPE_ATTRIBUTE}]`) && this.rootEl.contains(el)) makeImagesPreviewable(el);
  }

  /** Releases owned render targets in a subtree that has left the root. */
  releaseRemoved(el: HTMLElement): void {
    if (el.firstElementChild === null && !el.hasAttribute(RENDER_SCOPE_ATTRIBUTE)) return;
    if (!this.rootEl.contains(el)) this.release(el);
  }

  dispose(): void {
    if (!this.#owner) return;
    const { widgets } = this.#owner;
    this.#owner = null;
    this.release();
    if (widgets) this.component.removeChild(widgets);
  }

  #widgetHost(owner: RendererLifetime): WidgetFrameHost {
    if (!owner.widgets) {
      const host = new WidgetFrameHost(this.app, this.rootEl, () => this.getSettings().enableWidgets !== false);
      owner.widgets = host;
      this.component.addChild(host);
      host.load();
    }
    return owner.widgets;
  }

  async #updateStream(
    el: HTMLElement,
    target: StreamingTarget,
    markdown: string,
    streaming: boolean,
  ): Promise<void> {
    const options = streaming ? target.options : { widgets: target.options.widgets };
    const version = ++target.version;
    // Earlier updates still rendering are superseded, even by a return to what is shown; their blocks will never
    // be shown. They leave `pending` before unloading, so their unload does not read as the loss of a scope `el`
    // still holds.
    if (target.pending.size) {
      const superseded = [...target.pending];
      target.pending.clear();
      for (const scope of superseded) this.component.removeChild(scope);
    }

    // A final flush can contain both the closer and several more paragraphs. Settle the
    // live fence first, independently of how the rest of the snapshot is partitioned.
    const start = target.frozenSource.length;
    const tail = markdown.slice(start);
    const active = target.active;
    const fence = options.widgets ? readWidgetFenceBlock(tail, { complete: !streaming }) : null;
    // A widget can settle before prose even without a blank line. A separator alone
    // stays with the active fence until the next block arrives.
    const widgetEnd = fence && tail.slice(fence.end).trim() ? start + fence.end : start;
    // Preview selections are positional. Reuse them only as the raw fence grows, since
    // recognizing a closing fence can shorten the parsed body even on an append.
    if (active?.outcome.kind === 'widget' && fence?.opener === active.outcome.opener
      && tail.startsWith(active.source.trimEnd())
      && (streaming || fence.closed) && active.outcome.frame.update(fence.body, fence.closed)) {
      if (widgetEnd === start) {
        active.source = tail;
        return;
      }
      active.source = tail.slice(0, fence.end);
      active.outcome = { kind: 'ready' };
      freezeActive(target, active);
    }

    const from = target.frozenSource.length;
    const frozenEnd = streaming ? Math.max(widgetEnd, findRenderedBlockBoundary(markdown, from)) : from;
    let settled = markdown.slice(from, frozenEnd);
    const activeSource = markdown.slice(frozenEnd);
    if (!settled && (target.active
      ? target.active.source === activeSource && (streaming || target.active.outcome.kind === 'ready')
      : !activeSource)) return;

    const isCurrent = () => this.#isCurrent(el, target) && target.version === version;
    if (settled && target.active?.source === settled && target.active.outcome.kind !== 'deferred-widgets') {
      clearLoneTableDirections(target.active.nodes);
      freezeActive(target, target.active);
      settled = '';
    }
    const rendered: StreamingBlock[] = [];
    try {
      for (const [source, stage] of [
        [settled, 'settled'],
        [activeSource, 'trailing'],
      ] as const) {
        if (!source) continue;
        const block = await this.#renderStreamingBlock(el, target, source, isCurrent, options, streaming ? stage : 'final');
        if (!block) break;
        rendered.push(block);
      }
    } catch {
      for (const block of rendered) this.#discard(target, block);
      if (isCurrent()) this.#showRenderError(el);
      return;
    }
    const expected = (settled ? 1 : 0) + (activeSource ? 1 : 0);
    if (!isCurrent() || rendered.length !== expected) {
      for (const block of rendered) this.#discard(target, block);
      return;
    }

    for (const block of rendered) target.pending.delete(block.scope);
    // The host gives table cells their own direction only when a render is a lone table, which a block of a
    // longer text never is in the whole render.
    for (const block of rendered) {
      if (block.source !== markdown) clearLoneTableDirections(block.nodes);
    }
    const replaced = target.active;
    target.active = null;
    if (replaced) {
      for (const node of replaced.nodes) node.remove();
      this.component.removeChild(replaced.scope);
    }
    for (const block of rendered) el.append(...block.nodes);
    if (settled) {
      target.frozen.push(rendered[0]);
      target.frozenSource = markdown.slice(0, frozenEnd);
    }
    target.active = activeSource ? rendered[rendered.length - 1] : null;
  }

  #discard(target: StreamingTarget, block: StreamingBlock): void {
    target.pending.delete(block.scope);
    this.component.removeChild(block.scope);
  }

  /** Renders one block into a detached element so the shown DOM changes only once it is complete. */
  async #renderStreamingBlock(
    el: HTMLElement,
    target: StreamingTarget,
    source: string,
    isCurrent: () => boolean,
    options: RenderContentOptions,
    stage: RenderStage,
  ): Promise<StreamingBlock | null> {
    const scope = new MarkdownRenderScope();
    target.pending.add(scope);
    this.#adoptScope(el, target, scope);
    const ownerWindow = el.ownerDocument.win as Window & { createDiv: typeof createDiv };
    const container = ownerWindow.createDiv();
    let result: RenderOutcome | null = null;
    try {
      result = await this.#renderMarkdown(container, source, scope, () => isCurrent() && !scope.isReleased, options, stage);
      return result && { source, scope, nodes: Array.from(container.childNodes), outcome: result };
    } finally {
      if (!result) {
        target.pending.delete(scope);
        this.component.removeChild(scope);
      }
    }
  }

  /**
   * Renders `markdown` into `el` within `scope`. Returns null once `isCurrent` fails, otherwise
   * whether streaming policy left the render provisional, and any live widget it mounted.
   */
  async #renderMarkdown(
    el: HTMLElement,
    markdown: string,
    scope: MarkdownRenderScope,
    isCurrent: () => boolean,
    options?: RenderContentOptions,
    stage: RenderStage = 'final',
  ): Promise<RenderOutcome | null> {
    const normalizedMarkdown = normalizeLatexMathDelimiters(markdown);
    const renderMarkdown = options?.deferMath
      ? escapeMathDelimitersForStreaming(normalizedMarkdown)
      : normalizedMarkdown;
    // Escape user-authored HTML first so placeholders like <meta-name> render
    // as plain text. Trusted plugin markup (image embeds) is injected only
    // after this step, otherwise it would be escaped too.
    const safeMarkdown = escapeRawHTMLTags(renderMarkdown);
    // Escaping HTML can expose math that was previously hidden in tag attributes or bodies.
    const visibleMarkdown = options?.deferMath && safeMarkdown !== renderMarkdown
      ? escapeMathDelimitersForStreaming(safeMarkdown) : safeMarkdown;
    const deferredMath = renderMarkdown !== normalizedMarkdown || visibleMarkdown !== safeMarkdown;
    // Plugin-rendered fences stay inert until the message is final, like Mermaid.
    const { mediaFolder, pluginRenderedFenceLanguages } = this.getSettings();
    const pluginLanguages = getPluginFenceLanguageSet(pluginRenderedFenceLanguages);
    // Widget fences are Claudian's own; a plugin listing the language must not take them over.
    pluginLanguages.delete(WIDGET_FENCE_LANGUAGE);
    const displayOnlyCodeFences = prepareDisplayOnlyCodeFences(
      visibleMarkdown,
      options?.deferDiagrams ? undefined : pluginLanguages,
    );
    const fences = displayOnlyCodeFences.fences;
    const deferredDiagrams = options?.deferDiagrams === true && fences.some(fence => {
      const language = fence.originalLanguage.toLowerCase();
      return language === 'mermaid' || pluginLanguages.has(language);
    });
    // A widget's scripts run once its fence closes. The trailing streaming block re-renders as text arrives,
    // so it shows widget fences as code, unless it is exactly one widget fence, which then grows in place.
    const liveWidget = options?.widgets && stage === 'trailing' ? readWholeWidgetFence(markdown) : null;
    const deferredWidgets = options?.widgets === true && stage === 'trailing' && !liveWidget && fences.some(isWidgetFence);
    const processedMarkdown = escapeWikilinkPipesForTables(replaceImageEmbedsWithHTML(
      displayOnlyCodeFences.markdown,
      this.app,
      { mediaFolder }
    ));
    const render = () => MarkdownRenderer.render(this.app, processedMarkdown, el, '', scope);
    await (processedMarkdown.includes('$') ? renderCapturingMath(render) : render());
    if (!isCurrent()) return null;
    // A streaming fence that is still open changes on every update; highlight it once it closes.
    const restoredFences = await restoreDisplayOnlyCodeFences(el, fences, { highlightOpenFences: stage === 'final' });

    if (!isCurrent()) return null;
    // Obsidian makes the render target scrollable only for a lone table. A streamed
    // block leaves that target behind, so keep the scroll container with the table.
    for (const table of el.querySelectorAll('table')) {
      if (table.closest('.internal-embed, [class*="block-language-"]')) continue;
      const parent = table.parentElement!;
      if (parent === el && el.style.overflowX === 'auto') el.style.removeProperty('overflow-x');
      const wrapper = parent.createDiv({ cls: 'claudian-table-wrapper' });
      table.replaceWith(wrapper);
      wrapper.appendChild(table);
    }
    el.querySelectorAll('pre').forEach(enhanceRenderedCodeFence);
    makeImagesPreviewable(el);
    scrollWideInlineMath(el, scope);
    if (!options?.deferDiagrams && fences.some(fence => fence.originalLanguage.toLowerCase() === 'mermaid')) {
      await renderMermaidDiagrams(el, isCurrent);
    }
    let frame: LiveWidget | undefined;
    if (options?.widgets && !deferredWidgets) {
      const owner = this.#owner;
      if (!owner || !isCurrent()) return null;
      frame = renderWidgets(restoredFences, scope, () => this.#widgetHost(owner), liveWidget);
    }

    // Process wikilinks only when the source can contain them; the DOM pass is expensive.
    if (!isCurrent()) return null;
    if (processedMarkdown.includes('[[')) processFileLinks(this.app, el);
    if (liveWidget && frame) return { kind: 'widget', opener: liveWidget.opener, frame };
    if (deferredWidgets) return { kind: 'deferred-widgets' };
    const deferred = deferredMath || deferredDiagrams || (stage !== 'final' && fences.some(fence => !fence.closed));
    return { kind: deferred ? 'deferred' : 'ready' };
  }

  /** Records `target` as what `el` shows, and `scope` when given as one of its render scopes. */
  #adopt(el: HTMLElement, target: RenderTarget, scope?: MarkdownRenderScope): void {
    this.#renders.set(el, target);
    el.setAttribute(RENDER_SCOPE_ATTRIBUTE, '');
    if (scope) this.#adoptScope(el, target, scope);
  }

  /** Loads `scope` under the component; when the component unloads a scope `target` holds, `el` forgets it. */
  #adoptScope(el: HTMLElement, target: RenderTarget, scope: MarkdownRenderScope): void {
    scope.register(() => {
      if (this.#renders.get(el) === target && holdsScope(target, scope)) {
        this.#renders.delete(el);
        el.removeAttribute(RENDER_SCOPE_ATTRIBUTE);
      }
    });
    this.component.addChild(scope);
    scope.load();
  }

  #isCurrent(el: HTMLElement, target: RenderTarget): boolean {
    return this.#owner !== null && this.#renders.get(el) === target;
  }

  #showRenderError(el: HTMLElement): void {
    this.#releaseOne(el);
    el.empty();
    el.createDiv({
      cls: 'claudian-render-error',
      text: t('chat.renderFailed'),
    });
  }

  #releaseOne(el: HTMLElement): void {
    const target = this.#renders.get(el);
    if (!target) return;
    this.#renders.delete(el);
    el.removeAttribute(RENDER_SCOPE_ATTRIBUTE);
    if (target.kind === 'whole') {
      this.component.removeChild(target.scope);
      return;
    }
    for (const block of target.frozen) this.component.removeChild(block.scope);
    if (target.active) this.component.removeChild(target.active.scope);
    for (const scope of target.pending) this.component.removeChild(scope);
    target.pending.clear();
  }
}

function freezeActive(target: StreamingTarget, block: StreamingBlock): void {
  target.frozen.push(block);
  target.frozenSource += block.source;
  target.active = null;
}

function sameStreamOptions(a: StreamingTarget['options'], b: StreamingTarget['options']): boolean {
  return a.deferMath === b.deferMath && a.deferDiagrams === b.deferDiagrams && a.widgets === b.widgets;
}

function holdsScope(target: RenderTarget, scope: MarkdownRenderScope): boolean {
  return target.kind === 'whole'
    ? target.scope === scope
    : target.active?.scope === scope || target.pending.has(scope) || target.frozen.some(block => block.scope === scope);
}

function clearLoneTableDirections(nodes: readonly ChildNode[]): void {
  for (const node of nodes) {
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    (node as Element).querySelectorAll('th[dir], td[dir]').forEach(cell => cell.removeAttribute('dir'));
  }
}

/**
 * The settled block boundary of `markdown` from `from` as rendering parses it: rendering escapes raw HTML
 * first, which can turn an HTML block back into Markdown blocks, such as a fence it had absorbed.
 */
function findRenderedBlockBoundary(markdown: string, from: number): number {
  const tail = markdown.slice(from);
  const rendered = escapeRawHTMLTags(tail);
  if (rendered === tail) return findSettledBlockBoundary(markdown, from);
  // Escaping keeps every line, and the boundary starts a line, so the line count maps it back to the source.
  const boundary = findSettledBlockBoundary(rendered);
  let sourceOffset = 0;
  for (let index = rendered.indexOf('\n'); index !== -1 && index < boundary; index = rendered.indexOf('\n', index + 1)) {
    sourceOffset = tail.indexOf('\n', sourceOffset) + 1;
  }
  return from + sourceOffset;
}
