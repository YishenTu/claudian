/**
 * The widget guide Claudian writes into the Vault for agents to read on demand, so the system prompt
 * carries only a short pointer. Every provider can read Vault files, so no provider tool is needed.
 */

/** Vault-relative folder that holds the guide. */
export const WIDGET_GUIDE_FOLDER = '.claudian/widget-guide';

const FENCE = '```';

const README = `# Claudian widgets

A fenced block with the language \`claudian-widget\` in your reply renders in the chat as a live, sandboxed web view. Use one when a chart, a diagram, an interactive explainer or a UI sketch makes the answer clearer than prose, a table or code. Plain text stays the default: never add a widget for decoration.

${FENCE}claudian-widget title="Loan payments" libs="chartjs"
<style>…</style>
<div class="card">…</div>
<script>…</script>
${FENCE}

## Fence

- \`title="…"\` (required): a short name. Readers of assistive technology hear it as the widget's name.
- \`libs="chartjs"\` (optional): libraries to load before your scripts. \`chartjs\` (Chart.js 4, global \`Chart\`) is the only one. Everything else is plain HTML, SVG, CSS and JavaScript.
- The body is an HTML fragment: no \`<html>\`, \`<head>\` or \`<body>\`. If the body itself contains three backticks, open and close the fence with four.
- Write it in this order: \`<style>\`, then markup, then \`<script>\`. The reader watches the markup appear as it streams; scripts run once, in order, when the block is complete. Attach behavior in the script rather than in inline handlers such as \`onclick\`, which can fire before the widget is complete.

## The sandbox

The widget runs in an isolated frame with no access to the Vault, the chat or Obsidian.

- Request nothing from the network: \`fetch\`, images or fonts by URL, CDNs, iframes and WebSockets fail. Put data inline in the script; use \`data:\` URIs for small images.
- No storage (\`localStorage\` throws), no cookies, no pop-ups, no form submission, no navigation. Links do nothing.
- Uncaught errors are shown to the reader under the widget, so keep scripts short and check them before you write them.
- The widget cannot send anything back to you. Put conclusions in your reply text, not only in the widget.

## Theme

The page background is transparent: the chat shows through. Use these CSS variables, already set for the reader's light or dark theme, instead of fixed colors:

| Variable | Use |
|---|---|
| \`--text\`, \`--text-muted\`, \`--text-faint\` | Text, secondary text, hints |
| \`--surface\` | Opaque background for cards, tooltips and panels |
| \`--surface-raised\` | Slightly contrasting fill: tracks, table stripes, wells |
| \`--border\` | Hairlines and outlines |
| \`--accent\`, \`--text-on-accent\` | One emphasized element and text on it |
| \`--palette-1\` … \`--palette-6\` | Data series, in this order: blue, orange, green, red, purple, cyan |
| \`--font\`, \`--font-mono\`, \`--font-size\` | The chat's fonts and base size (already applied to the page) |

In scripts, read them with \`getComputedStyle(document.documentElement).getPropertyValue('--palette-1')\`.

## Size and layout

- Width is the chat column, often 350–700 px. Use fluid widths (\`width: 100%\`, \`max-width\`, wrapping flex or grid) and test mentally at 360 px.
- Height follows your content, up to 2000 px. Never size anything from the viewport (\`vh\`, \`height: 100%\` on the page, \`innerHeight\`): the frame's height comes from the content, so viewport units feed back into themselves.
- Keep a widget compact: most answers need 200–500 px. Spacing in multiples of 4 px; 8 px corner radius on cards.

## Accessibility

- Every control has a visible \`<label>\`; use native \`<input type="range">\`, \`<select>\`, \`<button type="button">\`.
- Charts and diagrams also state the key numbers or relationships in text, either in the widget or in your reply.
- Do not rely on color alone: label series directly or pair color with text.
- Check \`matchMedia('(prefers-reduced-motion: reduce)')\` before animating.

## Next

Read the module for the kind of visual you are making, from this folder:

- \`charts.md\`: quantitative data with Chart.js.
- \`diagrams.md\`: structures, flows and relationships in SVG.
- \`explainers.md\`: interactive models with controls.
- \`mockups.md\`: static sketches of an interface.
`;

