/**
 * The widget guide Claudian writes into the Vault for agents to read on demand, so the system prompt
 * carries only a short pointer. Every provider can read Vault files, so no provider tool is needed.
 */

/** Vault-relative folder that holds the guide. */
export const WIDGET_GUIDE_FOLDER = '.claudian/widget-guide';

const FENCE = '```';

const README = `# Claudian widgets

Use a widget when a visual comparison or changing an input helps answer the question. Give the takeaway in the reply. Use Markdown for a few exact values and Mermaid for a simple flow.

Leave each fence unindented, with a blank line before and after the block. A short plain-text title without quotes or backticks names the frame for assistive technology. Keep data inline. Network requests fail and interactions stay local.

In Obsidian notes, widgets run in Reading view and Live Preview. Keep widget blocks outside lists, blockquotes and callouts so they render in both views. The note stores the widget code and its default values. If the user wants to paste a widget themselves, suggest **Copy for note** in the chat widget toolbar.

## Choose the view by question

Follow the reader's requested format. Otherwise, choose the view that answers their question. For example, a single log of project hours supports all these views.

| Question | View |
|---|---|
| Which projects took the most hours? | Rank projects by hours with horizontal bars. Use \`data-bars="rank"\` for long names. |
| How did we split our time? | If the categories divide one total without overlap, use a stacked bar with \`data-bars="share"\` or \`data-share\` for two parts. |
| How do this month and last month compare? | Show both values side by side per project, using grouped bars or a table. |
| Which projects gained or lost hours? | Plot signed changes around zero with \`data-bars="change"\`. Name the baseline, e.g. +4 h since last month. |
| Are we within budget? | Use \`data-bars="rank" data-target-label="Budget"\` on the group and \`data-target\` on each row for the marker. |
| How did hours trend over time? | Use a line with dates in order. |

At 320 px, keep names and key values readable without hover. Wrap long labels and show zero values explicitly. For comparison rows, multiple series or custom charts, read \`charts.md\`.

## Number and chart

${FENCE}claudian-widget title="Monthly revenue in US dollars" libs="chartjs"
<div data-kpi="June revenue · USD" data-note="Double January's $12,000">$24,000</div>
<canvas data-chart="line" data-labels="Jan,Feb,Mar,Apr,May,Jun" data-values="12000,15000,14000,19000,23000,24000" data-format="USD" aria-label="Monthly revenue"></canvas>
${FENCE}

- Put the answer first. A \`data-kpi\` div takes a label, plain text value and optional note. Add a labeled \`data-delta="+12% vs May"\` or a small \`data-sparkline="12,15,14,19,23,24"\` when useful. Group several in \`<div class="w-grid">\`.
- For one series with evenly spaced labels, use \`data-chart="line"\` or \`data-chart="bar"\` with \`libs="chartjs"\`. Give one raw number per label. Omit \`data-format\` for plain numbers, give a currency code, or use \`data-unit=" ms"\` for a suffix. For labels with commas use \`data-labels='["1,000","2,000"]'\`.
- Color custom markup with the theme variables: \`var(--palette-1)\` to \`var(--palette-6)\` for data, then \`--text\`, \`--text-muted\`, \`--border\` and \`--surface\`. For a fill with a label on it use \`color-mix(in srgb, var(--palette-1) 22%, var(--surface))\` and keep the label in \`--text\`. Fixed colors and \`px\` font sizes ignore the reader's theme and text size.
- Markup previews as you write. Charts and scripts run once the fence closes. Label illustrative data and keep units visible.

## Switch views and show a share

${FENCE}claudian-widget title="Plan pricing"
<div class="w-tabs">
  <section data-tab="Monthly"><div data-kpi="Per month">$12</div></section>
  <section data-tab="Annual">
    <div data-kpi="Per year">$120</div>
    <div data-share="16.67" data-left="Save $24" data-right="Pay $120"></div>
  </section>
</div>
${FENCE}

Each direct section becomes a view. Use short labels. Keep values that readers need to compare visible together. The first opens by default. A \`data-share\` div works anywhere. Supply a percentage from 0 to 100 and label both parts, highlighted share first.

## Live calculation

${FENCE}claudian-widget title="Ten years of compound interest"
<script>
const usd = n => widget.format(Math.round(n), 'USD');
widget.slider({label:'Annual rate', value:5, max:15, step:0.5, unit:'%'}, r => {
  const total = 1000 * (1 + r/100) ** 10;
  return {label:'10-year balance in USD, compounded annually', value:usd(total),
    share:100*(total-1000)/total, left:'Interest '+usd(total-1000), right:'Deposit $1,000'};
});
</script>
${FENCE}

Call \`widget.slider\` directly in the inline script where the card should appear. Set \`label\` and \`value\`. Defaults are \`min:0, max:100, step:1\` and no unit. Return a label and value, optionally a note and the three share fields. Check both endpoints. Round only for display. For several inputs or selectable presets, see \`widget.calculator\` in \`explainers.md\`.

## Custom HTML

For custom work read \`html.md\` for built-in classes, theme and sandbox rules. Examples in this folder include \`charts.md\` for Chart.js and updates, \`diagrams.md\` for SVG, \`explainers.md\` for custom controls or \`mockups.md\` for interface sketches.
`;

