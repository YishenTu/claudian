/**
 * Scoped to the sandbox document, which cannot inherit the vault stylesheet. Controls use the text color, so the
 * palette is left to the data.
 */
export const widgetStyles = `html, body { margin: 0; background: transparent; }
body {
  --soft: color-mix(in srgb, var(--text) 5%, var(--surface));
  --track: light-dark(color-mix(in srgb, var(--text) 8%, var(--surface)), color-mix(in srgb, var(--text) 12%, var(--surface)));
  display: flow-root; color: var(--text); font-family: var(--font); font-size: var(--font-size); line-height: 1.5; }
* { box-sizing: border-box; scrollbar-width: none; }
#claudian-widget-root > :first-child { margin-top: 0; }
.w-card {
  padding: 18px 20px;
  border: 1px solid var(--border);
  border-radius: calc(var(--radius, 8px) + 6px);
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.w-card:where(:not(:has(.w-plot))) { max-width: 32em; }
.w-caption + .w-card { margin-top: 8px; }
:where(.w-card) + * { margin-top: 14px; }
.w-card > hr { margin: 18px -20px; border: 0; border-top: 1px solid var(--border); }
.w-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
.w-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, max(118px, 8em)), 1fr)); gap: 20px; }
.w-row > *, .w-grid > * { min-width: 0; overflow-wrap: anywhere; }
.w-hero, .w-metric { font-weight: 600; }
.w-metric { font-variant-numeric: tabular-nums; }
.w-hero {
  display: block; font-size: 2em; line-height: 1.15; letter-spacing: -0.028em; font-variant-numeric: normal; overflow-wrap: anywhere;
}
.w-caption { font-size: 0.8125em; line-height: 1.45; color: var(--text-muted); text-wrap: pretty; }
.w-caption + .w-hero { margin-top: 3px; }
.w-hero + .w-caption { margin-top: 5px; }
.w-row + .w-caption { margin-top: 14px; }
.w-caption + [data-bars] { margin-top: 12px; }

.w-control { display: block; width: 100%; margin: 4px 0 12px; font: inherit; accent-color: var(--text); }
:where(.w-card button, .w-button, .w-segments button, select.w-control, textarea.w-control, input.w-control:not([type=range])) {
  font: inherit; font-size: 0.875em; line-height: 1.35;
  min-height: 2.4em; padding: 0.4em 0.9em; color: var(--text);
  border: 1px solid var(--border); border-radius: var(--radius, 8px);
  background: var(--surface); max-width: 100%;
}
:where(.w-card button, .w-button, .w-segments button) {
  background: var(--track); border-color: transparent; font-weight: 500;
  overflow-wrap: anywhere; transition: background-color 140ms ease, color 140ms ease;
}
:where(.w-card button, select.w-control):enabled:hover { background-color: color-mix(in srgb, var(--text) 14%, var(--surface)); }
.w-button { color: var(--surface); background: var(--text); }
.w-button:enabled:hover { background-color: color-mix(in srgb, var(--text) 86%, var(--surface)); }
:where(.w-card button, .w-button, .w-control, .w-segments button):disabled { opacity: 0.55; }
:where(.w-card button, .w-button, .w-control, .w-segments button, .w-switch, .w-legend button, summary):focus-visible {
  outline: 2px solid var(--text); outline-offset: 2px;
}
.w-segments {
  display: flex; flex-wrap: wrap; gap: 3px; background: var(--track);
  padding: 3px; border-radius: calc(var(--radius, 8px) + 2px); margin: 8px 0 18px;
}
.w-tabs > .w-segments { margin-top: 0; }
.w-segments button {
  flex: 1 1 0; min-width: min(100%, 4.5em); min-height: 0; padding: .4em .7em;
  color: var(--text-muted); background: transparent; border-radius: calc(var(--radius, 8px) - 1px);
}
.w-segments button:enabled:hover { color: var(--text); }
.w-segments button[aria-pressed=true] {
  color: var(--text); font-weight: 600;
  background: light-dark(var(--surface), color-mix(in srgb, var(--text) 28%, var(--surface)));
  box-shadow: 0 0 0 .5px rgb(0 0 0 / .06), 0 1px 3px rgb(0 0 0 / .12);
}
.w-number {
  display: inline-flex; align-items: center; gap: 1px; max-width: 100%; padding: 3px 8px;
  font-size: 0.875em; line-height: 1.35; font-weight: 600; background: var(--track); border-radius: calc(var(--radius, 8px) - 1px);
}
.w-number .w-caption { font: inherit; font-weight: 500; white-space: pre; }
.w-number:focus-within { outline: 2px solid var(--text); }
.w-number input {
  field-sizing: content; min-width: 3ch; max-width: 100%; text-align: end; font: inherit; font-variant-numeric: tabular-nums;
  color: inherit; background: transparent; padding: 0; border: 0; outline: none; appearance: textfield;
}
.w-number input::-webkit-inner-spin-button { appearance: none; }
input[type=range].w-control { height: 24px; cursor: pointer; margin-bottom: 14px; }
input[type=range].w-control:disabled { cursor: default; }
input:is([type=checkbox], [type=radio]) { accent-color: var(--text); }
input.w-control:is([type=checkbox], [type=radio]) { display: inline-block; width: 1em; min-height: 0; padding: 0; margin: 0; }
@media (forced-colors: none) {
  input[type=range].w-control { appearance: none; background: transparent; }
  input[type=range].w-control::-webkit-slider-runnable-track {
    height: 4px; border-radius: 4px;
    background: linear-gradient(to right, var(--text) var(--fill, 0%), var(--track) var(--fill, 0%));
  }
  input[type=range].w-control::-webkit-slider-thumb {
    --edge: 0 0 0 .5px rgb(0 0 0 / .18), 0 1px 4px rgb(0 0 0 / .28);
    appearance: none; width: 16px; height: 16px; margin-top: -6px;
    background: #fff; border: 0; border-radius: 50%; box-shadow: var(--edge); transition: box-shadow 140ms ease;
  }
  input[type=range].w-control:enabled:hover::-webkit-slider-thumb {
    box-shadow: var(--edge), 0 0 0 6px color-mix(in srgb, var(--text) 14%, transparent);
  }
  input.w-switch[type=checkbox] {
    appearance: none; width: 2.25em; height: 1.3em; border-radius: 1em; background: color-mix(in srgb, var(--text) 20%, var(--surface));
    vertical-align: middle; padding: .15em; margin: 0;
  }
  input.w-switch:checked { background: var(--text); }
  input.w-switch::before {
    content: ""; display: block; width: 1em; height: 1em; border-radius: 50%;
    background: #fff; transition: transform 120ms ease;
  }
  input.w-switch:checked::before { transform: translateX(.95em); background: var(--surface); }
}
.w-badge, .w-callout {
  --tone: var(--accent); color: var(--text); font-size: .875em;
  background: color-mix(in srgb, var(--tone) 12%, var(--surface));
}
:is(.w-badge, .w-callout)[data-tone=success] { --tone: var(--palette-6); }
:is(.w-badge, .w-callout)[data-tone=warning] { --tone: var(--palette-2); }
:is(.w-badge, .w-callout)[data-tone=danger] { --tone: var(--palette-4); }
.w-badge { display: inline-block; padding: .12em .65em; border-radius: 99px; font-weight: 500; }
.w-hero .w-badge { font-size: .4em; font-weight: 600; letter-spacing: normal; margin-left: .7em; vertical-align: middle; }
.w-callout { padding: 11px 14px; border-radius: calc(var(--radius, 8px) + 2px); }
.w-table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; font-size: .875em; }
.w-table :is(th, td) { padding: .65em .35em; border-bottom: 1px solid var(--border); text-align: end; overflow-wrap: anywhere; }
.w-table :is(th, td):first-child { text-align: start; padding-inline-start: 0; }
.w-table :is(th, td):last-child { padding-inline-end: 0; }
.w-table :last-child > tr:last-child > * { border-bottom: 0; }
.w-table th { font-weight: 500; color: var(--text-muted); }
.w-card summary { cursor: pointer; font-weight: 500; }
[data-sparkline] > svg {
  display: block; width: min(100%, 9.5em); margin: 10px 0 2px; overflow: visible;
  fill: none; stroke: var(--palette-1); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
}
.w-diagram { display: block; width: 100%; height: auto; }
.w-diagram rect { fill: var(--surface); stroke: var(--border); rx: 10px; }
.w-diagram :is(line, path) { stroke: var(--text-muted); }
.w-diagram text { font-family: var(--font); fill: var(--text); }
.w-item { margin: 14px 0; font-size: .9em; }
[data-bars=share] .w-item { margin: 9px 0; }
.w-item:first-child, .w-plot:first-child { margin-top: 0; }
.w-item:last-child { margin-bottom: 0; }
.w-item .w-row { display: grid; grid-template-columns: minmax(0, 1fr) fit-content(55%); align-items: baseline; }
.w-item .w-metric { text-align: end; }
.w-item .w-caption { margin-inline-start: .75em; font-weight: 400; }
[data-bars=share] .w-metric {
  display: flex; align-items: baseline; justify-content: flex-end; flex-wrap: wrap; gap: 3px 10px;
}
[data-bars=share] .w-metric .w-caption { margin: 0; font-size: .9em; width: 4.1em; }
[data-bars=share] .w-item .w-row > span:first-child {
  display: grid; grid-template-columns: .7em minmax(0, 1fr); gap: .5em; align-items: start;
}
[data-bars=share] .w-item .w-row > span:first-child > span {
  width: .7em; height: .7em; margin-top: .4em; border-radius: 3px;
}
.w-stack { display: flex; gap: 2px; height: 10px; margin-bottom: 16px; }
.w-stack > * { border-radius: 3px; }
.w-track { position: relative; margin-top: 6px; }
.w-track, .w-track > div { height: 8px; }
.w-track > div { background: var(--palette-1); border-radius: 2px 4px 4px 2px; }
.w-track > div[data-negative] { background: var(--palette-2); border-radius: 4px 2px 2px 4px; }
.w-track > span, [data-bars=change] .w-track::after {
  content: ""; position: absolute; left: 50%; transform: translateX(-50%);
}
.w-track > span { top: -3px; height: 14px; width: 2px; border-radius: 1px; background: var(--text); box-shadow: 0 0 0 1px var(--surface); }
[data-bars=change] .w-track::after { top: -4px; height: 16px; width: 1px; background: color-mix(in srgb, var(--text) 35%, var(--surface)); }

.w-bar { display: flex; gap: 2px; height: 8px; margin: 14px 0 8px; }
.w-bar > * { flex: none; background: var(--palette-1); border-radius: 4px 2px 2px 4px; transition: width 120ms ease-out; }
.w-bar::after { content: ""; flex: 1; background: color-mix(in srgb, var(--palette-1) 20%, var(--surface)); border-radius: 2px 4px 4px 2px; }
.w-plot { position: relative; height: clamp(190px, 52vw, 280px); min-width: 0; margin-top: 20px; }
:where(#claudian-widget-root[data-preview]) .w-plot {
  background: color-mix(in srgb, var(--text) 5%, transparent);
  border-radius: 6px;
}
.w-plot > canvas { max-width: 100%; }
/* The legend moves below the ring when its own cell is too narrow, whatever the frame's width. */
[data-doughnut] { display: flex; flex-wrap: wrap; place-content: start center; align-items: center; gap: 12px 22px; margin-top: 14px; }
[data-doughnut] > .w-plot { flex: 0 1 136px; height: 136px; margin: 0; }
.w-legend { flex: 1 1 13em; min-width: 0; max-width: 22em; font-size: .875em; }
.w-legend button {
  display: grid; grid-template-columns: .7em minmax(0, 1fr) fit-content(55%); align-items: baseline; gap: .6em;
  width: 100%; padding: .38em .4em; border: 0; border-radius: var(--radius, 8px); background: transparent;
  text-align: start; font: inherit; color: var(--text-muted); cursor: pointer; overflow-wrap: anywhere;
}
.w-legend button::before { content: ""; height: .7em; border-radius: 3px; background: var(--slice); }
.w-legend button:hover { background: var(--soft); }
.w-legend button[aria-pressed=false] { text-decoration: line-through; }
.w-legend b { text-align: end; color: var(--text); font-variant-numeric: tabular-nums; font-weight: 550; }
[data-expanded] .w-plot { height: clamp(280px, 46vw, 440px); }
[data-expanded] [data-doughnut] { column-gap: 40px; }
[data-expanded] [data-doughnut] > .w-plot { flex-basis: 280px; height: 280px; }
[data-expanded] .w-card:not(:has(.w-plot)) { max-width: 42em; margin-inline: auto; }
@media (prefers-reduced-motion: reduce) {
  .w-card button, .w-button, .w-segments button, .w-bar > *, input.w-control::-webkit-slider-thumb, input.w-switch::before { transition: none; }
}`;
