const ROBOT_EYES = {
  open: '<circle cx="-3.4" cy="-1.3" r="1.5" fill="#ffe6a3"/><circle cx="3.4" cy="-1.3" r="1.5" fill="#ffe6a3"/>',
  asleep: '<path d="M-4.8-1.2q1.3 1.3 2.6 0M2.2-1.2q1.3 1.3 2.6 0" stroke="#ffe6a3" stroke-width="1.3" fill="none" stroke-linecap="round"/>',
};
/** The robot's head, centered on a point. */
export const drawRobot = (x: number, y: number, eyes: keyof typeof ROBOT_EYES = 'open') => `<g transform="translate(${x} ${y})">`
  + '<path d="M0-9v-4" stroke="#fbf7ee" stroke-width="1.6"/><circle cy="-14" r="1.9" fill="#f4c65d"/>'
  + '<rect x="-13" y="-4" width="3.4" height="7" rx="1.4" fill="#d9d2c3"/><rect x="9.6" y="-4" width="3.4" height="7" rx="1.4" fill="#d9d2c3"/>'
  + '<rect x="-10.5" y="-9" width="21" height="17" rx="5" fill="#fbf7ee"/><rect x="-7.5" y="-5.6" width="15" height="8.6" rx="3.4" fill="#352c52"/>'
  + `${ROBOT_EYES[eyes]}</g>`;

/** Replaces a container's content with a decorative drawing, which assistive tech skips. */
export function mountDrawing(container: HTMLElement, viewBox: string, content: string, cls: string): SVGElement {
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" class="${cls}" viewBox="${viewBox}" aria-hidden="true">${content}</svg>`;
  const parsed = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
  const drawing = container.ownerDocument.importNode(parsed, true) as unknown as SVGElement;
  container.replaceChildren(drawing);
  return drawing;
}