const HTML = `# Custom HTML widgets

## Write the fence

- Put the fence on its own, unindented, with a blank line before and after the block. Open with three backticks followed by \`claudian-widget title="Monthly revenue"\`. Close on its own line. Use four backticks at both ends if the body contains three.
- Give every widget a short plain-text title without double quotes or backticks. It names the frame for assistive technology. Put any visible heading in the markup.
- Add \`libs="chartjs"\` to the opening line only when using Chart.js 4 (global \`Chart\`). It is the only bundled library.
- Write an HTML fragment. Skip \`<style>\` unless you need custom CSS. Put any styles first, then markup with useful starting values, then a plain inline \`<script>\` if needed. Omit page wrappers. The reader sees the markup as it streams. Scripts run in order once the fence closes.
- Run setup directly at the end of the script. Scripts run after the widget markup. Find elements by ID or selector because \`document.currentScript\` can be outside the original container. Attach listeners in the script with \`addEventListener\`. Inline event handlers can fire during a partial preview.

## Built-in styles

Use these classes first. They work while the widget streams, follow the chat theme and need no setup.

- \`w-card\` groups controls in a panel. Separate sections with \`<hr>\`. \`w-row\` spaces items across a wrapping row. \`w-grid\` fits as many columns as the width allows.
- Use \`w-hero\` for one main number, \`w-metric\` for inline values and \`w-caption\` for labels or context.
- \`w-control\` styles a native text input, textarea, slider or select. A slider's track fills to its value by itself. Use native checkboxes and radio buttons or a checkbox with \`w-switch\`. Always provide a label. Use \`w-button\` for one primary action. Plain buttons inside \`w-card\` are secondary.
- \`w-tabs\` turns direct \`<section data-tab="Name">\` children into a segmented control (\`w-segments\`). Use short unique names and label the group with \`aria-label\`.
- \`w-table\` aligns the first column left and other columns right. Use native \`<details><summary>…</summary>…</details>\` for optional detail.
- \`w-badge\` marks a short status. \`w-callout\` highlights a note. Set \`data-tone\` to \`success\`, \`warning\` or \`danger\` only when the meaning is clear. A drop in cost can be good.
- \`w-diagram\` gives inline SVG rectangles, paths, lines and labels theme colors.
- Helpers generate \`w-number\` for an editable value and \`w-item\`, \`w-track\` and \`w-stack\` for comparison rows. Let the helpers create these elements.
- \`w-bar\` highlights one share against a paler track for the rest. Set its only child's width to that percentage and label both parts in text, highlighted share first.
- \`w-plot\` reserves space for a chart. Put only the canvas inside. Doughnuts generate an interactive \`w-legend\` beside it, or below it when space is tight.

## Make the answer easy to see

- Emphasize one number, comparison or path. Use a short visible label with units and a quieter line of context. Skip a heading if the surrounding reply already supplies it.
- Start with one column at 320 px. Let rows wrap, set \`min-width: 0\` on flexible children, and stack controls before shrinking labels.
- Claudian hides scrollbars inside widgets. Let content grow vertically and avoid nested scrolling. If a wide table must scroll, use an \`overflow-x: auto\` wrapper and add a visible hint that more columns are available.
- Keep the background transparent. Charts and diagrams can sit directly on the page. When controls need grouping, use one \`w-card\`. Use spacing and alignment within it. Skip nested cards, decorative gradients and edge shadows.
- Inherit the chat font and size. Use \`em\` for relative sizes, about \`0.81em\` for secondary labels and weight 600 for emphasis. Use \`font: inherit\` on controls and \`font-variant-numeric: tabular-nums\` on changing values.
- Keep essential information visible without hover or color cues. Use native controls, label inputs, give buttons action names and \`type="button"\`, and keep keyboard focus visible. Use motion only to explain a change and honor reduced motion.

## Theme

Use the supplied light or dark theme by default. If the reader requests specific brand colors, choose contrasting foreground and background pairs.

| Variable | Use |
|---|---|
| \`--radius\` | Obsidian corner radius. Fall back to 8px. |
| \`--text\`, \`--text-muted\`, \`--text-faint\` | Main text, supporting labels, nonessential hints |
| \`--surface\` | Opaque fill for panels and tooltips |
| \`--surface-raised\` | Table stripes and grouped areas |
| \`--border\` | Separation, even when the two surfaces look alike |
| \`--accent\`, \`--text-on-accent\` | The reader's Obsidian accent, for a single highlight. Built-in controls use \`--text\`. |
| \`--palette-1\` … \`--palette-6\` | Data series in order (blue, orange, cyan, red, purple, green). Keep the order so neighbors stay distinct for color-blind readers. |
| \`--font\`, \`--font-mono\`, \`--font-size\` | Chat fonts and base size. The body already uses the chat font and size. |

In scripts, read them with \`getComputedStyle(document.documentElement).getPropertyValue('--palette-1').trim()\`. The result can be \`rgb(...)\` or \`color(...)\`. Never append hex opacity digits. For a CSS or SVG tint use \`color-mix(in srgb, var(--palette-1) 15%, var(--surface))\` and keep labels in \`--text\`.

## Check before sending

- Height follows content up to 2000 px. Aim for 200–500 px for most widgets. Keep content in normal flow so the frame measures it. Avoid page heights based on \`vh\`, \`100%\` or \`innerHeight\`. Floating details may clip at the edges.
- Keep data and scripts inline. Use \`data:\` for small images. The sandbox has no access to the Vault, Obsidian or chat. Avoid network requests, external assets, storage, cookies, frames, links, navigation, dialogs, downloads, form submission, \`eval\` and \`new Function\`.
- Check IDs, units, long labels and extreme inputs. Script errors appear below the widget. Built-in tabs and calculator inputs survive frame reloads while mounted. Custom scripts start over. Choose defaults for every load. The reader can reset a widget to its defaults. Keep results in visible text. The widget cannot send messages or write notes.
`;

