import { formatDate, formatTime, minutesOf } from '@/features/chat/scheduled/scheduleDates';

/** The stamp's paper; the picture sits inside it above the caption, and the postmark overlaps its left edge. */
const PAPER = { x: 72, y: 6, width: 66, height: 84 };
const PICTURE = { x: PAPER.x + 7, y: PAPER.y + 7, width: PAPER.width - 14, height: PAPER.height - 24 };
/** The stamp beside a task has no caption, so its paper ends an even margin below the picture. */
const TASK_PAPER = { ...PAPER, height: PICTURE.height + 14 };
const PAPER_TILT = 'rotate(3 105 48)';
const SKIES = {
  dawn: ['#f7b58c', '#f9dcb4'],
  day: ['#7fb8dc', '#d3eaf0'],
  dusk: ['#6a4f8f', '#f09a6a'],
  night: ['#1d2149', '#474a86'],
} as const;
const STARS = [[7, 7], [17, 14], [29, 6], [41, 11], [46, 21], [10, 24]];

let nextStampId = 0;

function skyAt(hour: number): keyof typeof SKIES {
  if (hour >= 5 && hour < 9) return 'dawn';
  if (hour >= 9 && hour < 17) return 'day';
  if (hour >= 17 && hour < 20) return 'dusk';
  return 'night';
}

const paperRect = (attributes: string, { x, y, width, height } = PAPER) =>
  `<rect x="${x}" y="${y}" width="${width}" height="${height}" ${attributes}/>`;

/** Evenly spaced holes around the paper, one on every corner. */
function perforations({ x, y, width, height }: typeof PAPER): string {
  const across = Array.from({ length: 11 }, (_, i) => x + width * i / 10);
  const down = Array.from({ length: 12 }, (_, i) => y + height * (i + 1) / 13);
  return [
    ...across.flatMap(hole => [[hole, y], [hole, y + height]]),
    ...down.flatMap(hole => [[x, hole], [x + width, hole]]),
  ].map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="2.05"/>`).join('');
}

/** The sun crosses the picture through the day, and the moon through the night. */
function skyObject(hour: number, sky: string): string {
  const night = skyAt(hour) === 'night';
  const progress = night ? ((hour + 4) % 24) / 9 : (hour - 5) / 15;
  const x = PICTURE.x + 7 + (PICTURE.width - 14) * progress;
  const y = PICTURE.y + 31 - Math.sin(Math.PI * progress) * 21;
  if (!night) return `<circle cx="${x}" cy="${y}" r="10" fill="#fff" opacity=".22"/><circle cx="${x}" cy="${y}" r="6" fill="#fff1cb"/>`;
  const stars = STARS.map(([dx, dy], i) => `<circle cx="${PICTURE.x + dx}" cy="${PICTURE.y + dy}" r="${i % 2 ? 0.6 : 0.9}"/>`).join('');
  return `<g fill="#fff" opacity=".85">${stars}</g><circle cx="${x}" cy="${y}" r="5.5" fill="#f6edcf"/>`
    + `<circle cx="${x + 2.6}" cy="${y - 1.8}" r="4.7" fill="${sky}"/>`;
}

const CENTER_X = PICTURE.x + PICTURE.width / 2;
const GROUND_Y = PICTURE.y + PICTURE.height;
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
const ENVELOPE = `<g transform="translate(${CENTER_X + 9} ${GROUND_Y - 11}) rotate(-8)">`
  + '<rect x="-7" y="-4.6" width="14" height="9.2" rx="1" fill="#fff" stroke="#352c52" stroke-width=".8"/>'
  + '<path d="M-6.6-4.2 0 .8 6.6-4.2" fill="none" stroke="#352c52" stroke-width=".8"/>'
  + '</g>';

/** The ink is drawn once for the letter and once for the stamp, whose paper needs a darker one in dark themes. */
function postmark(id: string, ink: 'letter' | 'paper'): string {
  const waves = [37, 43.5, 50].map(y => `<path d="M74 ${y}q5.5-5 11 0t11 0t11 0t11 0t11 0" stroke-width="1.4" opacity=".7"/>`).join('');
  const arc = `${id}-arc-${ink}`;
  return `<g class="claudian-stamp-postmark claudian-stamp-postmark--${ink}">`
    + `<g class="claudian-stamp-ink" filter="url(#${id}-worn)"><circle cx="42" cy="46" r="31" stroke-width="1.8"/><circle cx="42" cy="46" r="22" stroke-width=".9"/>${waves}</g>`
    + `<path id="${arc}" d="M17.8 46a24.2 24.2 0 0 1 48.4 0" fill="none"/>`
    + `<text font-size="5.6" font-weight="700" letter-spacing="1.7"><textPath href="#${arc}" startOffset="50%">CLAUDIAN</textPath></text>`
    + '<text x="42" y="74.2" font-size="5.5" data-part="mark"/>'
    + '<text x="42" y="38.4" font-size="6.6" font-weight="700" letter-spacing=".5" data-part="day"/>'
    + '<text x="42" y="50.4" font-size="12.6" font-weight="750" letter-spacing="-.3" data-part="time"/>'
    + '<text x="42" y="58.8" font-size="6.6" font-weight="700" letter-spacing=".4" data-part="date"/></g>';
}

/** The perforated paper with its picture of that time of day, and the definitions they need. */
function drawPaper(id: string, date: Date, paper: typeof PAPER): { defs: string; art: string } {
  const hour = minutesOf(date) / 60;
  const night = skyAt(hour) === 'night';
  const [sky, horizon] = SKIES[skyAt(hour)];
  const hill = (accent: number) => `style="fill:color-mix(in srgb,var(--interactive-accent) ${accent}%,${night ? '#0f1130' : '#2b2350'})"`;
  return {
    defs: `<linearGradient id="${id}-sky" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${sky}"/><stop offset=".85" stop-color="${horizon}"/></linearGradient>`
      + `<mask id="${id}-paper">${paperRect('fill="#fff"', paper)}${perforations(paper)}</mask>`
      + `<clipPath id="${id}-picture"><rect x="${PICTURE.x}" y="${PICTURE.y}" width="${PICTURE.width}" height="${PICTURE.height}" rx="1.5"/></clipPath>`,
    art: `<g class="claudian-stamp-shadow"><g mask="url(#${id}-paper)">${paperRect('fill="#f3eddf"', paper)}</g></g>`
      + `<g clip-path="url(#${id}-picture)"><rect x="${PICTURE.x}" y="${PICTURE.y}" width="${PICTURE.width}" height="${PICTURE.height}" fill="url(#${id}-sky)"/>`
      + skyObject(hour, sky)
      + `<path d="M${PICTURE.x} ${GROUND_Y - 17}q13-11 27-3t25-5v26H${PICTURE.x}z" ${hill(55)}/>${drawRobot(CENTER_X, GROUND_Y - 22, night ? 'asleep' : 'open')}`
      + `<path d="M${PICTURE.x} ${GROUND_Y - 7}q17-9 32-3t20-2v14H${PICTURE.x}z" ${hill(88)}/>${ENVELOPE}</g>`,
  };
}

