/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { fireEvent, within } from '@testing-library/dom';

import { WIDGET_GUIDE_FILES } from '@/core/prompt/widgetGuide';
import { createPreview, createSlider, format, prepare } from '@/features/chat/rendering/widgets/widgetComponents';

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
