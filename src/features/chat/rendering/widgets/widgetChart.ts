import type { Chart as ChartJS, ScriptableContext } from 'chart.js';

import type * as components from '@/features/chat/rendering/widgets/widgetComponents';

// Compiled as a standalone script after the UMD bundle inside the sandbox. No host imports.
declare const Chart: typeof ChartJS;

type ChartHelpers = Pick<typeof components, 'element' | 'format' | 'shareLabel' | 'wrapPlot'>;
declare const window: Window & { widget: ChartHelpers & { noVisibleData: string } };
const helpers = window.widget;

const chartTypes = ['line', 'bar', 'area', 'stacked', 'doughnut'] as const;
type ChartType = typeof chartTypes[number];

function isChartType(value: unknown): value is ChartType {
  return chartTypes.some(type => type === value);
}

interface WidgetChartOptions {
  type: ChartType;
  labels: string[];
  values?: number[];
  series?: { label: string; values: number[] }[];
  format?: string | ((value: number) => string);
}

type PlotType = 'line' | 'bar' | 'doughnut';

const style = getComputedStyle(window.document.documentElement);
const token = (name: string) => style.getPropertyValue(name).trim();
const baseSize = parseFloat(token('--font-size'));
const font = { family: token('--font'), size: Math.max(11, Math.round(baseSize * 0.75)) };
const muted = token('--text-muted');
const surface = token('--surface');

// The look every chart starts from, including ones a widget configures itself with `new Chart`.
const { defaults } = Chart;
Object.assign(defaults.font, font);
defaults.color = muted;
defaults.borderColor = token('--border');
defaults.animation = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ? false : Object.assign(defaults.animation || {}, { duration: 500, easing: 'easeOutQuart' });
// An animation still running would put back the values an update just replaced.
Chart.register({ id: 'widget-settle', beforeUpdate(chart) { chart.stop(); } });
// Points on the first or last value would otherwise be cut in half by the plot's edge.
Object.assign(defaults.datasets.scatter, { clip: 8 });
Object.assign(defaults.datasets.bubble, { clip: 8 });
defaults.plugins.legend.position = 'bottom';
Object.assign(defaults.plugins.legend.labels, { usePointStyle: true, boxHeight: 8, padding: 16 });
Object.assign(defaults.plugins.tooltip, {
  backgroundColor: surface, borderColor: token('--border'), borderWidth: 1,
  cornerRadius: 6, padding: { x: 10, y: 6 }, caretSize: 0, caretPadding: 10, usePointStyle: true,
  titleColor: muted, titleFont: { weight: 400 }, titleMarginBottom: 2,
  bodyColor: token('--text'), bodyFont: { size: font.size + 1, weight: 600 },
});

const dashes = [[], [5, 3], [2, 3]];
const tint = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;

/** A wash under a line that fades out toward the axis. */
function wash({ chart: { ctx, chartArea } }: ScriptableContext<'line'>, color: string, end: number) {
  // There is no plot area before the first layout.
  if (!chartArea) return 'transparent';
  const gradient = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
  gradient.addColorStop(0, tint(color, 20));
  gradient.addColorStop(1, tint(color, end));
  return gradient;
}

function updateLegend(legend: HTMLElement, chart: ChartJS<PlotType>, display: (n: number) => string) {
  const values = chart.data.datasets[0].data.map(Number);
  const total = values.reduce((sum, n, i) => chart.getDataVisibility(i) ? sum + n : sum, 0);
  const controller = chart.getDatasetMeta(0).controller;
  const buttons = legend.getElementsByTagName('button');
  // Keep the buttons mounted across updates so toggling a slice preserves keyboard focus.
  while (buttons.length > values.length) buttons[buttons.length - 1].remove();
  values.forEach((value, i) => {
    let button = buttons[i];
    if (!button) {
      button = helpers.element('button');
      button.type = 'button';
      button.addEventListener('click', () => {
        chart.toggleDataVisibility(i);
        chart.update('none');
      });
      legend.append(button);
    }
    const visible = chart.getDataVisibility(i);
    button.setAttribute('aria-pressed', String(visible));
    const color: unknown = controller.getStyle(i, false).backgroundColor;
    const amount = helpers.element('b');
    amount.textContent = display(value) + (visible && total ? ' (' + helpers.shareLabel(100 * value / total) + ')' : '');
    button.replaceChildren(String(chart.data.labels?.[i]) + ' ', amount);
    if (typeof color === 'string') button.style.setProperty('--slice', color);
  });
}