const CHARTS = `# Charts

## Comparing categories

Use HTML rows to keep long labels and exact values visible while streaming. Supply rows in the desired order. Use plain numbers without commas or units in \`data-value\` and \`data-target\`. Put the unit on the group. For share bars or doughnuts, use at most six colors. Combine smaller categories only when that preserves the answer. No library is needed for rows.

${FENCE}claudian-widget title="Change in project hours since last month"
<div class="w-caption">Hours compared with last month</div>
<div data-bars="change" data-unit=" h">
  <div data-value="11">Sync reliability</div>
  <div data-value="-8">Mobile polish</div>
  <div data-value="0">Documentation</div>
</div>
${FENCE}

- \`rank\` uses a shared zero baseline for nonnegative values. For a reference, put \`data-target-label="Budget"\` on the group and \`data-target="40"\` on each relevant row.
- \`change\` shows signed differences. Name the baseline in a visible caption and supply the differences as numbers.
- \`share\` shows a stacked bar and labeled percentages for nonnegative parts of one total. Use the raw amounts. A zero total has no percentages.

## Charts with axes or slices

For a fixed line or bar use \`canvas[data-chart]\` from the quick start. Use \`widget.chart\` to update a series from code. Include \`libs="chartjs"\` in the fence. The helper handles sizing, colors, fonts, axes, hover values and accessible text. Show the takeaway while the chart loads.

${FENCE}claudian-widget title="Monthly revenue in US dollars" libs="chartjs"
<div class="w-caption">June revenue · USD</div>
<div class="w-hero">$24,000</div>
<div class="w-caption">Double January's $12,000</div>
<div class="w-plot"><canvas id="revenue" aria-label="Monthly revenue"></canvas></div>
<script>
widget.chart('revenue', {
  type: 'line',
  labels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'],
  values: [12000, 15000, 14000, 19000, 23000, 24000],
  format: 'USD'
});
</script>
${FENCE}

- Pass the canvas ID without \`#\`. The \`w-plot\` wrapper reserves 190–280 px, depending on width, and more in the expanded view. A bare canvas gets a wrapper when the script runs.
- Choose \`type: 'line'\` for trends or \`type: 'bar'\` for categories and discrete periods. Supply short \`labels\` and one numeric entry in \`values\` per label. Bars start at zero.
- Omit \`format\` for plain numbers. Pass a currency code like \`'EUR'\` or a function like \`n => n + ' ms'\` for other units. Large axis labels can shorten to $25K. Hover for the full value.
- Save the returned Chart instance to update it from controls as in \`explainers.md\`. The text alternative updates with the chart. Keep any visible summary in sync too.
- Use the supplied data, label illustrative values and round only for display.

## Multiple series and composition

${FENCE}claudian-widget title="Project hours by month" libs="chartjs"
<canvas data-chart="bar" data-labels="Editor,Search,Sync" data-unit=" h"
  data-series='[{"label":"This month","values":[36,29,22]},{"label":"Last month","values":[28,34,11]}]'></canvas>
${FENCE}

For grouped bars, lines or filled areas use \`bar\`, \`line\` or \`area\` with \`data-series\` in place of \`data-values\`. Give each series a short label and a number per category. The same array works as \`series\` in \`widget.chart\`. Use \`stacked\` only when the series add up meaningfully. Use \`doughnut\` with one nonnegative \`data-values\` list for a few shares. Its legend shows amounts and percentages of the visible total. Readers can toggle each slice.

## Custom charts

Use \`new Chart(canvas, config)\` directly for custom horizontal bars, scatter plots or custom scales. Give the canvas a dedicated \`w-plot\` parent, set \`maintainAspectRatio: false\` and color the data with the palette tokens. Fonts, text, grid, legend and tooltips already follow the theme. Label the canvas and include the key values in text.

- Use category labels for evenly spaced dates. For uneven dates, use numeric timestamps on a \`linear\` x-axis and format ticks and tooltips as dates. The bundle has no date adapter for \`time\` scales.
- For long names use \`indexAxis: 'y'\`, allow about 28 px per row plus 40 px for the axis and wrap labels with arrays of lines. Start bars at zero.
- Use one palette color per series, distinguish overlapping lines with dashes or point shapes and put the legend below the plot. Mute context series to emphasize one trend.
`;

