/** The color `getComputedStyle` reports for a highlighted element, which jsdom cannot resolve. */
export const HIGHLIGHT_COLOR = 'rgb(1, 2, 3)';

/**
 * CSS Custom Highlight capability absent from jsdom. Tracks real ranges; it does not render geometry.
 * Each window has its own registry; pass a pop-out's window to install one there.
 */
export function installBrowserHighlights(win?: Window) {
  class BrowserHighlight extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges); }
    get ranges(): Range[] { return [...this]; }
  }
  const highlights = new Map<string, BrowserHighlight>();
  const target = win ?? window;
  const computed = target.getComputedStyle.bind(target);
  const getComputedStyle = (el: Element, pseudo?: string | null): CSSStyleDeclaration =>
    pseudo?.startsWith('::highlight(') ? { backgroundColor: HIGHLIGHT_COLOR } as CSSStyleDeclaration : computed(el, pseudo);
  if (win) {
    Object.assign(win, { CSS: { highlights }, Highlight: BrowserHighlight, getComputedStyle });
    return highlights;
  }
  vi.stubGlobal('CSS', { ...globalThis.CSS, highlights });
  vi.stubGlobal('Highlight', BrowserHighlight);
  vi.stubGlobal('getComputedStyle', getComputedStyle);
  return highlights;
}
