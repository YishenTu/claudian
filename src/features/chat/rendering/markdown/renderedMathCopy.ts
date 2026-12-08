import { extractMarkdownMath, type MarkdownMathExpression } from '@/utils/markdownMath';

const MATH_TEX_ATTRIBUTE = 'data-claudian-math-tex';
const MATH_ROOT_SELECTOR = '.math, mjx-container';
const SKIPPED_ELEMENT_SELECTOR = [
  'script',
  'style',
  'noscript',
  '[hidden]',
  '.claudian-message-actions',
  '.claudian-text-copy-btn',
  '.copy-code-button',
  '.claudian-code-lang-label',
  '.claudian-code-copy-status',
  '.claudian-branch-marker',
  '.claudian-message-timestamp',
  '.claudian-response-throughput',
  '.claudian-message-quote-btn',
].join(', ');
const EDITABLE_TARGET_SELECTOR = 'input, textarea, [contenteditable=""], [contenteditable="true"]';

const PARAGRAPH_BREAK_TAGS = new Set([
  'ARTICLE',
  'BLOCKQUOTE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'UL',
]);

const LINE_BREAK_TAGS = new Set([
  'DD',
  'DIV',
  'DT',
  'FIGCAPTION',
  'LI',
  'TR',
]);

const STRUCTURAL_CONTAINER_TAGS = new Set([
  'OL',
  'TABLE',
  'TBODY',
  'TFOOT',
  'THEAD',
  'TR',
  'UL',
]);

function isDisplayMathElement(element: Element): boolean {
  return element.classList.contains('math-block')
    || element.getAttribute('display') === 'true'
    || element.querySelector('mjx-container[display="true"]') !== null
    || element.querySelector('script[type="math/tex; mode=display"]') !== null;
}

function collectMathElements(root: ParentNode): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (const candidate of root.querySelectorAll<HTMLElement>(MATH_ROOT_SELECTOR)) {
    const parentMath = candidate.parentElement?.closest(MATH_ROOT_SELECTOR);
    if (parentMath && root.contains(parentMath)) continue;
    result.push(candidate);
  }
  return result;
}

function applyAlignedAnnotations(
  elements: readonly HTMLElement[],
  expressions: readonly MarkdownMathExpression[],
): void {
  if (elements.length === 0 || elements.length !== expressions.length) return;
  for (let index = 0; index < elements.length; index += 1) {
    if (isDisplayMathElement(elements[index]) !== expressions[index].display) return;
  }
  for (let index = 0; index < elements.length; index += 1) {
    elements[index].setAttribute(MATH_TEX_ATTRIBUTE, expressions[index].source);
  }
}

/**
 * Attaches normalized TeX source strings to rendered math elements inside `container`
 * right after Obsidian renders `markdown`. Footnotes are matched separately when present
 * because Obsidian moves footnote content to `<section class="footnotes">`.
 */
export function annotateRenderedMath(container: HTMLElement, markdown: string): void {
  if (!markdown.includes('$')) return;
  const mathElements = collectMathElements(container);
  if (mathElements.length === 0) return;
  const expressions = extractMarkdownMath(markdown);
  if (expressions.length === 0) return;

  const hasFootnoteMath = mathElements.some(el => el.closest('section.footnotes') !== null);
  if (!hasFootnoteMath) {
    applyAlignedAnnotations(mathElements, expressions);
    return;
  }

  applyAlignedAnnotations(
    mathElements.filter(el => el.closest('section.footnotes') === null),
    expressions.filter(expr => !expr.inFootnote),
  );
  applyAlignedAnnotations(
    mathElements.filter(el => el.closest('section.footnotes') !== null),
    expressions.filter(expr => expr.inFootnote),
  );
}

function delimitTex(raw: string, display: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (display) {
    return trimmed.startsWith('$$') && trimmed.endsWith('$$') ? trimmed : `$$${trimmed}$$`;
  }
  return trimmed.startsWith('$') && trimmed.endsWith('$') ? trimmed : `$${trimmed}$`;
}

/** Reads the TeX command associated with a rendered math element, if available. */
export function getMathElementTex(element: Element): string | null {
  const direct = element.getAttribute(MATH_TEX_ATTRIBUTE);
  if (direct !== null) return direct;

  const annotation = element.querySelector('annotation[encoding="application/x-tex"]');
  if (annotation?.textContent?.trim()) {
    return delimitTex(annotation.textContent, isDisplayMathElement(element));
  }

  const script = element.querySelector('script[type^="math/tex"]');
  if (script?.textContent?.trim()) {
    const display = script.getAttribute('type')?.includes('display') === true || isDisplayMathElement(element);
    return delimitTex(script.textContent, display);
  }

  return null;
}

