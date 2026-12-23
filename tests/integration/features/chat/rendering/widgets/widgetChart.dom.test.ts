/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { within } from '@testing-library/dom';
import Chart, { type Plugin } from 'chart.js/auto';

import { element, format, shareLabel, wrapPlot } from '@/features/chat/rendering/widgets/widgetComponents';

// jsdom has no layout or canvas renderer. Let Chart.js calculate the ticks and run updates, then skip painting.
const headless: Plugin = {
  id: 'headless',
  beforeInit(chart) { chart.options.responsive = false; },
  beforeRender() { return false; },
};

let canvas: HTMLCanvasElement;
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('widget', { element, format, shareLabel, wrapPlot, noVisibleData: 'No chart data visible' });
  vi.stubGlobal('Chart', Chart);
  // jsdom has no media queries; without motion a chart settles on its first update.
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  Chart.register(headless);
  canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 240;
  const context = {
    canvas,
    save() {}, restore() {}, setTransform() {}, resetTransform() {}, clearRect() {},
    createLinearGradient: () => ({ addColorStop() {} }),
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

it.each(['line', 'area', 'bar', 'stacked'])('keeps both %s series readable after an update', async type => {
  Object.assign(canvas.dataset, { chart: type, labels: 'A,B', unit: ' h', series: JSON.stringify([
    { label: 'Now', values: [36, 0] }, { label: 'Before', values: [28, 8] },
  ]) });
  await loadChart();
  const chart = Chart.getChart(canvas)!;
  expect(chart.data.datasets).toHaveLength(2);
  expect(chart.options.scales?.y).toMatchObject({ stacked: type === 'stacked' });
  chart.data.datasets[1].data[1] = 15;
  chart.update('none');
  expect(within(document.body).getByRole('img', { name: /Now.*A 36 h.*B 0 h.*Before.*B 15 h/ })).toBe(canvas);
  chart.hide(1);
  expect(within(document.body).getByRole('img', { name: 'Now A 36 h, B 0 h' })).toBe(canvas);
});

it('gives a hand-written chart the chat font and theme colors', async () => {
  const root = document.documentElement;
  const theme = { '--font': 'Chat Sans', '--font-size': '16px', '--text-muted': 'rgb(90, 90, 90)', '--border': 'rgb(220, 220, 220)' };
  for (const [name, value] of Object.entries(theme)) root.style.setProperty(name, value);
  onTestFinished(() => root.removeAttribute('style'));
  await loadChart();
  const chart = new Chart(canvas, { type: 'scatter', data: { datasets: [{ label: 'Sleep', data: [{ x: 5, y: 52 }, { x: 9, y: 74 }] }] } });
  expect(chart.options.font).toMatchObject({ family: 'Chat Sans', size: 12 });
  expect(chart.scales.x.options).toMatchObject({ ticks: { color: 'rgb(90, 90, 90)' }, grid: { color: 'rgb(220, 220, 220)' } });
  expect(chart.legend?.options.position).toBe('bottom');
});

it('keeps values set while the opening animation still runs', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Chart.unregister(headless);
  // Animation needs a painted chart; drawing calls have nothing to show here.
  Object.setPrototypeOf(canvas.getContext('2d'), new Proxy({}, { get: () => () => undefined }));
  let animating!: () => void;
  let settled!: () => void;
  const started = new Promise<void>(resolve => { animating = resolve; });
  const finished = new Promise<void>(resolve => { settled = resolve; });
  const observer: Plugin = {
    id: 'observer',
    beforeInit(chart) {
      chart.options.responsive = false;
      Object.assign(chart.options.animation as object, { onProgress: animating, onComplete: settled });
    },
  };
  Chart.register(observer);
  onTestFinished(() => Chart.unregister(observer));
  Object.assign(canvas.dataset, { chart: 'bar', labels: 'A,B', values: '10,100' });
  await loadChart();
  const chart = Chart.getChart(canvas)!;
  await started;
  chart.data.datasets[0].data = [100, 10];
  chart.update('none');
  await finished;
  expect(chart.getDatasetMeta(0).data.map(bar => bar.y)).toEqual([100, 10].map(value => chart.scales.y.getPixelForValue(value)));
});

