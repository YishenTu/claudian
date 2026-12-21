const HIGHLIGHT_NAME = 'claudian-selection';
const HOST_CLASS = 'claudian-selection-host';
const FONT_PROPERTIES = [
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch', 'fontVariationSettings', 'letterSpacing',
] as const;

type ObsidianWindow = Window & {
  CSS: typeof CSS;
  Highlight: typeof Highlight;
  MutationObserver: typeof MutationObserver;
  ResizeObserver: typeof ResizeObserver;
};

/** A box in the host's own coordinates, with the color and opacity of the text it belongs to. */
interface SelectionGap {
  left: number;
  top: number;
  width: number;
  height: number;
  color: string;
  opacity: number;
}

interface Fragment {
  /** The element that styles the fragment: the text's parent, or the line break or image itself. */
  el: HTMLElement;
  box: DOMRect;
  selected: DOMRect | null;
  /** An image, which a highlight does not tint at all. */
  replaced: boolean;
  /** Selected tabs, which a highlight skips unless the native selection covers them as well. */
  tabs: DOMRect[];
  /** How far painting moves the text because of the padding of the inline boxes around it. */
  inset: number;
  /** The line's height as this fragment's own font and line height would make it. */
  top: number;
  bottom: number;
  style: CSSStyleDeclaration;
}

interface TextBlock {
  el: HTMLElement;
  fragments: Fragment[];
  /** Whether the range covers the end of the block's last fragment. */
  endSelected: boolean;
}

/**
 * Paints ranges the way Chromium paints a native selection. The browser tints the text itself through
 * the CSS Custom Highlight API, above inline backgrounds and below the glyphs. A highlight covers only
 * each font's box, so a layer over the host fills what a selection also covers: the rest of the line's
 * height, and a space where the selection continues past the end of a row.
 */
export class SelectionPainter {
  readonly #host: HTMLElement;
  readonly #document: Document;
  readonly #window: ObsidianWindow;
  readonly #layer: HTMLElement;
  readonly #onChange: () => void;
  readonly #resize: ResizeObserver;
  readonly #mutations: MutationObserver;
  readonly #spaceWidths = new Map<string, number>();
  #ranges: Range[] = [];
  #nativeInHost = false;
  /** Where the host's content was when last measured, and how far it can move before unpainted rows show. */
  #painted = { position: 0, reach: 0 };

