import { MarkdownPreviewRenderer } from 'obsidian';

const TEX_ATTRIBUTE = 'data-claudian-tex';
const CAPTURED_MATH_SELECTOR = `.math[${TEX_ATTRIBUTE}]`;

function captureMathSources(el: HTMLElement): void {
  for (const mathEl of el.querySelectorAll('.math:not(.is-loaded)')) {
    const delimiter = mathEl.classList.contains('math-block') ? '$$' : '$';
    mathEl.setAttribute(TEX_ATTRIBUTE, `${delimiter}${mathEl.textContent ?? ''}${delimiter}`);
  }
}

/**
 * Runs a synchronous `MarkdownRenderer.render` call, recording each formula's delimited TeX on its `.math` element.
 * The parser leaves the TeX as the element's text and Obsidian's math post-processor, running before `render`
 * returns once MathJax has loaded, replaces it with CHTML; a post-processor ordered first captures it, registered
 * only for this call.
 */
export function renderCapturingMath<T>(render: () => T): T {
  MarkdownPreviewRenderer.registerPostProcessor(captureMathSources, -1);
  try {
    return render();
  } finally {
    MarkdownPreviewRenderer.unregisterPostProcessor(captureMathSources);
  }
}

/** Whether `range` touches a captured formula inside `rootEl`. */
export function rangeHasMath(range: Range, rootEl: HTMLElement): boolean {
  return Array.from(rootEl.querySelectorAll(CAPTURED_MATH_SELECTOR)).some(mathEl => range.intersectsNode(mathEl));
}

/**
 * The selected text with each captured formula as its TeX, laid out by `innerText`; null when the selection holds
 * no captured formula, so callers keep native behavior. A partly selected formula counts whole.
 */
export function getSelectionTextWithMath(selection: Selection | null, rootEl: HTMLElement): string | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const common = range.commonAncestorContainer;
  if (!rootEl.contains(common) || !rangeHasMath(range, rootEl)) return null;
  const commonEl = common.nodeType === Node.ELEMENT_NODE ? common as Element : common.parentElement;
  const enclosingMath = commonEl?.closest(CAPTURED_MATH_SELECTOR);
  if (enclosingMath) return enclosingMath.getAttribute(TEX_ATTRIBUTE);

  // Partly selected elements clone with their attributes, so a partly selected formula keeps its TeX.
  const fragment = range.cloneContents();
  for (const mathEl of fragment.querySelectorAll(CAPTURED_MATH_SELECTOR)) {
    mathEl.textContent = mathEl.getAttribute(TEX_ATTRIBUTE);
  }
  // `innerText` separates the rendered blocks (a blank line after paragraphs, tabs between table cells), so it
  // needs a rendered, off-screen copy; the plugin's class-scoped styles still reach the cloned elements.
  const doc = rootEl.ownerDocument;
  const view = doc.defaultView;
  const holder = doc.body.createDiv({ cls: 'claudian-math-copy-measure' });
  // The clones lose their live ancestors, so they start from the selection's own selectability.
  holder.classList.toggle('is-selectable', !!commonEl && view?.getComputedStyle(commonEl).userSelect !== 'none');
  holder.append(fragment);
  try {
    // Native selection text leaves out text the host makes unselectable, such as message chrome.
    const unselectable: Text[] = [];
    const walker = doc.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement && view?.getComputedStyle(node.parentElement).userSelect === 'none') {
        unselectable.push(node as Text);
      }
    }
    for (const text of unselectable) text.remove();
    return holder.innerText;
  } finally {
    holder.remove();
  }
}

/**
 * Copies selections holding rendered formulas from `rootEl` as plain text with TeX. Only `text/plain` is written:
 * the HTML flavor would carry textless glyph markup, and Obsidian's HTML-to-Markdown paste would escape TeX.
 */
export function registerMathCopyHandler(rootEl: HTMLElement): () => void {
  const onCopy = (event: ClipboardEvent): void => {
    if (!event.clipboardData) return;
    const text = getSelectionTextWithMath(rootEl.ownerDocument.getSelection(), rootEl);
    if (text === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  };
  rootEl.addEventListener('copy', onCopy);
  return () => rootEl.removeEventListener('copy', onCopy);
}
