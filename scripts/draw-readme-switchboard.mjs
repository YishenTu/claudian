// Draws the README's switchboard from the settings robot and `assets/agents`: `node scripts/draw-readme-switchboard.mjs`.
// GitHub strips inline SVG and styles from a README, so the board is one linked image per agent and theme, side by side.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { drawRobot } from '../src/shared/art/robot.ts';

const root = path.join(import.meta.dirname, '..');
const output = path.join(root, 'assets/switchboard');
const agents = [
  ['antigravity', 'Antigravity CLI'],
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['deepseek', 'DeepSeek Harness'],
  ['grok', 'Grok Build'],
  ['opencode', 'OpenCode'],
  ['pi', 'Pi'],
];
const themes = {
  dark: { text: '#dadada', surface: '#232323' },
  light: { text: '#222222', surface: '#ffffff' },
};

const width = 720;
const height = 172;
const boardTop = 32;
const railTop = boardTop + 14;
const railEnd = width - 36;
const column = width / agents.length;

const channels = color => [1, 3, 5].map(start => parseInt(color.slice(start, start + 2), 16));
const round = value => +value.toFixed(3);

/** An agent's logo without its tile, centered on the socket. The files center it in 64 px; the socket is 38 px. */
function drawLogo(id, theme) {
  const file = readFileSync(path.join(root, 'assets/agents', `${id}.svg`), 'utf8').trim();
  let logo = file.match(/<rect[^>]*\/>(<svg[\s\S]*<\/svg>)<\/svg>$/)[1];
  if (theme === 'light') {
    logo = logo.replace('color="#fff"', 'color="#1f1f1f"').replace('#F1ECEC', '#211E1E').replace('"#4B4646"', '"#CFCECD"');
  }
  return `<g transform="translate(-17 48) scale(.53125)">${logo}</g>`;
}

function drawTheme(theme) {
  const { text, surface } = themes[theme];
  const base = channels(surface);
  const ink = share => `#${channels(text)
    .map((value, index) => Math.round(value * share + base[index] * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
  const cord = 'M0 5C-7 14 7 24 0 35';
  const styles = `.name{fill:${ink(.85)};font:500 11px -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;text-anchor:middle}`
    + `.cord,.lead,.signal{stroke:${ink(.52)};stroke-width:2.8;stroke-linecap:round}`
    + '.signal{stroke:#f4c65d;stroke-dasharray:7 193;opacity:0}'
    + '@media (prefers-reduced-motion:no-preference){.signal{animation:signal 8.4s ease-in-out infinite}}'
    + '@keyframes signal{0%{stroke-dashoffset:7;opacity:1}10%{stroke-dashoffset:-100;opacity:1}10.1%,to{stroke-dashoffset:-100;opacity:0}}';
  const board = `<rect x=".5" y="${boardTop + .5}" width="${width - 1}" height="${height - boardTop - 1}" rx="12" fill="${ink(.05)}" stroke="${ink(.14)}"/>
<rect x="36" y="${railTop}" width="${railEnd - 36}" height="14" rx="5" fill="${ink(.15)}"/>`;
  // Cream on a light page needs an edge.
  const edge = theme === 'light' ? ' style="filter:drop-shadow(0 0 .8px rgb(0 0 0/45%))"' : '';
  const robot = `<g transform="translate(${railEnd - 4} ${railTop - 12})"><path class="lead" d="M14 1.5C14 11 33 6 32 17C31 27 17 19 8 19"/><rect x="2" y="14" width="7" height="10" rx="2" fill="${ink(.34)}"/></g>
<g transform="translate(${railEnd + 10} ${railTop - 22}) scale(1.333)"${edge}>${drawRobot(0, 0)}</g>
`;

  agents.forEach(([id, name], index) => {
    const port = `<g transform="translate(${+(column * (index + .5)).toFixed(2)} ${railTop + 14})"><circle cy="-7" r="2" fill="#f4c65d"/>`
      + `<path d="${cord}" class="cord"/><path d="${cord}" class="signal" pathLength="100" style="animation-delay:${(index * .7).toFixed(1)}s"/>`
      + `<rect x="-5" y="-2" width="10" height="7" rx="2" fill="${ink(.34)}"/>`
      + `<rect x="-19" y="45" width="38" height="38" rx="10" fill="${ink(.12)}" stroke="${ink(.2)}"/>`
      + `<g transform="translate(0 38) scale(.8)"><rect x="-8" y="-4" width="16" height="17" rx="4" fill="${ink(.72)}"/>`
      + `<path d="M-4 2h8M-4 6h8" stroke="${surface}" stroke-width="1.2" opacity=".5"/></g>`
      + `${drawLogo(id, theme)}<text y="100" class="name">${name}</text></g>`;
    // Each image shows its column of the whole board. Stretching it to the exact box leaves no gap between neighbors.
    writeFileSync(path.join(output, `${id}-${theme}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" width="${round(column)}" height="${height}" viewBox="${round(column * index)} 0 ${round(column)} ${height}" preserveAspectRatio="none" fill="none">
<title>${name}</title>
<style>${styles}</style>
${board}
${index === agents.length - 1 ? robot : ''}${port}
</svg>
`);
  });
}

mkdirSync(output, { recursive: true });
for (const theme of Object.keys(themes)) drawTheme(theme);
