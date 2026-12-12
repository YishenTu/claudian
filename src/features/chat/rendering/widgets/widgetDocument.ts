import { loadWidgetLibrary } from 'claudian:widget-libraries';

import { WIDGET_MESSAGE_TAG } from '@/features/chat/rendering/widgets/widgetProtocol';
import type { WidgetTheme } from '@/features/chat/rendering/widgets/WidgetTheme';

/**
 * Both widget frames: scripts only. The opaque origin keeps them away from Obsidian, Node and the vault,
 * and the missing forms, popups and top navigation permissions close those exits.
 */
export const WIDGET_FRAME_SANDBOX = 'allow-scripts';

/**
 * Blocks network resource loads; libraries are inlined, so no host is allowed.
 * A frame can still navigate itself, which no directive covers; the outer document's `frame-src 'none'`
 * governs the inner frame's navigations, which is why each widget is two nested frames.
 */
export const WIDGET_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
].join('; ');

/**
 * Only the host can supply content. Stream previews to the running inner frame, then load one
 * complete srcdoc so the HTML parser runs bundled libraries and inline scripts in order.
 * The outer frame only parses widget markup in an inert template.
 */
const RELAY_SCRIPT = `(() => {
  const frame = document.querySelector('iframe');
  const TAG = ${JSON.stringify(WIDGET_MESSAGE_TAG)};
  // HTML's classic JavaScript MIME types and the other script types the parser processes.
  const scriptTypes = new Set([
    '', 'module', 'importmap', 'speculationrules',
    'application/javascript', 'application/ecmascript', 'application/x-javascript', 'application/x-ecmascript',
    'text/javascript', 'text/ecmascript', 'text/x-javascript', 'text/x-ecmascript', 'text/jscript', 'text/livescript',
    'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
    'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  ]);
  let finished = false;
  addEventListener('message', e => {
    const data = e.data;
    if (e.source === frame.contentWindow) {
      parent.postMessage(data, '*');
      return;
    }
    if (e.source !== parent || finished || !data || data[TAG] !== 1 || data.type !== 'content') return;
    if (!data.final) {
      frame.contentWindow.postMessage(data, '*');
      return;
    }
    finished = true;
    const body = document.createElement('template');
    body.innerHTML = data.html;
    const scripts = [];
    for (const script of body.content.querySelectorAll('script')) {
      if (script.hasAttribute('src') || !(script instanceof HTMLScriptElement)) {
        script.remove();
        continue;
      }
      // Leave inert data blocks in their original containers for scripts to read.
      if (!scriptTypes.has(script.type.trim().toLowerCase())) continue;
      // Keep the original insertion point for widget.slider even though scripts run after all markup.
      const slot = document.createElement('template');
      slot.dataset.claudianWidgetSlot = script.dataset.claudianWidgetSlot = scripts.length;
      script.replaceWith(slot);
      scripts.push(script.outerHTML);
    }
    const content = { body: body.outerHTML, scripts: scripts.join('') };
    frame.srcdoc = frame.srcdoc
      .replace('/*widget-libraries*/', () => data.libraries.join('\\n;\\n'))
      .replace(/<!--widget-(body|scripts)-->/g, (_, key) => content[key]);
  });
})();`;

/** Runs inside the inner sandbox, before any widget code or active markup. */
function runtimeScript(): string {
  return `(() => {
  ${loadWidgetLibrary('components')}
  // Remove direct WebRTC access before any preview markup. This cannot rule out WebRTC in
  // other realms or DNS lookups, as the widget setting explains.
  delete window.RTCPeerConnection;
  delete window.webkitRTCPeerConnection;
  const TAG = ${JSON.stringify(WIDGET_MESSAGE_TAG)};
  const root = document.getElementById('claudian-widget-root');
  const body = root.querySelector('template');
  window.widget = {
    format: components.format,
    wrapPlot: components.wrapPlot,
    slider: (...args) => {
      const index = document.currentScript.dataset.claudianWidgetSlot;
      const slot = root.querySelector('template[data-claudian-widget-slot="' + index + '"]');
      slot.before(components.createSlider(...args));
    },
  };
  const post = (type, payload) => parent.postMessage({ [TAG]: 1, type, ...payload }, '*');
  const describe = value => String(value && value.message ? value.message : value);
  // Keep the preview from bouncing as partial markup reflows. The final document measures afresh.
  let peak = 0;
  const observer = new ResizeObserver(() => {
    const value = document.body.getBoundingClientRect().height;
    if (!body && value < peak) return;
    peak = value;
    post('height', { value });
  });
  // A navigation could only blank the frame; links open nothing here.
  document.addEventListener('click', e => {
    if (e.target instanceof Element && e.target.closest('a[href]')) e.preventDefault();
  }, true);
  if (body) {
    addEventListener('error', e => post('error', { message: describe(e.error || e.message) }));
    addEventListener('unhandledrejection', e => post('error', { message: describe(e.reason) }));
    root.replaceChildren(body.content);
    components.prepare(root);
    observer.observe(document.body);
    return;
  }
  // A preview's inline handlers may call what the unfinished script has yet to define.
  root.toggleAttribute('data-preview', true);
  addEventListener('message', e => {
    const data = e.data;
    if (e.source !== parent || !data || data[TAG] !== 1 || data.type !== 'content') return;
    const html = String(data.html);
    // Hide the tag currently being written. A '<' that cannot start a tag, as in 'a < b', is text already.
    const partial = /<(?:[A-Za-z!/?][^<>]*)?$/.exec(html);
    root.innerHTML = partial ? html.slice(0, partial.index) : html;
    components.prepare(root);
    observer.observe(document.body);
  });
  post('ready', {});
})();`;
}

