import { loadWidgetLibrary } from 'claudian:widget-libraries';

import { WIDGET_MESSAGE_TAG } from '@/features/chat/rendering/widgets/widgetProtocol';
import { widgetStyles } from '@/features/chat/rendering/widgets/widgetStyles';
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
  // A preview selection can reach this relay before the final body but reach the host after it.
  // Carry that selection directly into the final document without waiting for a host round trip.
  let previewValues;
  let finished = false;
  addEventListener('message', e => {
    const data = e.data;
    if (e.source === frame.contentWindow) {
      if (!finished && data?.[TAG] === 1 && data.type === 'state' && Array.isArray(data.values)
        && data.values.every(Number.isFinite)) previewValues = data.values;
      parent.postMessage(data, '*');
      return;
    }
    if (e.source !== parent || !data || data[TAG] !== 1) return;
    if (finished ? data.type !== 'read' : data.type !== 'content') return;
    if (finished || !data.final) {
      frame.contentWindow.postMessage(data, '*');
      return;
    }
    finished = true;
    const body = document.createElement('template');
    const values = previewValues ?? data.values;
    if (values) body.dataset.controls = JSON.stringify(values);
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
  const post = (type, payload) => parent.postMessage({ [TAG]: 1, type, ...payload }, '*');
  // Keyboard events inside the sandbox never reach the view's keymap.
  addEventListener('keydown', e => {
    if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented) post('collapse');
  });
  const publish = values => post('state', { values });
  const settings = components.createSettings(JSON.parse(body?.dataset.controls || '[]'), publish);
  const insert = create => (options, calculate) => {
    const index = document.currentScript.dataset.claudianWidgetSlot;
    const slot = root.querySelector('template[data-claudian-widget-slot="' + index + '"]');
    slot.before(create(options, calculate, settings));
  };
  window.widget = {
    format: components.format,
    wrapPlot: components.wrapPlot,
    slider: insert(components.createSlider),
    calculator: insert(components.createCalculator),
  };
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
    document.addEventListener('DOMContentLoaded', () => post('rendered'), { once: true });
    // Native controls and interactive charts can change without publishing helper state.
    const changed = () => post('changed');
    root.addEventListener('input', changed);
    root.addEventListener('click', changed);
    addEventListener('error', e => post('error', { message: describe(e.error || e.message) }));
    addEventListener('unhandledrejection', e => post('error', { message: describe(e.reason) }));
    addEventListener('message', e => {
      if (e.source !== parent || e.data?.[TAG] !== 1 || e.data.type !== 'read') return;
      const chart = Array.from(root.querySelectorAll('canvas')).find(canvas =>
        canvas.getClientRects().length && getComputedStyle(canvas).visibility === 'visible');
      let png;
      try {
        if (chart) {
          // Keep the original theme's contrast when the note is read in another theme.
          const copy = document.createElement('canvas');
          copy.width = chart.width;
          copy.height = chart.height;
          const ctx = copy.getContext('2d', { alpha: false });
          ctx.fillStyle = getComputedStyle(root).getPropertyValue('--surface').trim();
          ctx.fillRect(0, 0, copy.width, copy.height);
          ctx.drawImage(chart, 0, 0);
          png = copy.toDataURL('image/png');
        }
      } catch {
        // A custom canvas may not be readable. The text snapshot still works.
      }
      post('result', { text: components.readResult(root), png });
    });
    root.replaceChildren(body.content);
    components.prepare(root, settings);
    observer.observe(document.body);
    return;
  }
  // A preview's inline handlers may call what the unfinished script has yet to define.
  root.toggleAttribute('data-preview', true);
  const preview = components.createPreview(root, markup => { root.innerHTML = markup; }, publish);
  addEventListener('message', e => {
    const data = e.data;
    if (e.source !== parent || !data || data[TAG] !== 1 || data.type !== 'content') return;
    preview(String(data.html), data.values);
    observer.observe(document.body);
  });
  post('ready', {});
})();`;
}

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
    `<style>${scheme}\n${options.theme.css}\n${widgetStyles}</style>`,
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
