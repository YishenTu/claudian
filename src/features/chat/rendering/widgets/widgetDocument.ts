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
 * Forwards between the host and the inner frame only. Electron does not let the host address the inner
 * frame through the outer one, so the host talks to the outer window and trusts messages from it alone.
 */
const RELAY_SCRIPT = `addEventListener('message', e => {
  const child = frames[0];
  if (!child) return;
  if (e.source === parent) child.postMessage(e.data, '*');
  else if (e.source === child) parent.postMessage(e.data, '*');
});`;

/**
 * Runs beside the widget's own scripts in the inner frame, so it has no authority the widget lacks.
 * While the fence streams it shows each partial body, whose script elements stay inert. The final body also runs
 * the libraries it declared, then recreates each of its scripts so it executes, in document order, once.
 */
const RUNTIME_SCRIPT = `(() => {
  // Remove direct WebRTC access before any preview markup. This cannot rule out WebRTC in
  // other realms or DNS lookups, as the widget setting explains.
  delete window.RTCPeerConnection;
  delete window.webkitRTCPeerConnection;
  const TAG = ${JSON.stringify(WIDGET_MESSAGE_TAG)};
  const root = document.getElementById('claudian-widget-root');
  const post = (type, payload) => parent.postMessage({ [TAG]: 1, type, ...payload }, '*');
  const describe = value => String(value && value.message ? value.message : value);
  let rendered = false;
  let observed = false;
  // Observed only once a body is in, so the frame does not collapse to an empty document first.
  const observe = () => {
    if (observed) return;
    observed = true;
    new ResizeObserver(() => post('height', { value: document.body.getBoundingClientRect().height }))
      .observe(document.body);
  };
  // A preview's inline handlers may call what the unfinished script has yet to define; only the final body reports.
  addEventListener('error', e => { if (rendered) post('error', { message: describe(e.error || e.message) }); });
  addEventListener('unhandledrejection', e => { if (rendered) post('error', { message: describe(e.reason) }); });
  addEventListener('message', e => {
    const data = e.data;
    if (e.source !== parent || rendered || !data || data[TAG] !== 1 || data.type !== 'content') return;
    const html = String(data.html);
    if (!data.final) {
      // A tag still being written would show as text; it appears once its closing bracket arrives. A '<' that
      // cannot start a tag, as in 'a < b', is text already.
      const partial = /<(?:[A-Za-z!/?][^<>]*)?$/.exec(html);
      root.innerHTML = partial ? html.slice(0, partial.index) : html;
      observe();
      return;
    }
    rendered = true;
    root.innerHTML = html;
    for (const source of Array.isArray(data.libraries) ? data.libraries : []) {
      const library = document.createElement('script');
      library.textContent = String(source);
      document.head.appendChild(library);
    }
    for (const inert of Array.from(root.querySelectorAll('script'))) {
      const script = document.createElement('script');
      for (const attribute of Array.from(inert.attributes)) script.setAttribute(attribute.name, attribute.value);
      script.textContent = inert.textContent;
      inert.replaceWith(script);
    }
    observe();
  });
  // A navigation could only blank the frame; links open nothing here.
  document.addEventListener('click', e => {
    if (e.target instanceof Element && e.target.closest('a[href]')) e.preventDefault();
  }, true);
  post('ready', {});
})();`;

const CONTENT_STYLE = `html, body { margin: 0; background: transparent; }
body { display: flow-root; color: var(--text); font-family: var(--font); font-size: var(--font-size); line-height: 1.5; }
* { box-sizing: border-box; }`;

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function htmlDocument(head: string, body: string): string {
  const policy = `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CONTENT_SECURITY_POLICY}">`;
  return `<!doctype html><html><head><meta charset="utf-8">${policy}${head}</head><body>${body}</body></html>`;
}

/**
 * The outer frame's document: it holds the inner frame that runs the widget, and only relays messages.
 * The widget body is not part of it; the host sends it once the inner runtime reports ready.
 */
export function buildWidgetShell(options: { title: string; theme: WidgetTheme }): string {
  const scheme = `:root, iframe { color-scheme: ${options.theme.colorScheme}; }`;
  const content = htmlDocument(
    `<style>${scheme}\n${options.theme.css}\n${CONTENT_STYLE}</style>`,
    `<div id="claudian-widget-root"></div><script>${RUNTIME_SCRIPT}</script>`,
  );
  return htmlDocument(
    `<style>${scheme} html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; }`
      + ' iframe { display: block; border: 0; width: 100%; height: 100%; }</style>',
    `<iframe sandbox="${WIDGET_FRAME_SANDBOX}" title="${escapeAttribute(options.title)}" srcdoc="${escapeAttribute(content)}"></iframe>`
      + `<script>${RELAY_SCRIPT}</script>`,
  );
}
