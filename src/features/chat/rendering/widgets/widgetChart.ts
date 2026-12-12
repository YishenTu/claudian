import type { Chart as ChartJS } from 'chart.js';

import type { format as formatNumber, wrapPlot } from '@/features/chat/rendering/widgets/widgetComponents';

// Compiled as a standalone script after the UMD bundle inside the sandbox. No host imports.
declare const Chart: typeof ChartJS;

declare const window: Window & { widget: { format: typeof formatNumber; wrapPlot: typeof wrapPlot } };
const helpers = window.widget;

interface WidgetChartOptions {
  type: 'line' | 'bar';
  labels: string[];
  values: number[];
  format?: string | ((value: number) => string);
}

function chart(id: string | HTMLCanvasElement, { type, labels, values, format }: WidgetChartOptions) {
  const doc = window.document;
  const canvas = typeof id === 'string' ? doc.getElementById(id) : id;
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('widget.chart expected a canvas with the supplied ID');
  if (type !== 'line' && type !== 'bar') throw new Error('widget.chart supports line and bar charts');
  if (!Array.isArray(labels) || !Array.isArray(values) || labels.length !== values.length) {
    throw new Error('widget.chart needs one value per label');
  }

  const display = (value: unknown) => {
    if (typeof value !== 'number') return '—';
    return typeof format === 'function' ? format(value) : helpers.format(value, format);
  };
  const tick = (value: number) => typeof format === 'function' || Math.abs(value) < 1000
    ? display(value) : helpers.format(value, format, true);
  const style = getComputedStyle(doc.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const color = token('--palette-1');
  const font = { family: token('--font'), size: Math.max(11, Math.round(parseFloat(token('--font-size')) * 0.75)) };
  const muted = token('--text-muted');
  const surface = token('--surface');
  const line = type === 'line';

  helpers.wrapPlot(canvas);
  canvas.setAttribute('role', 'img');
  const alternative = canvas.hasAttribute('aria-label') || canvas.hasAttribute('aria-labelledby')
    ? 'aria-description' : 'aria-label';

  return new Chart<'line' | 'bar', number[], string>(canvas, {
    type,
    data: {
      labels,
      datasets: [line ? {
        data: values, borderColor: color, borderWidth: 2, borderJoinStyle: 'round', borderCapStyle: 'round',
        pointRadius: point => point.dataIndex === point.dataset.data.length - 1 ? 4 : 0,
        pointHoverRadius: 5, pointBackgroundColor: color, pointBorderColor: surface, pointBorderWidth: 2,
      } : {
        data: values, backgroundColor: color, borderRadius: 4, maxBarThickness: 36,
        categoryPercentage: 0.72, barPercentage: 0.9,
      }],
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      layout: { padding: { top: 6, right: 6 } },
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: {
          grid: { display: false }, border: { display: !line, color: token('--border') },
          ticks: { color: muted, font, padding: 8, maxRotation: 0, autoSkipPadding: 12, maxTicksLimit: 8 },
        },
        y: {
          beginAtZero: !line, border: { display: false }, grid: { color: token('--border'), drawTicks: false },
          ticks: {
            color: muted, font, padding: 8, maxTicksLimit: 5,
            callback(value, index, ticks) {
              const label = tick(Number(value));
              // A close range can round neighboring ticks to the same compact label.
              if (typeof format !== 'function' && ticks.some((t, i) => i !== index && tick(t.value) === label)) {
                return display(Number(value));
              }
              return label;
            },
          },
        },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: surface, borderColor: token('--border'), borderWidth: 1,
          cornerRadius: 6, padding: { x: 10, y: 6 }, caretSize: 0, caretPadding: 10, displayColors: false,
          titleColor: muted, titleFont: { ...font, weight: 400 }, titleMarginBottom: 2,
          bodyColor: token('--text'), bodyFont: { ...font, size: font.size + 1, weight: 600 },
          callbacks: { label: item => display(item.parsed.y) },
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
      afterUpdate({ data }) {
        const points = data.datasets[0].data.map((value, index) => String(data.labels?.[index]) + ' ' + display(value));
        canvas.setAttribute(alternative, points.join(', '));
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
  if (type !== 'line' && type !== 'bar') throw new Error('Expected line or bar in data-chart');
  const labels = list(data.labels, 'data-labels');
  if (!labels.every((entry): entry is string => typeof entry === 'string' && !!entry.trim())) {
    throw new Error('Expected text in data-labels');
  }
  const values = list(data.values, 'data-values').map(entry => {
    const value = typeof entry === 'string' && entry.trim() ? Number(entry) : entry;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Expected numbers in data-values');
    return value;
  });
  chart(canvas, {
    type, labels, values,
    format: data.unit ? n => helpers.format(n) + data.unit : data.format,
  });
}

Object.assign(helpers, { chart });
window.document.querySelectorAll<HTMLCanvasElement>('canvas[data-chart]').forEach(draw);