function chart(id: string | HTMLCanvasElement, { type, labels, values, series, format }: WidgetChartOptions) {
  const doc = window.document;
  const canvas = typeof id === 'string' ? doc.getElementById(id) : id;
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('widget.chart expected a canvas with the supplied ID');
  if (!isChartType(type)) throw new Error('Unknown chart type');
  const line = type === 'line' || type === 'area';
  const round = type === 'doughnut';
  const stacked = type === 'stacked';
  const groups = series ?? [{ label: '', values }];
  if (!Array.isArray(groups) || !groups.length || (round && groups.length !== 1)) throw new Error('Invalid chart series');
  for (const group of groups) {
    if (!Array.isArray(labels) || !labels.length || !Array.isArray(group?.values) || labels.length !== group.values.length) {
      throw new Error('widget.chart needs one value per label');
    }
    if (!group.values.every(Number.isFinite) || (round && group.values.some(n => n < 0))) throw new Error('Invalid chart value');
    if (series && (typeof group.label !== 'string' || !group.label.trim())) throw new Error('Expected a label for each series');
  }
  const multiple = groups.length > 1;

  const display = (value: unknown) => {
    if (typeof value !== 'number') return '—';
    return typeof format === 'function' ? format(value) : helpers.format(value, format);
  };
  const palette = (i: number) => token('--palette-' + (i % 6 + 1));

  const plot = helpers.wrapPlot(canvas);
  const legend = round ? helpers.element('div', 'w-legend') : null;
  if (legend) {
    // Keep the plot and its legend together in a single grid cell.
    const group = helpers.element('div');
    group.dataset.doughnut = '';
    plot.replaceWith(group);
    group.append(plot, legend);
  }
  canvas.setAttribute('role', 'img');
  const alternative = canvas.hasAttribute('aria-label') || canvas.hasAttribute('aria-labelledby')
    ? 'aria-description' : 'aria-label';

  return new Chart<PlotType, number[], string>(canvas, {
    type: round ? 'doughnut' : line ? 'line' : 'bar',
    data: {
      labels,
      datasets: groups.map(({ label, values }, i) => {
        const color = palette(i);
        const common = { label, data: values! };
        if (round) return { ...common, backgroundColor: labels.map((_, j) => palette(j)), borderWidth: 0, borderRadius: 4, spacing: 3, hoverOffset: 3 };
        if (line) return {
          ...common, borderColor: color, borderWidth: 2, borderDash: dashes[i % 3],
          cubicInterpolationMode: 'monotone', borderCapStyle: 'round', borderJoinStyle: 'round',
          fill: type === 'area' ? 'origin' : multiple ? false : 'start',
          backgroundColor: type === 'line' && multiple ? color : (context: ScriptableContext<'line'>) => wash(context, color, type === 'area' ? 8 : 0),
          pointRadius: point => point.dataIndex === point.dataset.data.length - 1 ? 4 : 0,
          pointHoverRadius: 5, pointBackgroundColor: color, pointBorderColor: surface, pointBorderWidth: 2,
        };
        return {
          ...common, backgroundColor: color, hoverBackgroundColor: `color-mix(in srgb, ${color} 82%, ${token('--text')})`,
          borderRadius: 4, maxBarThickness: 24, categoryPercentage: 0.56, barPercentage: 0.92,
          // A hairline of surface keeps stacked parts apart.
          ...(stacked ? { borderColor: surface, borderWidth: 1, borderSkipped: false } : {}),
        };
      }),
    },
    options: {
      responsive: true, maintainAspectRatio: false, ...(round ? { cutout: '72%' } : {}),
      layout: { padding: { top: 6, right: 6 } },
      interaction: round ? { mode: 'nearest', intersect: true } : { mode: 'index', intersect: false },
      scales: round ? {} : {
        x: {
          stacked,
          grid: { display: false }, border: { display: !line },
          ticks: { padding: 8, maxRotation: 0, autoSkipPadding: 12, maxTicksLimit: 8 },
        },
        y: {
          stacked,
          beginAtZero: type !== 'line', border: { display: false }, grid: { drawTicks: false },
          ticks: {
            padding: 10, maxTicksLimit: 4,
            callback(value, index, ticks) {
              const n = Number(value);
              if (typeof format === 'function' || Math.abs(n) < 1000) return display(n);
              const compact = (v: number) => helpers.format(v, format, true);
              const label = compact(n);
              // A close range can round neighboring ticks to the same compact label.
              return ticks.some((t, i) => i !== index && compact(t.value) === label) ? display(n) : label;
            },
          },
        },
      },
      plugins: {
        legend: {
          display: multiple,
          labels: type === 'line' ? {
            pointStyleWidth: 22,
            // Show each line as drawn: its dashes tell it apart without color. The default copies the end point instead.
            generateLabels: chart => defaults.plugins.legend.labels.generateLabels(chart).map((item, i) => ({
              ...item, pointStyle: 'line', strokeStyle: palette(i), lineWidth: 2, lineDash: dashes[i % 3],
            })),
          } : { pointStyle: 'rectRounded' },
        },
        tooltip: {
          displayColors: multiple,
          callbacks: { label: item => {
            const label = round ? item.label : item.dataset.label;
            return (label ? label + ' ' : '') + display(round ? item.raw : item.parsed.y);
          } },
        },
      },
    },
    plugins: [{
      id: 'widget-values',
      beforeDatasetsDraw(chart) {
        const active = line && chart.getActiveElements()[0];
        if (!active) return;
        const { ctx, chartArea } = chart;
        const x = active.element.x;
        ctx.save();
        ctx.strokeStyle = token('--text-faint');
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, chartArea.top);
        ctx.lineTo(x, chartArea.bottom);
        ctx.stroke();
        ctx.restore();
      },
      afterDraw(chart) {
        if (!round) return;
        const { ctx, chartArea: { left, right, top, bottom } } = chart;
        const values = chart.data.datasets[0].data.map(Number);
        const total = display(values.reduce((sum, n, i) => chart.getDataVisibility(i) ? sum + n : sum, 0));
        ctx.save();
        ctx.fillStyle = token('--text');
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        // Long totals shrink to stay inside the ring.
        ctx.font = `600 ${Math.min(baseSize * 1.6, (right - left) * 0.95 / total.length)}px ${font.family}`;
        ctx.fillText(total, (left + right) / 2, (top + bottom) / 2 + 1);
        ctx.restore();
      },
      afterDestroy() { legend?.parentElement?.replaceWith(plot); },
      afterUpdate(chart) {
        if (legend) updateLegend(legend, chart, display);
        const { data } = chart;
        const descriptions = data.datasets.flatMap((dataset, i) => {
          if (!chart.isDatasetVisible(i)) return [];
          const points = dataset.data.flatMap((value, index) =>
            chart.getDataVisibility(index) ? [String(data.labels?.[index]) + ' ' + display(value)] : []);
          if (!points.length) return [];
          return [(dataset.label ? dataset.label + ' ' : '') + points.join(', ')];
        });
        canvas.setAttribute(alternative, descriptions.join('. ') || helpers.noVisibleData);
      },
    }],
  });
}

