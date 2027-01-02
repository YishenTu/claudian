import type { Component } from 'obsidian';

import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';

const INLINE_MATH_SELECTOR = '.math-inline';
const SCROLLABLE_CLASS = 'claudian-math-scrollable';
const TEXT_BLOCK_SELECTOR = 'p, li, td, th, dt, dd, h1, h2, h3, h4, h5, h6, div';

/**
 * Lets each inline formula in `el` that is wider than its text block scroll by itself, until `scope` unloads.
 * MathJax wraps formulas only at some operators, and CSS cannot tell which ones still overflow: making every
 * formula scrollable would stop the others from wrapping with the prose.
 */
export function scrollWideInlineMath(el: HTMLElement, scope: Component): void {
  const formulas = Array.from(el.querySelectorAll<HTMLElement>(INLINE_MATH_SELECTOR));
  if (formulas.length === 0) return;
  // Streaming moves the rendered nodes out of `el`, so follow a formula and observe the blocks themselves.
  scope.register(bindToOwnerDocument(formulas[0], doc => observeFormulas(formulas, doc)));
}

/** Blocks resize with the pane and when a hidden one is shown. */
function observeFormulas(formulas: readonly HTMLElement[], doc: Document): () => void {
  const view = doc.defaultView;
  if (!view?.ResizeObserver) return () => undefined;
  let frame: number | null = null;
  // Marking changes block heights, so it waits for a frame instead of resizing inside the observer's callback.
  const observer = new view.ResizeObserver(() => {
    frame ??= view.requestAnimationFrame(() => {
      frame = null;
      markWideFormulas(formulas);
    });
  });
  for (const block of new Set(formulas.map(textBlockOf))) if (block) observer.observe(block);
  return () => {
    observer.disconnect();
    if (frame !== null) view.cancelAnimationFrame(frame);
  };
}

function textBlockOf(formula: HTMLElement): HTMLElement | null {
  return formula.closest<HTMLElement>(TEXT_BLOCK_SELECTOR);
}

function markWideFormulas(formulas: readonly HTMLElement[]): void {
  // Measure every formula in its natural layout before changing any, for one layout pass.
  for (const formula of formulas) formula.classList.remove(SCROLLABLE_CLASS);
  const wide = formulas.filter(overflowsTextBlock);
  for (const formula of wide) formula.classList.add(SCROLLABLE_CLASS);
}

function overflowsTextBlock(formula: HTMLElement): boolean {
  const block = textBlockOf(formula);
  const view = formula.ownerDocument.defaultView;
  if (!block || !view) return false;
  const bounds = block.getBoundingClientRect();
  const style = view.getComputedStyle(block);
  const left = bounds.left + (parseFloat(style.paddingLeft) || 0);
  const right = bounds.right - (parseFloat(style.paddingRight) || 0);
  // Subpixel rounding is not overflow.
  return Array.from(formula.getClientRects()).some(line => line.right > right + 1 || line.left < left - 1);
}
