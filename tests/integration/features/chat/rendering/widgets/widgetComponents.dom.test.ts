/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { fireEvent, within } from '@testing-library/dom';

import { WIDGET_GUIDE_FILES } from '@/core/prompt/widgetGuide';
import { createPreview, createSlider, followRanges, format, prepare } from '@/features/chat/rendering/widgets/widgetComponents';

let root: HTMLElement;
beforeEach(() => { root = document.body.createDiv(); });
afterEach(() => { root.remove(); });

it('switches between the guide panels with named buttons and shows both parts of the annual price', async () => {
  const example = WIDGET_GUIDE_FILES['README.md'].split('```').find(block => block.includes('class="w-tabs"'))!;
  root.innerHTML = example.slice(example.indexOf('\n'));
  prepare(root);
  const view = within(root);
  const first = view.getByRole('button', { name: 'Monthly', pressed: true });
  const second = view.getByRole('button', { name: 'Annual', pressed: false });
  expect(view.getByText('$12').closest('section')!.hidden).toBe(false);
  expect(view.getByText('$120').closest('section')!.hidden).toBe(true);
  second.focus();
  fireEvent.click(second);
  expect(document.activeElement).toBe(second);
  expect(first.getAttribute('aria-pressed')).toBe('false');
  expect(view.getByText('$12').closest('section')!.hidden).toBe(true);
  expect(view.getByText('$120').closest('section')!.hidden).toBe(false);
  expect(view.getByText('Save $24')).toBeDefined();
  expect(view.getByText('Pay $120')).toBeDefined();
  expect((await axe(root)).violations).toEqual([]);
});

it('keeps the selected preview tab while only the unfinished script changes', () => {
  const preview = createPreview(root, markup => { root.innerHTML = markup; });
  const tabs = '<div class="w-tabs"><section data-tab="One">A</section><section data-tab="Two">B</section></div>';
  const view = within(root);
  preview(tabs + '<script>const a =');
  const second = view.getByRole('button', { name: 'Two' });
  second.focus();
  fireEvent.click(second);
  preview(tabs + '<script>const a = 42;');
  expect(view.getByRole('button', { name: 'Two', pressed: true })).toBe(second);
  expect(document.activeElement).toBe(second);

  preview(tabs + '<script>const a = 42;</SCRIPT><p>Next</p>');
  expect(view.getByText('Next')).toBeDefined();
  preview(tabs + '<script>const b =');
  preview('<p>Correction</p><script>const a =');
  expect(view.getByText('Correction')).toBeDefined();
});

it('treats captions as plain text and skips invalid preview percentages', () => {
  root.innerHTML = '<div data-kpi="&lt;b&gt;Price&lt;/b&gt;" data-note="A &amp; B">$7</div>'
    + '<div data-share="bad" data-left="Missing" data-right="Other"></div>';
  prepare(root);
  expect(within(root).getByText('<b>Price</b>')).toBeDefined();
  expect(within(root).getByText('A & B')).toBeDefined();
  expect(within(root).queryByText('Missing')).toBeNull();
});

it.each([undefined, 'USD'])('preserves small differences in %s values', currency => {
  const expected = new Intl.NumberFormat(undefined, {
    ...(currency && { style: 'currency', currency }), maximumFractionDigits: 4,
  });
  for (const value of [0.0001, 0.0002, 12000.0001]) expect(format(value, currency)).toBe(expected.format(value));
});

it('keeps slider focus while updating the input, accessible result and both parts of the comparison', async () => {
  root.append(createSlider({ label: 'Rate', value: 5, max: 15, step: 0.5, unit: '%' }, rate => ({
    label: 'Balance', value: format(100 + rate, 'USD'), share: rate, left: 'Gain ' + rate, right: 'Base 100',
  })));
  const view = within(root);
  const slider = view.getByRole('slider', { name: 'Rate' });
  const result = view.getByRole('status', { name: 'Balance' });
  const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 0 });
  expect(result.textContent).toBe(usd.format(105));
  const fill = root.querySelector<HTMLElement>('.w-bar > *')!;
  slider.focus();
  for (const value of [0, 12.5, 15]) {
    fireEvent.input(slider, { target: { value: String(value) } });
    expect(document.activeElement).toBe(slider);
    expect(slider.getAttribute('aria-valuetext')).toBe(value + '%');
    expect(result.textContent).toBe(usd.format(100 + value));
    expect(view.getByText('Gain ' + value)).toBeDefined();
    expect(view.getByText('Base 100')).toBeDefined();
    expect(root.querySelector('.w-bar > *')).toBe(fill);
    expect(fill.style.width).toBe(value + '%');
  }
  expect((await axe(root)).violations).toEqual([]);
});