const DIAGRAMS = `# Diagrams

Use inline SVG when placement or emphasis matters. Here the API is the only component the browser talks to directly.

${FENCE}claudian-widget title="How a browser reaches the database"
<style>
svg { display: block; width: 100%; max-width: 440px; height: auto; margin: auto; color: var(--text-muted); }
rect, line { vector-effect: non-scaling-stroke; }
rect { fill: var(--surface); stroke: var(--border); }
.api { fill: color-mix(in srgb, var(--palette-1) 12%, var(--surface)); stroke: var(--palette-1); }
text { fill: var(--text); font-size: 16px; text-anchor: middle; dominant-baseline: central; }
.sub { fill: var(--text-muted); font-size: 13px; }
line { stroke: currentColor; stroke-width: 1.25; marker-end: url(#arrow); }
</style>
<svg viewBox="0 0 360 68" role="img" aria-labelledby="flow">
  <title id="flow">The browser sends a request to the API, which queries the database.</title>
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
      <path d="M0 0L10 5L0 10Z" fill="currentColor"/>
    </marker>
  </defs>
  <rect x="1" y="4" width="98" height="60" rx="7"/>
  <text x="50" y="25">Browser</text><text class="sub" x="50" y="45">Client</text>
  <line x1="103" y1="34" x2="127" y2="34"/>
  <rect class="api" x="131" y="4" width="98" height="60" rx="7"/>
  <text x="180" y="25" font-weight="600">API</text><text class="sub" x="180" y="45">REST</text>
  <line x1="233" y1="34" x2="257" y2="34"/>
  <rect x="261" y="4" width="98" height="60" rx="7"/>
  <text x="310" y="25">Database</text><text class="sub" x="310" y="45">Postgres</text>
</svg>
${FENCE}

## Fit the labels first

- Start with a \`viewBox\` 320–360 units wide and 15–16 unit labels. At 320 px wide, the example renders 16-unit text at about 14 px. Cap the displayed width so labels stay in proportion to the chat.
- Budget roughly half a font size per Latin letter and a full one per CJK character, plus padding. Check wide letters. Center labels on the node. Add a quieter second line only when it supplies useful detail. SVG text needs explicit line breaks with \`<tspan x="…" dy="1.2em">\`.
- Keep at least 24 units clear for each arrow. For longer labels or more steps, stack nodes vertically or split the flow into stages. Avoid crossing connectors.
- Highlight the step under discussion with an outline and a light tint. Use dashed lines for optional paths and explain the distinction in text. Include the relationship in the SVG title.
`;