export function mountStamp(container: HTMLElement, viewBox: string, content: string): SVGElement {
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" class="claudian-stamp" viewBox="${viewBox}" aria-hidden="true">${content}</svg>`;
  const parsed = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
  const stamp = container.ownerDocument.importNode(parsed, true) as unknown as SVGElement;
  container.replaceChildren(stamp);
  return stamp;
}

/** Draws a task's stamp for a list, showing its time of day. Decorative, as the time is in text beside it. */
export function drawTaskStamp(container: HTMLElement, date: Date): void {
  const { x, y, width, height } = TASK_PAPER;
  const { defs, art } = drawPaper(`claudian-stamp-${nextStampId++}`, date, TASK_PAPER);
  mountStamp(container, `${x} ${y} ${width} ${height}`, `<defs>${defs}</defs>${art}`);
}

/**
 * Draws a postage stamp for the time: its picture shows that time of day, and its postmark says when and whether it repeats.
 * Decorative; the time is in text beside it.
 */
export function drawPostageStamp(container: HTMLElement, date: Date, repeats = false): void {
  const id = `claudian-stamp-${nextStampId++}`;
  const { defs, art } = drawPaper(id, date, PAPER);
  const stamp = mountStamp(container, '0 0 146 104', `<defs>${defs}`
    + `<clipPath id="${id}-on">${paperRect(`transform="${PAPER_TILT}"`)}</clipPath>`
    + `<mask id="${id}-off"><rect x="-10" y="-10" width="160" height="130" fill="#fff"/>${paperRect(`transform="${PAPER_TILT}"`)}</mask>`
    // Uneven ink, as from a worn hand stamp.
    + `<filter id="${id}-worn" x="-10%" y="-10%" width="120%" height="120%"><feTurbulence type="fractalNoise" baseFrequency=".55" numOctaves="2" seed="7" result="n"/>`
    + '<feDisplacementMap in="SourceGraphic" in2="n" scale="1.3" result="d"/><feColorMatrix in="n" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -4 3.1" result="a"/>'
    + '<feComposite in="d" in2="a" operator="in"/></filter></defs>'
    + `<g class="claudian-stamp-tilt">${art}`
    + `<text class="claudian-stamp-caption" x="${PICTURE.x + 1}" y="${PAPER.y + PAPER.height - 7.2}" font-size="5.2" font-weight="700" letter-spacing=".9">CLAUDIAN</text>`
    + `<text class="claudian-stamp-caption claudian-stamp-caption--end" x="${PICTURE.x + PICTURE.width - 1}" y="${PAPER.y + PAPER.height - 6.6}" font-size="7.5" font-weight="700">1</text></g>`
    + `<g mask="url(#${id}-off)">${postmark(id, 'letter')}</g><g clip-path="url(#${id}-on)">${postmark(id, 'paper')}</g>`);
  const text = {
    mark: repeats ? '↻' : '★',
    day: formatDate(date, { weekday: 'short' }).toLocaleUpperCase(),
    time: formatTime(date),
    date: formatDate(date, { day: 'numeric', month: 'short' }).toLocaleUpperCase(),
  };
  for (const [part, value] of Object.entries(text)) {
    stamp.querySelectorAll(`[data-part="${part}"]`).forEach((el) => { el.textContent = value; });
  }
}
