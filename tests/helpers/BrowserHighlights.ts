/**
 * CSS Custom Highlight capability absent from jsdom. Tracks real ranges; it does not render geometry.
 * Each window has its own registry; pass a pop-out's window to install one there.
 */
export function installBrowserHighlights(win?: Window) {
  class BrowserHighlight {
    constructor(...ranges: Range[]) { this.ranges = ranges; }
    readonly ranges: Range[];
  }
  const highlights = new Map<string, BrowserHighlight>();
  if (win) {
    Object.assign(win, { CSS: { highlights }, Highlight: BrowserHighlight });
    return highlights;
  }
  vi.stubGlobal('CSS', { ...globalThis.CSS, highlights });
  vi.stubGlobal('Highlight', BrowserHighlight);
  return highlights;
}