const EXPLAINERS = `# Interactive explainers

For a single slider use \`widget.slider\` from the quick start. For two or three related inputs use \`widget.calculator\` in an inline script. Each key names a value in the calculation. Give a range the usual slider options or provide an array of \`choices\` and a matching initial \`value\`. Choices can be numbers or strings. The result has the same fields as \`widget.slider\`.

${FENCE}claudian-widget title="Growth of a 1000 dollar deposit"
<script>
widget.calculator({
  years: {label:'Term', choices:[5,10,20], value:10, unit:' yr'},
  rate: {label:'Annual rate', min:0, max:12, step:0.1, value:6.5, unit:'%'}
}, ({years, rate}) => {
  const balance = 1000 * (1 + rate / 100) ** years;
  return {label:years + '-year balance', value:widget.format(Math.round(balance), 'USD')};
});
</script>
${FENCE}

## Custom controls

For custom controls, adapt this full example. Let the reader change one assumption and see both the result and what drives it. Start with a useful example. Here the deposit stays fixed. The bar shows how much of the final balance comes from interest.

${FENCE}claudian-widget title="Ten years of compound interest"
<div class="w-card">
  <div class="w-row">
    <label for="rate">Annual rate</label>
    <output class="w-metric" for="rate" id="percent">5%</output>
  </div>
  <input class="w-control" id="rate" type="range" min="0" max="15" step="0.5" value="5">
  <hr>
  <div class="w-caption">10-year balance in USD, compounded annually</div>
  <output class="w-hero" for="rate" id="total">$1,629</output>
  <div class="w-bar" aria-hidden="true"><div id="interest" style="width: 38.61%"></div></div>
  <div class="w-row w-caption"><span>Interest <span id="gain">$629</span></span><span>Deposit $1,000</span></div>
</div>
<script>
const byId = id => document.getElementById(id);
const rate = byId('rate');
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 0
}).format;
function render() {
  const r = rate.valueAsNumber;
  const total = 1000 * (1 + r / 100) ** 10;
  byId('percent').value = r + '%';
  byId('total').value = usd(total);
  byId('gain').textContent = usd(total - 1000);
  byId('interest').style.width = ((total - 1000) / total * 100) + '%';
}
rate.addEventListener('input', render);
render();
</script>
${FENCE}

## Adapt it

- Match the starting HTML to the first render. Read current inputs in one function and update just the outputs and marks. Keep the controls in place so dragging and keyboard focus survive each update. Test both ends of the range.
- With several inputs, offer presets or a reset button. Set the values and call \`render()\`. Keep native focus rings or add a clear \`:focus-visible\` outline.
- For a live chart, add \`libs="chartjs"\` and save \`const chart = widget.chart(id, options)\` once as in \`charts.md\`. Inside \`render()\` set \`chart.data.datasets[0].data\` to the new values and call \`chart.update('none')\`. Update the visible takeaway and units to match.

## Motion and drawing

- Prefer SVG for a few shapes. For custom canvas drawing, scale the backing store by \`devicePixelRatio\` and redraw on container resize with \`ResizeObserver\`.
- Use \`requestAnimationFrame\` while something changes. Bound the work per frame and stop when idle. Provide play and pause for longer sequences. Show the end state immediately when \`matchMedia('(prefers-reduced-motion: reduce)').matches\`.
`;