const CONTENT_STYLE = `html, body { margin: 0; background: transparent; }
body { display: flow-root; color: var(--text); font-family: var(--font); font-size: var(--font-size); line-height: 1.5; }
* { box-sizing: border-box; scrollbar-width: none; }
.w-card {
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: 8px;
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

.w-tabs > div:first-child { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.w-tabs > div:first-child > button { max-width: 100%; overflow-wrap: anywhere; }
.w-control { display: block; width: 100%; margin: 4px 0 12px; font: inherit; accent-color: var(--accent); }
:where(.w-card button, .w-tabs > div:first-child > button), select.w-control, .w-button {
  font: inherit;
  font-size: 0.875em;
  font-weight: 500;
  line-height: 1.3;
  padding: 0.4em 0.85em;
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--text);
  background-color: color-mix(in srgb, var(--text) 5%, var(--surface));
}
:where(.w-card button, .w-tabs > div:first-child > button, select.w-control):enabled:hover {
  background-color: color-mix(in srgb, var(--text) 9%, var(--surface));
}
.w-button { color: var(--text-on-accent); background-color: var(--accent); border-color: transparent; }
.w-card .w-row > button { min-width: min(5.5em, 100%); }
.w-button:enabled:hover { background-color: color-mix(in srgb, var(--accent) 88%, var(--text)); }
:where(.w-card button, .w-tabs > div:first-child > button, .w-control, .w-button):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
:where(.w-card button, .w-tabs > div:first-child > button, .w-control):disabled { color: var(--text-muted); }
.w-button:disabled { background-color: color-mix(in srgb, var(--accent) 15%, transparent); color: var(--text); }
input[type="range"].w-control { height: 28px; cursor: pointer; }
input[type="range"].w-control:disabled { cursor: default; }
@media (forced-colors: none) {
  input[type="range"].w-control { appearance: none; background: transparent; }
  input[type="range"].w-control::-webkit-slider-runnable-track {
    height: 4px; border-radius: 2px; background: color-mix(in srgb, var(--text) 18%, transparent);
  }
  input[type="range"].w-control::-webkit-slider-thumb {
    appearance: none; width: 16px; height: 16px; margin-top: -6px;
    background: var(--accent); border: 2px solid var(--surface); border-radius: 50%;
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--text) 22%, transparent);
  }
  input[type="range"].w-control:disabled::-webkit-slider-thumb { background: var(--text-muted); }
  input[type="range"].w-control:focus-visible { outline: none; }
  input[type="range"].w-control:focus-visible::-webkit-slider-thumb {
    box-shadow: 0 0 0 2px var(--accent), 0 0 0 5px color-mix(in srgb, var(--accent) 20%, transparent);
  }
}

.w-bar { display: flex; gap: 2px; height: 8px; margin: 12px 0 8px; border-radius: 4px; overflow: hidden; }
.w-bar > * { flex: none; background: var(--palette-1); }
.w-bar::after { content: ""; flex: 1; background: color-mix(in srgb, var(--text) 14%, transparent); }
.w-plot { position: relative; height: clamp(200px, 56vw, 280px); min-width: 0; margin-top: 16px; }
:where(#claudian-widget-root[data-preview]) .w-plot {
  background: color-mix(in srgb, var(--text) 5%, transparent);
  border-radius: 6px;
}
.w-plot > canvas { max-width: 100%; }`;

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function htmlDocument(head: string, body: string): string {
  const policy = `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CONTENT_SECURITY_POLICY}">`;
  return `<!doctype html><html><head><meta charset="utf-8">${policy}${head}</head><body>${body}</body></html>`;
}

/**
 * The host sends the widget body only after the inner runtime reports ready. Both the preview
 * and final document use the same shell, with the same policy ahead of the widget content.
 */
export function buildWidgetShell(options: { title: string; theme: WidgetTheme }): string {
  const scheme = `:root, iframe { color-scheme: ${options.theme.colorScheme}; }`;
  const content = htmlDocument(
    `<style>${scheme}\n${options.theme.css}\n${CONTENT_STYLE}</style>`,
    `<div id="claudian-widget-root"><!--widget-body--></div>
<script>${runtimeScript()}</script>
<script>/*widget-libraries*/
if (document.querySelector('canvas[data-chart]') && !window.widget.chart) {
  throw new Error('data-chart requires libs="chartjs"');
}
</script>
<!--widget-scripts-->`,
  );
  return htmlDocument(
    `<style>${scheme} html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; }`
      + ' iframe { display: block; border: 0; width: 100%; height: 100%; }</style>',
    `<iframe sandbox="${WIDGET_FRAME_SANDBOX}" title="${escapeAttribute(options.title)}" srcdoc="${escapeAttribute(content)}"></iframe>`
      + `<script>${RELAY_SCRIPT}</script>`,
  );
}