it('shows doughnut categories and values with no Cartesian axes', async () => {
  Object.assign(canvas.dataset, { chart: 'doughnut', labels: 'A,B', values: '45,55' });
  await loadChart();
  expect(Object.keys(Chart.getChart(canvas)!.scales)).toEqual([]);
  expect(within(document.body).getByRole('img', { name: 'A 45, B 55' })).toBe(canvas);
});

it('shows doughnut amounts and shares in keyboard-accessible controls that follow the visible slices', async () => {
  Object.assign(canvas.dataset, { chart: 'doughnut', labels: 'Open,Pending,Done', values: '12,5,33' });
  await loadChart();
  const view = within(document.body);
  const done = view.getByRole('button', { name: 'Done 33 (66%)', pressed: true });
  expect(view.getByRole('button', { name: 'Open 12 (24%)' })).toBeDefined();
  done.focus();
  done.click();
  expect(document.activeElement).toBe(done);
  expect(view.getByRole('button', { name: 'Done 33', pressed: false })).toBe(done);
  expect(view.getByRole('img', { name: 'Open 12, Pending 5' })).toBe(canvas);
  expect(view.getByRole('button', { name: 'Open 12 (' + (70.6).toLocaleString() + '%)' })).toBeDefined();
  done.click();
  expect(view.getByRole('button', { name: 'Done 33 (66%)', pressed: true })).toBe(done);
  expect(await axe(done.parentElement!)).toHaveNoViolations();
});

it('updates legend labels, values and units when data changes and omits percentages for zero totals', async () => {
  Object.assign(canvas.dataset, { chart: 'doughnut', labels: 'A,B', values: '4999,1', unit: ' h' });
  await loadChart();
  const view = within(document.body);
  expect(view.getByRole('button', { name: 'B 1 h (<' + (0.1).toLocaleString() + '%)' })).toBeDefined();
  const chart = Chart.getChart(canvas)!;
  chart.data.labels = ['Other'];
  chart.data.datasets[0].data = [0];
  chart.update('none');
  expect(view.getAllByRole('button')).toEqual([view.getByRole('button', { name: 'Other 0 h' })]);
  chart.destroy();
  expect(view.queryAllByRole('button')).toHaveLength(0);
});

it('names a doughnut with all slices hidden and restores only visible values', async () => {
  Object.assign(canvas.dataset, { chart: 'doughnut', labels: 'A,B', values: '45,55' });
  await loadChart();
  const chart = Chart.getChart(canvas)!;
  chart.toggleDataVisibility(0);
  chart.toggleDataVisibility(1);
  chart.update('none');
  expect(within(document.body).getByRole('img', { name: 'No chart data visible' })).toBe(canvas);
  expect(await axe(canvas)).toHaveNoViolations();
  chart.toggleDataVisibility(1);
  chart.update('none');
  expect(within(document.body).getByRole('img', { name: 'B 55' })).toBe(canvas);
});

it('keeps the chart title while describing an empty legend selection', async () => {
  canvas.setAttribute('aria-label', 'Hours');
  Object.assign(canvas.dataset, { chart: 'bar', labels: 'A', series: JSON.stringify([
    { label: 'Now', values: [10] }, { label: 'Before', values: [20] },
  ]) });
  await loadChart();
  const chart = Chart.getChart(canvas)!;
  chart.hide(0);
  chart.hide(1);
  const image = within(document.body).getByRole('img', { name: 'Hours' });
  expect(image.getAttribute('aria-description')).toBe('No chart data visible');
  chart.show(0);
  expect(image.getAttribute('aria-description')).toBe('Now A 10');
});

it('fills an area from zero even when all observations are close together', async () => {
  Object.assign(canvas.dataset, { chart: 'area', labels: 'A,B,C', values: '95,97,100' });
  await loadChart();
  expect(Chart.getChart(canvas)!.scales.y.min).toBe(0);
});