const CHARTS = `# Charts

Use Chart.js (\`libs="chartjs"\`) for standard quantitative charts. A small table in Markdown is better than a chart for fewer than about five values, or when readers need exact numbers.

## Choosing a form

- Change over time: line (continuous) or bar (discrete periods).
- Comparison across categories: horizontal bar, sorted, when labels are long.
- Parts of a whole: stacked bar. Use a doughnut only for two to four parts.
- Relationship between two measures: scatter.
- Distribution: bar chart of binned counts.

## Setup

${FENCE}html
<div class="chart"><canvas id="chart" aria-label="Monthly revenue, January to June" role="img"></canvas></div>
<style>.chart { position: relative; height: 280px; }</style>
<script>
const token = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
Chart.defaults.color = token('--text-muted');
Chart.defaults.borderColor = token('--border');
Chart.defaults.font.family = token('--font');
new Chart(document.getElementById('chart'), {
  type: 'line',
  data: {
    labels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'],
    datasets: [{ label: 'Revenue', data: [12, 15, 14, 19, 23, 26], borderColor: token('--palette-1'), backgroundColor: token('--palette-1'), tension: 0.3 }],
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    plugins: { legend: { display: false } },
    scales: { y: { title: { display: true, text: 'USD thousands' } } },
  },
});
</script>
${FENCE}

- Always wrap the canvas in a container with \`position: relative\` and a fixed height, and set \`maintainAspectRatio: false\`. Without that, the chart and the frame resize each other.
- Take colors from the palette tokens in series order. Use \`--accent\` only to highlight one series.
- Show the legend only for two or more series; otherwise name the series in the title or axis.
- Label axes with units. Format numbers with \`Intl.NumberFormat\` in ticks and tooltips.
- Keep data inline and small (hundreds of points at most). Round to the precision readers need.
- Add a short sentence in your reply with the takeaway the chart shows.
`;

const DIAGRAMS = `# Diagrams

Draw structures, flows and relationships as inline SVG. For a simple flowchart or sequence that needs no custom layout, a \`mermaid\` code block is usually better than a widget.

## Setup

${FENCE}html
<svg viewBox="0 0 640 220" role="img" aria-labelledby="t">
  <title id="t">Request flow from browser to database</title>
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <path d="M0 0L10 5L0 10z" fill="currentColor" />
    </marker>
  </defs>
  <g class="node"><rect x="20" y="80" width="140" height="56" rx="8" /><text x="90" y="113">Browser</text></g>
  <line x1="160" y1="108" x2="240" y2="108" marker-end="url(#arrow)" />
</svg>
<style>
svg { width: 100%; height: auto; color: var(--text-muted); font-family: var(--font); }
.node rect { fill: var(--surface); stroke: var(--border); }
.node text { fill: var(--text); font-size: 14px; text-anchor: middle; }
line, path.edge { stroke: currentColor; stroke-width: 1.5; fill: none; }
</style>
${FENCE}

- Set \`viewBox\` and \`width: 100%; height: auto\`; never fixed pixel width. Design for a 640-unit-wide canvas and keep text at 12–16 units so it stays legible when the column is narrow.
- Lay nodes out on a grid (multiples of 20 units), aligned in rows or columns. Leave at least 40 units between nodes for arrows and labels.
- Keep labels to a few words; long text belongs in your reply. SVG text does not wrap: split long labels into \`<tspan>\` lines.
- Use \`currentColor\` and the theme tokens. Group related nodes with a \`--surface-raised\` background rectangle and a small caption.
- Use arrow markers for direction, and dashed lines (\`stroke-dasharray\`) for optional or asynchronous links. Explain any encoding in a short legend.
- Give the SVG \`role="img"\` and a \`<title>\`.
- Hover highlights are welcome (CSS \`:hover\` on a group), but the diagram must read fully without them.
`;

