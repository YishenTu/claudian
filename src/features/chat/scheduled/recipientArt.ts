import { mountStamp } from '@/features/chat/scheduled/postageStamp';
import { drawRobot } from '@/shared/art/robot';

const CREAM = '#f4eddc';
const CREAM_SHADE = '#dccfb2';
const accent = (percent: number, other: string) => `style="fill:color-mix(in srgb,var(--interactive-accent) ${percent}%,${other})"`;
const sparkle = (x: number, y: number, size: number) =>
  `<path d="M${x} ${y - size}q0 ${size} ${size} ${size}q-${size} 0-${size} ${size}q0-${size}-${size}-${size}q${size} 0 ${size}-${size}z" fill="#f4c65d"/>`;

const NEW_SESSION = `<path d="M31 31 60 5l29 26z" fill="${CREAM_SHADE}"/><path d="M31 31h58v29H31z" fill="#c4b594"/>`
  + drawRobot(60, 32)
  + `<path d="M31 31l29 14 29-14v28a3 3 0 0 1-3 3H34a3 3 0 0 1-3-3z" fill="${CREAM}" stroke="${CREAM_SHADE}"/>`
  + `<path d="M32 61l20-20M88 61 68 41" stroke="${CREAM_SHADE}" stroke-width="1.2" fill="none"/>`
  + sparkle(99, 17, 6) + sparkle(21, 25, 4.5) + sparkle(105, 34, 3);

const letter = (turn: number, y: number, stamp: string) => `<g transform="rotate(${turn} 60 40)">`
  + `<rect x="37" y="${y}" width="46" height="30" rx="2" fill="${CREAM}" stroke="${CREAM_SHADE}"/>`
  + `<rect x="74" y="${y + 3.5}" width="5.5" height="7" rx=".6" fill="${stamp}"/>`
  + `<path d="M42 ${y + 6}h17" stroke="#8d82a3" stroke-width="1.6" stroke-linecap="round"/></g>`;

const EXISTING_SESSIONS = `<path d="M31 21a3 3 0 0 1 3-3h15l5 6h32a3 3 0 0 1 3 3v31H31z" ${accent(75, '#1d1730')}/>`
  + letter(-7, 11, '#d97757') + letter(5, 17, '#4f8f86') + letter(-1, 24, '#d97757')
  + `<path d="M29 40a3 3 0 0 1 3-3h56a3 3 0 0 1 3 3l-2 19a3 3 0 0 1-3 3H34a3 3 0 0 1-3-3z" ${accent(88, '#fff')}/>`
  + '<rect x="52" y="45" width="16" height="6" rx="1.5" fill="#fff" opacity=".55"/>';

/** Draws the robot in an unsent envelope, or a folder of letters. Decorative, as each choice is named in text. */
export function drawRecipientArt(container: HTMLElement, choice: 'new' | 'existing'): void {
  mountStamp(container, '0 0 120 66', choice === 'new' ? NEW_SESSION : EXISTING_SESSIONS);
}
