/** Scoped to the sandbox document, which cannot inherit the vault stylesheet. */
export const widgetStyles = `html, body { margin: 0; background: transparent; }
body {
  --soft: color-mix(in srgb, var(--text) 6%, var(--surface));
  --track: color-mix(in srgb, var(--text) 16%, var(--surface));
  display: flow-root; color: var(--text); font-family: var(--font); font-size: var(--font-size); line-height: 1.5; }
* { box-sizing: border-box; scrollbar-width: none; }
.w-card {
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius, 8px);
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.w-card:where(:not(:has(.w-plot))) { max-width: 32em; }
.w-caption + .w-card { margin-top: 8px; }
.w-card > hr { margin: 16px -16px; border: 0; border-top: 1px solid var(--border); }
.w-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.w-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, max(136px, 8em)), 1fr)); gap: 12px; }
.w-row > *, .w-grid > * { min-width: 0; overflow-wrap: anywhere; }
.w-hero, .w-metric { font-weight: 600; font-variant-numeric: tabular-nums; }
.w-hero { display: block; font-size: 1.75em; line-height: 1.2; letter-spacing: -0.02em; overflow-wrap: anywhere; }
.w-caption { font-size: 0.8125em; line-height: 1.45; color: var(--text-muted); text-wrap: balance; }
.w-caption + .w-hero, .w-hero + .w-caption { margin-top: 4px; }

.w-control { display: block; width: 100%; margin: 4px 0 12px; font: inherit; accent-color: var(--accent); }
:where(.w-card button, .w-button, .w-segments button, select.w-control, textarea.w-control, input.w-control:not([type=range])), .w-number {
  font: inherit; font-size: 0.875em; line-height: 1.35;
  min-height: 2.4em; padding: 0.4em 0.9em; color: var(--text);
  border: 1px solid var(--border); border-radius: var(--radius, 8px);
  background: var(--surface); max-width: 100%;
}
:where(.w-card button, .w-button, .w-segments button) {
  background: var(--soft); border-color: transparent; font-weight: 500;
  overflow-wrap: anywhere; transition: background-color 120ms ease;
}
:where(.w-card button, .w-segments button, select.w-control):enabled:hover { background-color: color-mix(in srgb, var(--text) 10%, var(--surface)); }
.w-button { color: var(--text-on-accent); background: var(--accent); }
.w-button:enabled:hover { background-color: color-mix(in srgb, var(--accent) 88%, var(--text)); }
:where(.w-card button, .w-button, .w-control, .w-segments button):disabled { opacity: 0.55; }
:where(.w-card button, .w-button, .w-control, .w-segments button, .w-switch, .w-legend button, summary):focus-visible {
  outline: 2px solid var(--accent); outline-offset: 2px;
}
.w-segments {
  display: flex; flex-wrap: wrap; gap: 3px; background: var(--soft);
  padding: 3px; border-radius: calc(var(--radius, 8px) + 3px); margin: 4px 0 12px;
}
.w-card > div + .w-segments { margin-top: 6px; }
.w-segments button { flex: 1 1 0; min-width: min(100%, 4.5em); background: transparent; color: var(--text-muted); padding: .35em .65em; }
.w-segments button[aria-pressed=true] {
  color: var(--text); font-weight: 600;
  background: light-dark(var(--surface), color-mix(in srgb, var(--text) 18%, var(--surface)));
  box-shadow: 0 1px 3px color-mix(in srgb, var(--text) 14%, transparent);
}
.w-number { display: inline-flex; align-items: center; gap: 1px; padding: 4px 8px; }
.w-number .w-caption { font: inherit; }
.w-number:focus-within { outline: 2px solid var(--accent); }
.w-number input {
  field-sizing: content; min-width: 3ch; max-width: 100%; text-align: end; font: inherit; font-variant-numeric: tabular-nums;
  color: inherit; background: transparent; padding: 0; border: 0; outline: none; appearance: textfield;
}
.w-number input::-webkit-inner-spin-button { appearance: none; }
input[type=range].w-control { height: 28px; cursor: pointer; margin-bottom: 8px; }
input[type=range].w-control:disabled { cursor: default; }
input:is([type=checkbox], [type=radio]) { accent-color: var(--accent); }
input.w-control:is([type=checkbox], [type=radio]) { display: inline-block; width: 1em; min-height: 0; padding: 0; margin: 0; }
@media (forced-colors: none) {
  input[type=range].w-control { appearance: none; background: transparent; }
  input[type=range].w-control::-webkit-slider-runnable-track {
    height: 5px; border-radius: 4px;
    background: linear-gradient(to right, var(--accent) var(--fill, 0%), var(--track) var(--fill, 0%));
  }
  input[type=range].w-control::-webkit-slider-thumb {
    appearance: none; width: 17px; height: 17px; margin-top: -6px;
    background: var(--surface); border: 2px solid var(--accent); border-radius: 50%;
    box-shadow: 0 1px 4px color-mix(in srgb, var(--text) 20%, transparent);
  }
  input.w-switch[type=checkbox] {
    appearance: none; width: 2.25em; height: 1.3em; border-radius: 1em; background: var(--track);
    vertical-align: middle; padding: .15em; margin: 0;
  }
  input.w-switch:checked { background: var(--accent); }
  input.w-switch::before {
    content: ""; display: block; width: 1em; height: 1em; border-radius: 50%;
    background: var(--surface); transition: transform 120ms ease;
  }
  input.w-switch:checked::before { transform: translateX(.95em); background: var(--text-on-accent); }
}
@media (prefers-reduced-motion: reduce) {
  .w-card button, .w-button, .w-segments button, input.w-switch::before { transition: none; }
}
.w-badge, .w-callout {
  --tone: var(--accent); color: var(--text); font-size: .875em;
  background: color-mix(in srgb, var(--tone) 12%, var(--surface)); border-radius: var(--radius, 8px);
}
:is(.w-badge, .w-callout)[data-tone=success] { --tone: var(--palette-3); }
:is(.w-badge, .w-callout)[data-tone=warning] { --tone: var(--palette-2); }
:is(.w-badge, .w-callout)[data-tone=danger] { --tone: var(--palette-4); }
.w-badge { display: inline-block; padding: .15em .55em; font-weight: 500; }
.w-hero .w-badge { font-size: .48em; letter-spacing: normal; margin-left: .6em; vertical-align: middle; }
.w-callout { padding: 12px; border-inline-start: 3px solid var(--tone); }
.w-table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; font-size: .875em; }
.w-table :is(th, td) { padding: .6em .35em; border-bottom: 1px solid var(--border); text-align: end; overflow-wrap: anywhere; }
.w-table :is(th, td):first-child { text-align: start; }
.w-table th { font-weight: 500; color: var(--text-muted); }
.w-card summary { cursor: pointer; font-weight: 500; }
[data-sparkline] > svg { display: block; width: min(100%, 8em); margin-top: 6px; fill: none; stroke: var(--palette-1); stroke-width: 2; }
.w-diagram { display: block; width: 100%; height: auto; }
.w-diagram rect { fill: var(--surface-raised); stroke: var(--border); }
.w-diagram :is(line, path) { stroke: var(--text-muted); }
.w-diagram text { font-family: var(--font); fill: var(--text); }
.w-item { margin: 12px 0; font-size: .9em; }
.w-item:first-child, .w-plot:first-child { margin-top: 0; }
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
  width: .7em; height: .7em; margin-top: .4em; border-radius: 2px;
}
.w-stack { display: flex; height: 14px; border-radius: 6px; overflow: hidden; }
.w-track { position: relative; margin-top: 6px; background: var(--track); }
.w-track, .w-track > div { height: 7px; border-radius: 3px; }
.w-track > div { background: var(--palette-1); }
.w-track > div[data-negative] { background: var(--palette-2); }
.w-track > span { box-shadow: 0 0 0 1px var(--surface); }
.w-track > span, [data-bars=change] .w-track::after {
  content: ""; position: absolute; top: -3px; height: 13px; width: 2px; left: 50%;
  transform: translateX(-50%); border-radius: 1px; background: var(--text);
}

.w-bar { display: flex; gap: 2px; height: 8px; margin: 12px 0 8px; border-radius: 4px; overflow: hidden; }
.w-bar > * { flex: none; background: var(--palette-1); }
.w-bar::after { content: ""; flex: 1; background: var(--track); }
.w-plot { position: relative; height: clamp(200px, 56vw, 280px); min-width: 0; margin-top: 16px; }
:where(#claudian-widget-root[data-preview]) .w-plot {
  background: color-mix(in srgb, var(--text) 5%, transparent);
  border-radius: 6px;
}
.w-plot > canvas { max-width: 100%; }
.w-plot:has(+ .w-legend) { height: 172px; }
.w-legend { max-width: 17em; margin: 10px auto 0; font-size: .875em; }
.w-legend button {
  display: grid; grid-template-columns: .7em minmax(0, 1fr) fit-content(55%); align-items: baseline; gap: .6em;
  width: 100%; padding: .35em; border: 0; border-radius: var(--radius, 8px); background: transparent;
  text-align: start; font: inherit; color: var(--text-muted); cursor: pointer; overflow-wrap: anywhere;
}
.w-legend button::before { content: ""; height: .7em; border-radius: 2px; background: var(--slice); }
.w-legend button:hover { background: var(--soft); }
.w-legend button[aria-pressed=false] { text-decoration: line-through; }
.w-legend b { text-align: end; color: var(--text); font-variant-numeric: tabular-nums; font-weight: 550; }`;