function closestMathWithTex(node: Node, rootEl?: HTMLElement): Element | null {
  let cursor = node.nodeType === 1 ? node as Element : node.parentElement;
  let matched: Element | null = null;
  while (cursor) {
    if (rootEl && !rootEl.contains(cursor)) break;
    if (cursor.matches(MATH_ROOT_SELECTOR) && getMathElementTex(cursor) !== null) {
      matched = cursor;
    }
    cursor = cursor.parentElement;
  }
  return matched;
}

function rangeIncludesMathTail(doc: Document, mathEl: Element, container: Node, offset: number): boolean {
  const tail = doc.createRange();
  tail.selectNodeContents(mathEl);
  tail.setStart(container, offset);
  if (tail.collapsed) return false;
  return mathEl.textContent ? tail.toString().length > 0 : true;
}

function rangeIncludesMathHead(doc: Document, mathEl: Element, container: Node, offset: number): boolean {
  const head = doc.createRange();
  head.selectNodeContents(mathEl);
  head.setEnd(container, offset);
  if (head.collapsed) return false;
  return mathEl.textContent ? head.toString().length > 0 : true;
}

function fragmentHasMathWithTex(fragment: DocumentFragment): boolean {
  for (const el of collectMathElements(fragment)) {
    if (getMathElementTex(el) !== null) return true;
  }
  return false;
}

interface SerializeState {
  output: string;
  pendingNewlines: number;
  hasContent: boolean;
}

function requestNewlines(state: SerializeState, count: number): void {
  if (state.hasContent) {
    state.pendingNewlines = Math.max(state.pendingNewlines, count);
  }
}

function emitText(state: SerializeState, text: string): void {
  if (!text) return;
  if (state.pendingNewlines > 0) {
    state.output += '\n'.repeat(state.pendingNewlines);
    state.pendingNewlines = 0;
  }
  state.output += text;
  state.hasContent = true;
}

function emitHardBreak(state: SerializeState): void {
  if (state.pendingNewlines > 0) {
    state.output += '\n'.repeat(state.pendingNewlines);
    state.pendingNewlines = 0;
  }
  state.output += '\n';
  state.hasContent = true;
}

function isBlockElement(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const tag = (node as Element).tagName;
  return PARAGRAPH_BREAK_TAGS.has(tag) || LINE_BREAK_TAGS.has(tag) || tag === 'HR';
}

function serializeChildren(
  parent: ParentNode,
  state: SerializeState,
  preserveWhitespace: boolean,
): void {
  const parentIsStructural = parent.nodeType === 1 && STRUCTURAL_CONTAINER_TAGS.has((parent as Element).tagName);
  const children = Array.from(parent.childNodes);
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (child.nodeType === 3) {
      const data = (child as Text).data;
      if (preserveWhitespace) {
        emitText(state, data);
        continue;
      }
      if (parentIsStructural && /^[ \t\r\n\f]*$/.test(data)) continue;
      const collapsed = data.replace(/[ \t\r\n\f]+/g, ' ');
      if (collapsed === ' ') {
        const prev = children[index - 1];
        const next = children[index + 1];
        const adjacentToBlock = (prev !== undefined && isBlockElement(prev))
          || (next !== undefined && isBlockElement(next));
        if (adjacentToBlock || state.pendingNewlines > 0) continue;
        if (!state.hasContent && /[\r\n]/.test(data)) continue;
        if (state.hasContent && (state.output.endsWith(' ') || state.output.endsWith('\n'))) continue;
      }
      if (state.pendingNewlines > 0 && collapsed.startsWith(' ')) {
        emitText(state, collapsed.slice(1));
      } else {
        emitText(state, collapsed);
      }
      continue;
    }

    if (child.nodeType !== 1) continue;
    serializeElement(child as Element, state, preserveWhitespace);
  }
}

function serializeTableRow(row: Element, state: SerializeState): void {
  requestNewlines(state, 1);
  let emittedCell = false;
  for (const child of Array.from(row.children)) {
    if (child.matches(SKIPPED_ELEMENT_SELECTOR)) continue;
    if (child.tagName === 'TD' || child.tagName === 'TH') {
      if (emittedCell) emitText(state, '\t');
      serializeChildren(child, state, false);
      emittedCell = true;
    } else {
      serializeElement(child, state, false);
    }
  }
  requestNewlines(state, 1);
}