const MOCKUPS = `# Mockups

Sketch only the part of the interface the reader is deciding about. Use realistic sample content and label the sketch visibly. This example lets a settings row wrap when the action no longer fits beside the description.

${FENCE}claudian-widget title="Sketch of export settings"
<div class="w-caption">Sketch · Export settings</div>
<div class="w-card">
  <div class="w-row">
    <div>Export folder<div class="w-caption">Atlas / Reports</div></div>
    <button type="button" disabled>Change</button>
  </div>
  <hr>
  <div class="w-row">
    <div>Export notes<div class="w-caption">12 notes changed</div></div>
    <button type="button" class="w-button" disabled>Export</button>
  </div>
</div>
${FENCE}

Use HTML and CSS alone for a static sketch. Reserve \`w-button\` for the primary action. Disable illustrative controls and omit window chrome. If the reader wants to try an interaction, use \`explainers.md\` and make clear which changes last only in the preview.
`;

/** Guide files by name, written into `WIDGET_GUIDE_FOLDER`. */
export const WIDGET_GUIDE_FILES: Readonly<Record<string, string>> = {
  'README.md': README,
  'html.md': HTML,
  'charts.md': CHARTS,
  'diagrams.md': DIAGRAMS,
  'explainers.md': EXPLAINERS,
  'mockups.md': MOCKUPS,
};

/** The system prompt section that tells the agent widgets exist and where their guide is. */
export function getWidgetInstructions(vaultPath: string | undefined): string {
  const guide = `${vaultPath ? `${vaultPath.replace(/[\\/]+$/, '')}/` : ''}${WIDGET_GUIDE_FOLDER}/README.md`;
  return `## Interactive Widgets

When a chart, diagram, interactive explainer or UI mockup clarifies the answer, use a \`claudian-widget\` fence. Before the first widget in a conversation, read \`${guide}\` for common charts, numbers, comparisons, tabs and sliders. For custom HTML, read html.md and the relevant example together (charts.md, diagrams.md, explainers.md or mockups.md) in the same folder.

When asked to embed a widget in a note, insert the complete \`claudian-widget\` fence on its own, unindented, with a blank line before and after. Place it outside lists, blockquotes and callouts. Keep its \`title\` and any \`libs\` on the opening line.

If the guide is unavailable, give the fence a \`title="…"\`, add \`libs="chartjs"\` for Chart.js and write an HTML fragment with styles first, markup then script. Widgets run in a sandbox without network access.`;
}
