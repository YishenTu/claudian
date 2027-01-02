import type { Component } from 'obsidian';

import { cancelScheduledAnimationFrame, scheduleAnimationFrame, type ScheduledAnimationFrame } from '@/features/chat/utils/animationFrame';
import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';

const INLINE_MATH_SELECTOR = '.math-inline';
const SCROLLABLE_CLASS = 'claudian-math-scrollable';
const TEXT_BLOCK_SELECTOR = 'p, li, td, th, dt, dd, h1, h2, h3, h4, h5, h6, div';

interface InlineFormula {
  el: HTMLElement;
  block: HTMLElement;
}

/**
 * Lets each inline formula in `el` that is wider than its text block scroll by itself, until `scope` unloads.
 * MathJax wraps formulas only at some operators, and CSS cannot tell which ones still overflow: making every
 * formula scrollable would stop the others from wrapping with the prose.
 */
export function scrollWideInlineMath(el: HTMLElement, scope: Component): void {
  const formulas = Array.from(el.querySelectorAll<HTMLElement>(INLINE_MATH_SELECTOR)).flatMap(formulaEl => {
    const block = formulaEl.closest<HTMLElement>(TEXT_BLOCK_SELECTOR);
    return block ? [{ el: formulaEl, block }] : [];
  });
  if (formulas.length === 0) return;
  // Streaming moves the rendered nodes out of `el`, so follow a formula and observe the blocks themselves.
  scope.register(bindToOwnerDocument(formulas[0].el, doc => observeFormulas(formulas, doc)));
}

/** Blocks resize with the pane and when a hidden one is shown. */
function observeFormulas(formulas: readonly InlineFormula[], doc: Document): () => void {
  const view = doc.defaultView;
  if (!view?.ResizeObserver) return () => undefined;
  let frame: ScheduledAnimationFrame | null = null;
  // Marking changes block heights, so it waits for a frame instead of resizing inside the observer's callback.
  const observer = new view.ResizeObserver(() => {
    frame ??= scheduleAnimationFrame(() => {
      frame = null;
      markWideFormulas(formulas);
    }, view);
  });
  for (const { block } of formulas) observer.observe(block);
  return () => {
    observer.disconnect();
    if (frame) cancelScheduledAnimationFrame(frame);
  };
}

function markWideFormulas(formulas: readonly InlineFormula[]): void {
  // Measure every formula in its natural layout before changing any, for one layout pass.
  for (const { el } of formulas) el.classList.remove(SCROLLABLE_CLASS);
  const wide = formulas.filter(overflowsTextBlock);
  for (const { el } of wide) el.classList.add(SCROLLABLE_CLASS);
}

function overflowsTextBlock({ el, block }: InlineFormula): boolean {
  const bounds = block.getBoundingClientRect();
  const style = getComputedStyle(block);
  const left = bounds.left + (parseFloat(style.paddingLeft) || 0);
  const right = bounds.right - (parseFloat(style.paddingRight) || 0);
  // Subpixel rounding is not overflow.
  return Array.from(el.getClientRects()).some(line => line.right > right + 1 || line.left < left - 1);
}