const EXPLAINERS = `# Interactive explainers

An explainer lets the reader change an input and see the effect: a slider that changes an interest rate, a toggle between two algorithms, a step-through of a process.

## Structure

- One idea per widget. Controls first, then the result, then a one-line caption that states what to notice.
- Keep all state in one object and redraw everything from it in one \`render()\` function, called once at start and on every input event.
- Show the current value next to each slider, with units.
- Choose defaults that already show the interesting behavior.

${FENCE}html
<div class="card">
  <label>Rate <input id="rate" type="range" min="0" max="15" step="0.5" value="5"> <output id="rate-value"></output></label>
  <p class="result">After 10 years: <strong id="total"></strong></p>
</div>
<style>
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; }
label { display: flex; gap: 8px; align-items: center; color: var(--text-muted); }
input[type="range"] { flex: 1; accent-color: var(--accent); }
</style>
<script>
const state = { rate: 5 };
const money = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
function render() {
  document.getElementById('rate-value').textContent = state.rate + '%';
  document.getElementById('total').textContent = money.format(1000 * (1 + state.rate / 100) ** 10);
}
document.getElementById('rate').addEventListener('input', event => { state.rate = Number(event.target.value); render(); });
render();
</script>
${FENCE}

## Motion and canvas

- Animate with \`requestAnimationFrame\`, and stop the loop when nothing changes. Offer a play/pause \`<button type="button">\` for anything that runs longer than a few seconds.
- If \`prefers-reduced-motion\` is set, jump to the end state instead of animating.
- For \`<canvas>\`, size the backing store by \`devicePixelRatio\` and redraw on resize (\`ResizeObserver\` on the canvas container), or prefer SVG for fewer than a few hundred shapes.
- Never block the page with long loops; precompute in small steps.
`;

const MOCKUPS = `# Mockups

A mockup is a static sketch of an interface: a settings panel, a form, a dashboard layout. Use one when the user is designing or discussing a UI.

- Build it from plain HTML and CSS with the theme tokens, so it matches the reader's theme.
- Mark it as illustrative: a small caption such as "Sketch" in \`--text-faint\`.
- Use realistic but clearly placeholder content (names like "Project Atlas", round numbers).
- Spacing in multiples of 4 px; 8 px radius; one accent color for the primary action.
- Controls can be real elements, but they should not pretend to save or submit anything.
- Keep it to the part under discussion; a full application screen is rarely needed.
`;

/** Guide files by name, written into `WIDGET_GUIDE_FOLDER`. */
export const WIDGET_GUIDE_FILES: Readonly<Record<string, string>> = {
  'README.md': README,
  'charts.md': CHARTS,
  'diagrams.md': DIAGRAMS,
  'explainers.md': EXPLAINERS,
  'mockups.md': MOCKUPS,
};

/** The system prompt section that tells the agent widgets exist and where their guide is. */
export function getWidgetInstructions(vaultPath: string | undefined): string {
  const guide = `${vaultPath ? `${vaultPath.replace(/[\\/]+$/, '')}/` : ''}${WIDGET_GUIDE_FOLDER}/README.md`;
  return `## Interactive Widgets

When a chart, diagram, interactive explainer or UI mockup would make an answer clearer than prose, a table or code, include it as a fenced code block with the language \`claudian-widget\`; Claudian renders it as a live, sandboxed visual in the chat. Before writing the first widget in a conversation, read \`${guide}\` and the module it points to.

If the guide is unavailable: write an HTML fragment (style, then markup, then script), give the fence a \`title="…"\`, add \`libs="chartjs"\` to use Chart.js, and request nothing from the network; such requests fail. Use widgets only when they add something.`;
}