  /** Calls `onChange` whenever the text may have moved, or the native selection in it, which affects what a highlight covers. */
  constructor(host: HTMLElement, onChange: () => void) {
    this.#host = host;
    this.#document = host.ownerDocument;
    this.#window = this.#document.win as ObsidianWindow;
    this.#onChange = onChange;
    this.#layer = host.createDiv({ cls: 'claudian-selection-layer', attr: { 'aria-hidden': 'true' } });
    // The highlight's style resolves only inside this class, and measuring reads its color.
    host.classList.add(HOST_CLASS);

    this.#resize = new this.#window.ResizeObserver(onChange);
    for (const el of [host, ...Array.from(host.children)]) if (el !== this.#layer) this.#resize.observe(el);
    this.#mutations = new this.#window.MutationObserver(records => {
      if (records.some(record => !this.#layer.contains(record.target))) onChange();
    });
    this.#mutations.observe(host, {
      attributeFilter: ['class', 'style'], characterData: true, childList: true, subtree: true,
    });
    this.#document.addEventListener('scroll', this.#onScroll, true);
    this.#nativeInHost = this.#hasNativeSelection();
    this.#document.addEventListener('selectionchange', this.#onSelectionChange);
  }

  /** Typing in the composer moves the selection too, but nothing in the host changes with it. */
  readonly #onSelectionChange = (): void => {
    const before = this.#nativeInHost;
    this.#nativeInHost = this.#hasNativeSelection();
    if (before || this.#nativeInHost) this.#onChange();
  };

  #hasNativeSelection(): boolean {
    const native = this.#document.getSelection();
    return native !== null && !native.isCollapsed && native.getRangeAt(0).intersectsNode(this.#host);
  }

  readonly #onScroll = (event: Event): void => {
    const scroller = event.target as Node;
    if (scroller !== this.#host && this.#host.contains(scroller)) this.#onChange();
    else if (scroller.contains(this.#host)) {
      // The layer scrolls with the host only when the host is positioned.
      const isAnchored = scroller !== this.#host || this.#layer.offsetParent === this.#host;
      if (!isAnchored || Math.abs(contentTop(this.#host) - this.#painted.position) > this.#painted.reach) this.#onChange();
    }
  };

  /** Whether the host is still in the window this painter was made for, as each window has its own highlights. */
  get isInWindow(): boolean {
    return this.#host.isConnected && this.#host.ownerDocument === this.#document;
  }

  /** Reads the layout and returns the write that paints it. */
  measure(ranges: Range[]): () => void {
    const zone = paintZone(this.#host);
    this.#painted = { position: contentTop(this.#host), reach: zone.margin / 2 };
    const gaps = this.#registry
      ? measureSelectionGaps(ranges, this.#host, this.#layer, zone, style => this.#spaceWidth(style))
      : [];
    return () => {
      this.#highlight(ranges);
      this.#layer.empty();
      for (const gap of gaps) {
        const el = this.#layer.createDiv({ cls: 'claudian-selection-gap' });
        el.style.left = `${gap.left}px`;
        el.style.top = `${gap.top}px`;
        el.style.width = `${gap.width}px`;
        el.style.height = `${gap.height}px`;
        el.style.backgroundColor = gap.color;
        el.style.opacity = String(gap.opacity);
      }
    };
  }

  destroy(): void {
    this.#resize.disconnect();
    this.#mutations.disconnect();
    this.#document.removeEventListener('scroll', this.#onScroll, true);
    this.#document.removeEventListener('selectionchange', this.#onSelectionChange);
    this.#highlight([]);
    this.#layer.remove();
    this.#host.classList.remove(HOST_CLASS);
  }

  /**
   * The font's own space width, which Chromium adds for a selected line break. Shaped text can space
   * differently, but a tab stop is a multiple of exactly this width.
   */
  #spaceWidth(style: CSSStyleDeclaration): number {
    const key = [this.#window.devicePixelRatio, ...FONT_PROPERTIES.map(name => style[name])].join();
    let width = this.#spaceWidths.get(key);
    if (width === undefined) {
      const probe = this.#layer.createSpan({ cls: 'claudian-selection-space', text: '\t' });
      for (const name of FONT_PROPERTIES) probe.style[name] = style[name];
      width = probe.getBoundingClientRect().width;
      probe.remove();
      this.#spaceWidths.set(key, width);
    }
    return width;
  }

  get #registry(): HighlightRegistry | null {
    return this.#window.Highlight ? this.#window.CSS?.highlights ?? null : null;
  }

  /** Every painter in a window shares its one registered highlight, so each adds and removes only its own ranges. */
  #highlight(ranges: Range[]): void {
    const registry = this.#registry;
    if (!registry) return;
    const highlight = registry.get(HIGHLIGHT_NAME) ?? new this.#window.Highlight();
    for (const range of this.#ranges) highlight.delete(range);
    for (const range of ranges) highlight.add(range);
    this.#ranges = ranges;
    if (highlight.size) registry.set(HIGHLIGHT_NAME, highlight);
    else registry.delete(HIGHLIGHT_NAME);
  }
}

/** Layout works in 64ths of a device pixel. CSS pixels at a fractional scale lose that to float error. */
function toDevice(value: number, dpr: number): number {
  return Math.round(value * dpr * 64) / 64;
}

/** A CSS length as layout uses it: cut, not rounded, to a 64th of a device pixel. */
function toLayout(length: string, scale: number, dpr: number): number {
  return Math.floor(parseFloat(length) * scale * dpr * 64) / 64 / dpr;
}

interface Box { left: number; top: number; right: number; bottom: number }

/** The vertical span to paint: what the window shows of the host, and as much again above and below for scrolling. */
interface PaintZone { top: number; bottom: number; margin: number }

function paintZone(host: HTMLElement): PaintZone {
  const box = host.getBoundingClientRect();
  const top = Math.max(box.top, 0);
  const bottom = Math.min(box.bottom, host.ownerDocument.defaultView!.innerHeight);
  const margin = Math.max(bottom - top, 0);
  return { top: top - margin, bottom: bottom + margin, margin };
}

function contentTop(host: HTMLElement): number {
  return host.getBoundingClientRect().top - host.scrollTop;
}

function isInZone(box: DOMRect, zone: PaintZone): boolean {
  return box.bottom >= zone.top && box.top <= zone.bottom;
}

function measureSelectionGaps(
  ranges: Range[], host: HTMLElement, layer: HTMLElement, zone: PaintZone,
  spaceWidth: (style: CSSStyleDeclaration) => number,
): SelectionGap[] {
  const win = host.ownerDocument.defaultView!;
  const dpr = win.devicePixelRatio;
  const hostBox = host.getBoundingClientRect();
  const scale = hostBox.width / host.offsetWidth || 1;
  const origin = layer.getBoundingClientRect();
  // A selection never makes its container scroll further, so a space past the last column is cut off.
  const scrollRight = hostBox.left + (host.clientLeft - host.scrollLeft + host.scrollWidth) * scale;
  const styles = new Map<Element, CSSStyleDeclaration>();
  const styleOf = (el: Element): CSSStyleDeclaration => {
    let style = styles.get(el);
    if (!style) styles.set(el, style = win.getComputedStyle(el));
    return style;
  };
  const colors = new Map<Element, string>();
  const colorOf = (el: Element): string => {
    let color = colors.get(el);
    if (color === undefined) {
      colors.set(el, color = win.getComputedStyle(el, `::highlight(${HIGHLIGHT_NAME})`).backgroundColor);
    }
    return color;
  };
  const opacityOf = (el: Element | null): number =>
    !el || el === host ? 1 : parseFloat(styleOf(el).opacity || '1') * opacityOf(el.parentElement);
  // Chromium paints text boxes on whole device pixels, rounding a row's top and its height separately.
  const painted = (box: Box, shift: number): Box => {
    const top = Math.round(toDevice(box.top + shift, dpr));
    return {
      left: Math.round(toDevice(box.left, dpr)), top,
      right: Math.round(toDevice(box.right, dpr)), bottom: top + Math.round(toDevice(box.bottom - box.top, dpr)),
    };
  };
  const gaps: SelectionGap[] = [];

  for (const range of ranges) {
    const blocks = collectBlocks(range, host, zone, styleOf, scale);
    blocks.forEach((block, index) => {
      const style = styleOf(block.el);
      const clip = clipBox(block.el, host, styleOf);
      clip.right = Math.min(clip.right, scrollRight);
      const add = (left: number, top: number, right: number, bottom: number, color: string, opacity: number) => {
        left = Math.max(left / dpr, clip.left);
        top = Math.max(top / dpr, clip.top);
        right = Math.min(right / dpr, clip.right);
        bottom = Math.min(bottom / dpr, clip.bottom);
        if (right <= left || bottom <= top) return;
        gaps.push({
          left: (left - origin.left) / scale, top: (top - origin.top) / scale,
          width: (right - left) / scale, height: (bottom - top) / scale, color, opacity,
        });
      };
      const rows = layOutRows(block, style, scale, dpr);
      const next = blocks[index + 1];
      rows.forEach((row, rowIndex) => {
        const isRTL = style.direction === 'rtl';
        // Rows of mixed direction list their fragments out of visual order.
        const last = row.fragments.reduce((edge, fragment) =>
          (isRTL ? fragment.box.left <= edge.box.left : fragment.box.right >= edge.box.right) ? fragment : edge);
        const continues = !/^(inline-.*|table-cell)$/.test(style.display) && (rowIndex < rows.length - 1
          ? rows[rowIndex + 1].fragments.some(fragment => fragment.selected)
          : block.endSelected && next !== undefined && range.comparePoint(next.el, 0) === 0);
        for (const { selected, replaced, tabs, inset, el, style: textStyle } of row.fragments.filter(isSelected)) {
          // Painting rounds where the text sits within its row.
          const offset = toDevice(selected.top - row.top, dpr);
          const textShift = inset + (Math.round(offset) - offset) / dpr;
          const color = colorOf(el);
          const opacity = opacityOf(el);
          const { left, right } = selected;
          const space = continues && last.selected === selected && !replaced ? spaceWidth(textStyle) : 0;
          const line = painted({
            left: isRTL ? left - space : left, right: isRTL ? right : right + space,
            top: row.top, bottom: row.bottom,
          }, inset);
          if (replaced) {
            add(line.left, line.top, line.right, line.bottom, color, opacity);
            continue;
          }
          const text = painted(selected, textShift);
          add(line.left, line.top, line.right, text.top, color, opacity);
          add(line.left, text.bottom, line.right, line.bottom, color, opacity);
          add(line.left, text.top, text.left, text.bottom, color, opacity);
          add(text.right, text.top, line.right, text.bottom, color, opacity);
          for (const box of tabs) {
            const tab = painted(box, textShift);
            add(tab.left, tab.top, tab.right, tab.bottom, color, opacity);
          }
        }
      });
    });
  }
  return gaps;
}

function isSelected(fragment: Fragment): fragment is Fragment & { selected: DOMRect } {
  return fragment.selected !== null;
}

/** Groups the text in the zone by block, from the block the range starts in, including unselected text. */
function collectBlocks(
  range: Range, host: HTMLElement, zone: PaintZone, styleOf: (el: Element) => CSSStyleDeclaration, scale: number,
): TextBlock[] {
  const doc = host.ownerDocument;
  const dpr = doc.defaultView!.devicePixelRatio;
  const blockOf = (node: Node): HTMLElement => {
    let el = node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement!;
    while (el !== host && el.parentElement && /^(inline|contents|ruby.*)$/.test(styleOf(el).display)) el = el.parentElement;
    return el;
  };
  const common = blockOf(range.commonAncestorContainer);
  const walker = doc.createTreeWalker(common, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, node => {
    if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
    const box = (node as HTMLElement).getBoundingClientRect();
    // An element without a size of its own can still have visible children.
    if (box.width && box.height && !isInZone(box, zone)) return NodeFilter.FILTER_REJECT;
    return node.nodeName === 'BR' || node.nodeName === 'IMG' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
  });
  walker.currentNode = blockOf(range.startContainer);

  const blocks = new Map<HTMLElement, TextBlock>();
  const measured = doc.createRange();
  const native = doc.getSelection();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeType === Node.TEXT_NODE ? node as Text : null;
    const [from, to] = text ? visibleSlice(text, zone, measured) : [0, 0];
    const boxes = (text ? rectsOf(text, from, to, measured) : Array.from((node as HTMLElement).getClientRects()))
      .filter(box => isInZone(box, zone));
    if (!boxes.length) continue;

    const el = blockOf(node);
    const style = styleOf(node.parentElement!);

    let selectedBoxes: DOMRect[] = [];
    let tabs: DOMRect[] = [];
    if (range.intersectsNode(node)) {
      if (!text) selectedBoxes = boxes;
      else {
        const start = Math.max(from, text === range.startContainer ? range.startOffset : 0);
        const end = Math.min(to, text === range.endContainer ? range.endOffset : text.length);
        if (start < end) {
          selectedBoxes = rectsOf(text, start, end, measured);
          if (!native?.containsNode(text, true)) tabs = tabBoxes(text, start, end, measured);
        }
      }
    }

    let block = blocks.get(el);
    if (!block) blocks.set(el, block = { el, fragments: [], endSelected: false });
    block.endSelected = text ? range.comparePoint(text, text.length) === 0 : selectedBoxes.length > 0;
    const replaced = node.nodeName === 'IMG';
    const inset = text ? roundedInset(node.parentElement!, el, styleOf, dpr) : 0;
    // `normal` is not a number. Formulas set 0, which adds no space around the text.
    const lineHeight = toLayout(style.lineHeight, scale, dpr);
    for (const box of boxes) {
      // Chromium splits a line's leading in device pixels and puts the odd one below the text.
      const top = replaced ? box.top : box.top - (Math.floor(toDevice(lineHeight - box.height, dpr) / 2) / dpr || 0);
      block.fragments.push({
        el: text ? node.parentElement! : node as HTMLElement, box, style, replaced, inset, top, bottom: replaced ? box.bottom : top + (Number.isNaN(lineHeight) ? box.height : lineHeight),
        selected: selectedBoxes.find(selected => Math.abs(selected.top - box.top) < 0.5
          && selected.left >= box.left - 0.5 && selected.right <= box.right + 0.5) ?? null,
        tabs: tabs.filter(tab => Math.abs(tab.top - box.top) < 0.5 && tab.left >= box.left - 0.5 && tab.right <= box.right + 0.5),
      });
    }
  }
  return [...blocks.values()];
}

function rectsOf(text: Text, from: number, to: number, measured: Range): DOMRect[] {
  measured.setStart(text, from);
  measured.setEnd(text, to);
  return Array.from(measured.getClientRects());
}

/** Text shorter than this is measured whole. A source viewer can hold an entire file in one text node. */
const LONG_TEXT = 2000;

/** Finds the part of a long text that is in the zone without laying out the rest: lines follow the text's order. */
function visibleSlice(text: Text, zone: PaintZone, measured: Range): [number, number] {
  if (text.length < LONG_TEXT) return [0, text.length];
  const firstWhere = (isPast: (box: DOMRect) => boolean): number => {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      let at = middle;
      let box: DOMRect | undefined;
      // Collapsed white space has no box, so ask the next character that does.
      while (at < high && !(box = rectsOf(text, at, at + 1, measured)[0])) at++;
      if (!box || isPast(box)) high = middle;
      else low = at + 1;
    }
    return low;
  };
  return [firstWhere(box => box.bottom >= zone.top), firstWhere(box => box.top > zone.bottom)];
}

function tabBoxes(text: Text, from: number, to: number, measured: Range): DOMRect[] {
  const boxes: DOMRect[] = [];
  for (let at = text.data.indexOf('\t', from); at >= 0 && at < to; at = text.data.indexOf('\t', at + 1)) {
    boxes.push(...rectsOf(text, at, at + 1, measured));
  }
  return boxes;
}

/** Chromium paints inline boxes with their top border and padding rounded to device pixels, which layout does not report. */
function roundedInset(
  el: HTMLElement, block: HTMLElement, styleOf: (el: Element) => CSSStyleDeclaration, dpr: number,
): number {
  let shift = 0;
  for (let inline = el; inline !== block; inline = inline.parentElement!) {
    const style = styleOf(inline);
    const inset = (parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop)) * dpr;
    shift += Math.round(inset) - Math.floor(inset * 64) / 64;
  }
  return shift / dpr || 0;
}

interface Row { top: number; bottom: number; fragments: Fragment[] }

/** Stacks the block's rows as layout does: each starts where the last ended and is at least the block's line height. */
function layOutRows({ el, fragments }: TextBlock, style: CSSStyleDeclaration, scale: number, dpr: number): Row[] {
  const rows: Row[] = [];
  for (const fragment of fragments) {
    const row = rows[rows.length - 1];
    const middle = (fragment.box.top + fragment.box.bottom) / 2;
    if (row && middle > row.top && middle < row.bottom) {
      row.fragments.push(fragment);
      row.top = Math.min(row.top, fragment.top);
      row.bottom = Math.max(row.bottom, fragment.bottom);
    } else rows.push({ top: fragment.top, bottom: fragment.bottom, fragments: [fragment] });
  }

  const lineHeight = toLayout(style.lineHeight, scale, dpr) || 0;
  // Other blocks can lie between the rows, or between them and the block's edges.
  const isNear = (a: number, b: number) => Math.abs(a - b) < lineHeight / 2;
  const box = el.getBoundingClientRect();
  // Collapsed borders make a table cell's edges unknown.
  const hasEdges = style.display !== 'table-cell';
  let edge = hasEdges ? box.top + toLayout(style.paddingTop, scale, dpr) + toLayout(style.borderTopWidth, scale, dpr) : NaN;
  for (const row of rows) {
    if (isNear(row.top, edge)) row.top = edge;
    edge = row.bottom = Math.max(row.bottom, row.top + lineHeight);
  }
  const last = rows[rows.length - 1];
  const bottom = box.bottom - toLayout(style.paddingBottom, scale, dpr) - toLayout(style.borderBottomWidth, scale, dpr);
  if (hasEdges && isNear(last.bottom, bottom)) last.bottom = bottom;
  return rows;
}

/** The area left visible by scrolling or clipping containers between the block and the host. */
function clipBox(block: HTMLElement, host: HTMLElement, styleOf: (el: Element) => CSSStyleDeclaration) {
  const clip = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
  for (let el: HTMLElement | null = block; el && el !== host; el = el.parentElement) {
    if (styleOf(el).overflow === 'visible') continue;
    const box = el.getBoundingClientRect();
    clip.left = Math.max(clip.left, box.left);
    clip.top = Math.max(clip.top, box.top);
    clip.right = Math.min(clip.right, box.right);
    clip.bottom = Math.min(clip.bottom, box.bottom);
  }
  return clip;
}