it('fills the track of a hand-written slider to its value, however the value changes', async () => {
  root.innerHTML = '<form><input class="w-control" type="range" aria-label="Price" min="50" max="250" value="100">'
    + '<input class="w-control" type="range" aria-label="Deposit" value="20"><button type="button">Preset</button>'
    + '<button type="reset">Start over</button></form>';
  prepare(root);
  followRanges(root);
  const view = within(root);
  const price = view.getByRole<HTMLInputElement>('slider', { name: 'Price' });
  const deposit = view.getByRole<HTMLInputElement>('slider', { name: 'Deposit' });
  const read = () => [price, deposit].map(input => input.style.getPropertyValue('--fill'));
  const fills = () => new Promise<string[]>(resolve => { requestAnimationFrame(() => resolve(read())); });
  expect(read()).toEqual(['25%', '20%']);

  // The widget's own handlers move other sliders without firing events on them.
  price.addEventListener('input', () => { deposit.value = '40'; });
  fireEvent.input(price, { target: { value: '200' } });
  expect(await fills()).toEqual(['75%', '40%']);
  const preset = view.getByRole('button', { name: 'Preset' });
  // A widget's script runs after the runtime, so its window listeners do too.
  const applyPreset = () => { price.value = '250'; };
  window.addEventListener('click', applyPreset);
  fireEvent.click(preset);
  window.removeEventListener('click', applyPreset);
  expect(await fills()).toEqual(['100%', '40%']);
  // The browser restores the values only after the event.
  fireEvent.click(view.getByRole('button', { name: 'Start over' }));
  expect(await fills()).toEqual(['25%', '20%']);
});

it('clears a slider comparison when the current result omits it and restores it on the next valid value', () => {
  root.append(createSlider({ label: 'Share', value: 5 }, share => ({
    label: 'Total', value: share, share: share || undefined, left: 'Part', right: 'Rest',
  })));
  const view = within(root);
  const slider = view.getByRole('slider', { name: 'Share' });
  expect(view.getByText('Rest')).toBeDefined();
  fireEvent.input(slider, { target: { value: '0' } });
  expect(view.queryByText('Rest')).toBeNull();
  fireEvent.input(slider, { target: { value: '25' } });
  expect(view.getByText('Rest')).toBeDefined();
  expect(root.querySelector<HTMLElement>('.w-bar > *')!.style.width).toBe('25%');
});

it('supports arrow navigation and wrapped tab labels without losing keyboard focus', () => {
  root.innerHTML = '<div class="w-tabs"><section data-tab="A">First</section><section data-tab="Long name">Other</section></div>';
  prepare(root);
  const view = within(root);
  const first = view.getByRole('button', { name: 'A' });
  first.focus();
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  const next = view.getByRole('button', { name: 'Long name', pressed: true });
  expect(document.activeElement).toBe(next);
  expect(view.getByText('Other').hidden).toBe(false);
  fireEvent.keyDown(next, { key: 'Home' });
  expect(document.activeElement).toBe(first);
});

it('calculates from a choice and a precise editable range without committing an invalid edit', async () => {
  const { createCalculator } = await import('@/features/chat/rendering/widgets/widgetComponents');
  root.append(createCalculator({
    months: { label: 'Term', value: 6, choices: [6, 12], unit: ' mo' },
    rate: { label: 'Rate', value: 2, max: 10, step: 0.1, unit: '%' },
  }, ({ rate, months }) => ({ label: 'Total', value: Number(rate) * Number(months) })));
  const view = within(root);
  const result = view.getByRole('status', { name: 'Total' });
  const slider = view.getByRole<HTMLInputElement>('slider', { name: 'Rate' });
  const field = view.getByRole<HTMLInputElement>('spinbutton', { name: 'Rate' });
  expect(result.textContent).toBe('12');
  fireEvent.click(view.getByRole('button', { name: '12 mo' }));
  fireEvent.input(field, { target: { value: '3.5' } });
  expect(slider.value).toBe('3.5');
  expect(result.textContent).toBe('42');
  fireEvent.input(field, { target: { value: '' } });
  expect(result.textContent).toBe('42');
  fireEvent.blur(field);
  expect(field.value).toBe('3.5');
  fireEvent.input(field, { target: { value: '1' } });
  fireEvent.input(field, { target: { value: '15' } });
  expect(field.value).toBe('15');
  fireEvent.blur(field);
  expect(field.value).toBe('10');
  expect(result.textContent).toBe('120');
  fireEvent.input(slider, { target: { value: '0' } });
  expect(field.value).toBe('0');
  expect(result.textContent).toBe('0');
  expect(await axe(root)).toHaveNoViolations();
});

