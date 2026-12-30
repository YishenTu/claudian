/** Matches `--claudian-motion-enter` and `--claudian-ease-out`, which style the CSS side. */
const ENTER: KeyframeAnimationOptions = { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' };

/**
 * Fades in content that has just appeared, sliding it from `fromY` pixels away.
 *
 * Runs once from script because a CSS animation would replay for the whole transcript whenever its
 * DOM moves between hosts, as Zen mode does, and would also run for history. Layout is final from
 * the first frame, so follow and reading positions measure the settled transcript.
 */
export function playEntrance(el: HTMLElement, fromY: number): void {
  const view = el.ownerDocument.defaultView;
  // DOM test environments implement neither API.
  if (typeof el.animate !== 'function' || view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  el.animate([{ opacity: 0, translate: `0 ${fromY}px` }, { opacity: 1, translate: '0 0' }], ENTER);
}
