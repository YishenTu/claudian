/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { within } from '@testing-library/dom';
import Chart, { type Plugin } from 'chart.js/auto';

import { format, wrapPlot } from '@/features/chat/rendering/widgets/widgetComponents';

// jsdom has no layout or canvas renderer. Let Chart.js calculate the ticks and run updates, then skip painting.
const headless: Plugin = {
  id: 'headless',
  beforeInit(chart) { chart.options.responsive = false; },
  beforeRender() { return false; },
};

let canvas: HTMLCanvasElement;
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('widget', { format, wrapPlot });
  vi.stubGlobal('Chart', Chart);
  Chart.register(headless);
  canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 240;
  const context = {
    canvas,
    save() {}, restore() {}, setTransform() {}, resetTransform() {}, clearRect() {},
    measureText: (text: string) => ({ width: text.length * 6 }),
  } satisfies Partial<Omit<CanvasRenderingContext2D, 'measureText'>> & {
    measureText(text: string): Pick<TextMetrics, 'width'>;
  };
  Object.defineProperty(canvas, 'getContext', { value: () => context });
  document.body.append(canvas);
});

afterEach(() => {
  Chart.getChart(canvas)?.destroy();
  Chart.unregister(headless);
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function loadChart() {
  return import('@/features/chat/rendering/widgets/widgetChart');
}

it.each([
  ['A,B', '1,', /data-values/],
  ['["A",2]', '[1,2]', /data-labels/],
  ['A,B', '1', /one value per label/],
] as const)('rejects invalid chart labels %s and values %s', async (labels, values, error) => {
  Object.assign(canvas.dataset, { chart: 'bar', labels, values });
  await expect(loadChart()).rejects.toThrow(error);
});

it('names an untitled bar chart with its labels, values and units', async () => {
  Object.assign(canvas.dataset, { chart: 'bar', labels: 'A, B', values: '32, 19', unit: ' ms' });
  await loadChart();
  expect(within(document.body).getByRole('img', { name: 'A 32 ms, B 19 ms' })).toBe(canvas);
  expect(await axe(canvas)).toHaveNoViolations();
});

it('keeps the title and expands compact ticks when updated values are too close', async () => {
  canvas.setAttribute('aria-label', 'Revenue');
  Object.assign(canvas.dataset, { chart: 'line', labels: '["Jan","Feb"]', values: '[10000,15000]', format: 'USD' });
  await loadChart();
  const chart = Chart.getChart(canvas)!;
  const currency = { style: 'currency', currency: 'USD', minimumFractionDigits: 0 } as const;
  const usd = new Intl.NumberFormat(undefined, { ...currency, maximumFractionDigits: 4 });
  const axisLabels = () => chart.scales.y.ticks.map(tick => tick.label);
  const view = within(document.body);
  function expectDescription(a: number, b: number) {
    const image = view.getByRole('img', { name: 'Revenue' });
    expect(image.getAttribute('aria-description')).toBe('Jan ' + usd.format(a) + ', Feb ' + usd.format(b));
  }
  expectDescription(10000, 15000);
  expect(axisLabels()).toContain((10000).toLocaleString(undefined, { ...currency, notation: 'compact' }));

  for (const [a, b] of [[12000, 12002], [0.0001, 0.0002], [12000.0001, 12000.0002]]) {
    chart.data.datasets[0].data = [a, b];
    chart.update('none');
    const labels = axisLabels();
    expect(labels.length).toBeGreaterThan(1);
    expect(new Set(labels).size).toBe(labels.length);
    expectDescription(a, b);
  }
  expect(await axe(canvas)).toHaveNoViolations();
});