it('previews signed changes, zeroes and part-to-whole labels without depending on hover', () => {
  root.innerHTML = '<div data-bars="change" data-unit=" h"><div data-value="-4">Lost</div><div data-value="8">Gained</div><div data-value="0">Flat</div></div>'
    + '<div data-bars="share"><div data-value="3">Docs</div><div data-value="1">Tests</div></div>'
    + '<div data-kpi="Edits" data-delta="+3" data-sparkline="1,2,4">4</div>';
  prepare(root);
  const view = within(root);
  for (const text of ['-4 h', '+8 h', '0 h', '75%', '25%', '+3']) expect(view.getByText(text)).toBeDefined();
  expect(view.getByRole('img', { name: '1, 2, 4' })).toBeDefined();
});

it.each([
  [4999, 1, '>' + (99.9).toLocaleString(), '<' + (0.1).toLocaleString()],
  [999, 1, (99.9).toLocaleString(), (0.1).toLocaleString()],
  [1, 0, '100', '0'],
] as const)('distinguishes small shares from exact endpoints for %s and %s', (a, b, first, second) => {
  root.innerHTML = '<div data-bars="share"><div data-value="' + a + '">Done</div><div data-value="' + b + '">Pending</div></div>';
  prepare(root);
  expect(within(root).getByText(first + '%')).toBeDefined();
  expect(within(root).getByText(second + '%')).toBeDefined();
});

it('restores the active tab and slider value in a new document', async () => {
  const { createSettings } = await import('@/features/chat/rendering/widgets/widgetComponents');
  const settings = createSettings([1, 7.5], () => {});
  root.innerHTML = '<div class="w-tabs"><section data-tab="First">One</section><section data-tab="Second">Two</section></div>';
  prepare(root, settings);
  root.append(createSlider({ label: 'Rate', value: 3, step: 0.5, unit: '%' }, n => ({ label: 'Total', value: n * 2 }), settings));
  const view = within(root);
  expect(view.getByRole('button', { name: 'Second', pressed: true })).toBeDefined();
  expect(view.getByText('Two').hidden).toBe(false);
  expect(view.getByText('One').hidden).toBe(true);
  expect(view.getByRole<HTMLInputElement>('slider', { name: 'Rate' }).value).toBe('7.5');
  expect(view.getByRole('status', { name: 'Total' }).textContent).toBe('15');
});

it('keeps the active preview panel as later rows arrive', () => {
  const preview = createPreview(root, html => { root.innerHTML = html; });
  const tabs = '<div class="w-tabs"><section data-tab="A">One</section><section data-tab="B">Two</section></div>';
  preview(tabs);
  const view = within(root);
  fireEvent.click(view.getByRole('button', { name: 'B' }));
  preview(tabs + '<div data-kpi="Total">20</div>');
  expect(view.getByText('Two').hidden).toBe(false);
  expect(view.getByText('20')).toBeDefined();
});

it.each(['1,200', '36h', '-4'])('preserves comparison values when a row cannot be ranked (%s)', bad => {
  root.innerHTML = '<div data-bars="rank"><div data-value="36">Editor</div><div data-value="' + bad + '">Docs</div></div>';
  prepare(root);
  const view = within(root);
  expect(view.getByText('Editor').textContent).toBe('Editor 36');
  expect(view.getByText('Docs').textContent).toBe('Docs ' + bad);
});

it('displays a labeled target next to the measured value', () => {
  root.innerHTML = '<div data-bars="rank" data-target-label="Budget"><div data-value="36" data-target="30">Test</div></div>';
  prepare(root);
  expect(within(root).getByText('36').textContent).toBe('36 Budget 30');
});