function list(raw: string | undefined, name: string): unknown[] {
  const text = raw?.trim() ?? '';
  if (text && !text.startsWith('[')) return text.split(',').map(entry => entry.trim());
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch { /* Report the attribute name even if the browser truncated a misquoted array. */ }
  throw new Error('Expected a comma list or JSON array in ' + name);
}

function draw(canvas: HTMLCanvasElement) {
  const data = canvas.dataset;
  const type = data.chart;
  if (!isChartType(type)) throw new Error('Unknown data-chart type');
  const labels = list(data.labels, 'data-labels');
  if (!labels.every((entry): entry is string => typeof entry === 'string' && !!entry.trim())) {
    throw new Error('Expected text in data-labels');
  }
  const values = data.series ? undefined : list(data.values, 'data-values').map(entry => {
    const value = typeof entry === 'string' && entry.trim() ? Number(entry) : entry;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Expected numbers in data-values');
    return value;
  });
  chart(canvas, {
    type, labels, values, series: data.series ? JSON.parse(data.series) as WidgetChartOptions['series'] : undefined,
    format: data.unit ? n => helpers.format(n) + data.unit : data.format,
  });
}

Object.assign(helpers, { chart });
window.document.querySelectorAll<HTMLCanvasElement>('canvas[data-chart]').forEach(draw);