function serializeElement(element: Element, state: SerializeState, preserveWhitespace: boolean): void {
  if (element.matches(SKIPPED_ELEMENT_SELECTOR)) return;

  if (element.matches(MATH_ROOT_SELECTOR)) {
    const tex = getMathElementTex(element);
    if (tex !== null) {
      const isBlockContainer = element.tagName === 'DIV';
      if (isBlockContainer) requestNewlines(state, 2);
      emitText(state, tex);
      if (isBlockContainer) requestNewlines(state, 2);
      return;
    }
  }

  const tag = element.tagName;
  if (tag === 'BR') {
    emitHardBreak(state);
    return;
  }
  if (tag === 'HR') {
    requestNewlines(state, 2);
    return;
  }
  if (tag === 'PRE') {
    requestNewlines(state, 2);
    serializeChildren(element, state, true);
    requestNewlines(state, 2);
    return;
  }
  if (tag === 'TR') {
    serializeTableRow(element, state);
    return;
  }
  if (PARAGRAPH_BREAK_TAGS.has(tag)) {
    requestNewlines(state, 2);
    serializeChildren(element, state, preserveWhitespace);
    requestNewlines(state, 2);
    return;
  }
  if (LINE_BREAK_TAGS.has(tag)) {
    requestNewlines(state, 1);
    serializeChildren(element, state, preserveWhitespace);
    requestNewlines(state, 1);
    return;
  }

  serializeChildren(element, state, preserveWhitespace);
}

function serializeFragmentWithMath(fragment: DocumentFragment): string {
  const state: SerializeState = { output: '', pendingNewlines: 0, hasContent: false };
  serializeChildren(fragment, state, false);
  return state.output;
}

function extractRangeTextWithMath(range: Range, rootEl?: HTMLElement): string | null {
  if (range.collapsed) return null;
  if (rootEl && !rootEl.contains(range.commonAncestorContainer)) return null;

  const doc = range.startContainer.ownerDocument;
  if (!doc) return null;

  const startMath = closestMathWithTex(range.startContainer, rootEl);
  const endMath = closestMathWithTex(range.endContainer, rootEl);
  if (startMath && startMath === endMath) {
    return getMathElementTex(startMath);
  }

  const effectiveRange = range.cloneRange();
  if (startMath) {
    if (rangeIncludesMathTail(doc, startMath, range.startContainer, range.startOffset)) {
      effectiveRange.setStartBefore(startMath);
    } else {
      effectiveRange.setStartAfter(startMath);
    }
  }
  if (endMath) {
    if (rangeIncludesMathHead(doc, endMath, range.endContainer, range.endOffset)) {
      effectiveRange.setEndAfter(endMath);
    } else {
      effectiveRange.setEndBefore(endMath);
    }
  }
  if (effectiveRange.collapsed) return null;

  const fragment = effectiveRange.cloneContents();
  if (!fragmentHasMathWithTex(fragment)) return null;
  return serializeFragmentWithMath(fragment);
}

/**
 * Returns selected text with rendered math formulas replaced by their TeX commands,
 * or `null` when the selection does not intersect any rendered math with TeX metadata.
 */
export function extractSelectionTextWithMath(selection: Selection | null, rootEl?: HTMLElement): string | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  if (selection.rangeCount === 1) {
    return extractRangeTextWithMath(selection.getRangeAt(0), rootEl);
  }

  const parts: string[] = [];
  let hasMath = false;
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    const extracted = extractRangeTextWithMath(range, rootEl);
    if (extracted !== null) {
      hasMath = true;
      parts.push(extracted);
    } else {
      parts.push(range.toString());
    }
  }
  return hasMath ? parts.join('') : null;
}

function isEditableTarget(target: EventTarget | null, rootEl: HTMLElement): boolean {
  const NodeConstructor = rootEl.ownerDocument.defaultView?.Node ?? Node;
  if (!(target instanceof NodeConstructor)) return false;
  const element = target.nodeType === 1 ? target as Element : target.parentElement;
  return element?.closest(EDITABLE_TARGET_SELECTOR) !== null;
}

/**
 * Intercepts copy events within `rootEl` when the active selection contains rendered math,
 * writing plain text with TeX commands instead of rendered glyph characters.
 */
export function registerMathCopyHandler(rootEl: HTMLElement): () => void {
  const onCopy = (event: ClipboardEvent): void => {
    if (!event.clipboardData || isEditableTarget(event.target, rootEl)) return;
    const selection = rootEl.ownerDocument.getSelection();
    const text = extractSelectionTextWithMath(selection, rootEl);
    if (text === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  };
  rootEl.addEventListener('copy', onCopy);
  return () => rootEl.removeEventListener('copy', onCopy);
}
