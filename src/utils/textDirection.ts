/** Whether an element lays its content out from right to left. */
export function isRTL(el: HTMLElement): boolean {
  return el.ownerDocument.defaultView?.getComputedStyle(el).direction === 'rtl';
}
