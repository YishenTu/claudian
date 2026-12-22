// Compiled for the sandbox only. Its document has native DOM APIs, no Obsidian extensions.
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const doc = window.document;
  const node = doc.createElementNS('http://www.w3.org/1999/xhtml', tag) as HTMLElementTagNameMap[K];
  node.className = className;
  node.textContent = text;
  return node;
}

const formats = new Map<string, Intl.NumberFormat>();
export function format(value: number, currency?: string, compact = false): string {
  const key = (currency ?? '') + (compact ? ':compact' : '');
  let formatter = formats.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(undefined, {
      ...(currency ? { style: 'currency', currency, minimumFractionDigits: 0 } : {}),
      // Full values also serve tooltips, accessible descriptions and colliding compact ticks.
      ...(compact ? { notation: 'compact', maximumFractionDigits: 1 } : { maximumSignificantDigits: 17 }),
    });
    formats.set(key, formatter);
  }
  return formatter.format(value);
}

export function wrapPlot(canvas: HTMLCanvasElement): void {
  if (canvas.parentElement?.classList.contains('w-plot')) return;
  const plot = element('div', 'w-plot');
  canvas.replaceWith(plot);
  plot.append(canvas);
}

interface Comparison {
  share?: number;
  left?: string;
  right?: string;
}

interface Result extends Comparison {
  label: string;
  value: string | number;
  note?: string;
}

function createComparison(parent: HTMLElement) {
  const track = element('div', 'w-bar');
  track.setAttribute('aria-hidden', 'true');
  const fill = element('div');
  track.append(fill);
  const legend = element('div', 'w-row w-caption');
  const left = element('span');
  const right = element('span');
  legend.append(left, right);
  parent.append(track, legend);
  return { fill, left, right };
}

function comparison(parent: HTMLElement, { share, left, right }: Comparison, bar?: ReturnType<typeof createComparison>) {
  if (share === undefined || !Number.isFinite(share) || share < 0 || share > 100 || !left || !right) {
    if (bar) parent.replaceChildren();
    return;
  }
  bar ??= createComparison(parent);
  bar.fill.style.width = share + '%';
  bar.left.textContent = left;
  bar.right.textContent = right;
  return bar;
}

function metric(parent: HTMLElement, value: HTMLElement) {
  const caption = element('div', 'w-caption');
  const note = element('div', 'w-caption');
  const details = element('div');
  let bar: ReturnType<typeof createComparison> | undefined;
  value.className = 'w-hero';
  parent.replaceChildren(caption, value, note, details);
  // Keep the live output mounted as its text changes.
  return (result: Result) => {
    caption.textContent = result.label;
    value.textContent = String(result.value);
    note.hidden = !result.note;
    note.textContent = result.note ?? '';
    bar = comparison(details, result, bar);
  };
}

interface SliderOptions {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}

type Choice = string | number;
interface ChoiceOptions {
  label: string;
  value: Choice;
  choices: Choice[];
  unit?: string;
}

type Inputs = Record<string, SliderOptions | ChoiceOptions>;
type Values = Record<string, Choice>;

/** Stable creation order within one closed fence. Only numbers and option indices leave the frame. */
export function createSettings(saved: number[], publish: (values: number[]) => void) {
  const values: number[] = [];
  return (initial: number) => {
    const index = values.length;
    values.push(saved[index] ?? initial);
    return {
      get value() { return values[index]; },
      set(value: number) {
        if (values[index] === value) return;
        values[index] = value;
        publish(values);
      },
    };
  };
}
type Settings = ReturnType<typeof createSettings>;

function segments(labels: string[], setting: ReturnType<Settings>, change: () => void) {
  const row = element('div', 'w-segments');
  row.setAttribute('role', 'group');
  const buttons = labels.map((label, index) => {
    const button = element('button', '', label);
    button.type = 'button';
    button.addEventListener('click', () => {
      setting.set(index);
      sync();
      change();
    });
    button.addEventListener('keydown', event => {
      const last = labels.length - 1;
      const to = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: last }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      const next = buttons[Math.min(last, Math.max(to, 0))];
      next.focus();
      next.click();
    });
    row.append(button);
    return button;
  });
  function sync() {
    buttons.forEach((button, i) => {
      button.setAttribute('aria-pressed', String(i === setting.value));
      button.tabIndex = i === setting.value ? 0 : -1;
    });
  }
  sync();
  return row;
}

function range(parent: HTMLElement, options: SliderOptions, settings: Settings, change: () => void) {
  const { label, value, min = 0, max = 100, step = 1, unit = '' } = options;
  const setting = settings(value);
  const row = element('div', 'w-row');
  const editor = element('span', 'w-number');
  const input = element('input', 'w-control');
  const field = element('input');
  input.type = 'range';
  field.type = 'number';
  for (const control of [input, field]) {
    control.min = String(min);
    control.max = String(max);
    control.step = String(step);
    control.setAttribute('aria-label', label);
  }
  editor.append(field, element('span', 'w-caption', unit));
  row.append(element('span', '', label), editor);
  parent.append(row, input);
  function sync() {
    const n = input.valueAsNumber;
    if (field.valueAsNumber !== n) field.value = input.value;
    input.setAttribute('aria-valuetext', n + unit);
    input.style.setProperty('--fill', (max > min ? 100 * (n - min) / (max - min) : 0) + '%');
    setting.set(n);
  }
  input.value = String(setting.value);
  sync();
  input.addEventListener('input', () => { sync(); change(); });
  field.addEventListener('input', () => {
    if (!field.validity.valid || !Number.isFinite(field.valueAsNumber)) return;
    input.value = field.value;
    sync();
    change();
  });
  field.addEventListener('blur', () => {
    // Committing a finite edit uses the range's native clamping and step rounding.
    const previous = input.value;
    if (Number.isFinite(field.valueAsNumber)) input.value = field.value;
    sync();
    if (input.value !== previous) change();
  });
  field.addEventListener('keydown', event => {
    if (event.key === 'Enter') field.blur();
  });
  return () => input.valueAsNumber;
}

export function createCalculator(inputs: Inputs, calculate: (values: Values) => Result, settings = createSettings([], () => {})): HTMLElement {
  const card = element('div', 'w-card');
  const result = element('div');
  const output = element('output');
  const render = metric(result, output);
  const fields = Object.entries(inputs).map(([key, options]) => {
    if (!('choices' in options)) return { key, read: range(card, options, settings, update) };
    const { choices, value, label, unit = '' } = options;
    const setting = settings(Math.max(0, choices.indexOf(value)));
    if (choices[setting.value] === undefined) setting.set(0);
    const row = segments(choices.map(n => n + unit), setting, update);
    row.setAttribute('aria-label', label);
    card.append(element('div', 'w-caption', label), row);
    return { key, read: () => choices[setting.value] };
  });
  function update() {
    const next = calculate(Object.fromEntries(fields.map(({ key, read }) => [key, read()])));
    output.setAttribute('aria-label', next.label);
    render(next);
  }
  card.append(element('hr'), result);
  update();
  return card;
}

export function createSlider(options: SliderOptions, calculate: (value: number) => Result, settings?: Settings): HTMLElement {
  return createCalculator({ input: options }, values => calculate(Number(values.input)), settings);
}

function switcher(group: HTMLElement, settings: Settings): void {
  const panels = Array.from(group.querySelectorAll<HTMLElement>(':scope > section[data-tab]'));
  if (panels.length === 0) return;
  const setting = settings(0);
  if (!panels[setting.value]) setting.set(0);
  const show = () => panels.forEach((panel, i) => { panel.hidden = i !== setting.value; });
  const row = segments(panels.map(panel => panel.dataset.tab!), setting, show);
  const label = group.getAttribute('aria-label');
  if (label) row.setAttribute('aria-label', label);
  group.prepend(row);
  show();
}

/** Leave unfinished or invalid rows as text while a fence streams. */
function bars(group: HTMLElement) {
  const { bars: mode, unit = '', targetLabel } = group.dataset;
  const rows = Array.from(group.querySelectorAll<HTMLElement>(':scope > [data-value]')).map(node => ({
    node, value: Number(node.dataset.value), target: Number(node.dataset.target),
  }));
  if (!rows.length) return;
  const signed = mode === 'change';
  const share = mode === 'share';
  // Incomplete data makes the scale or total unreliable. Keep every original amount readable.
  if (rows.some(({ node, value }) => !node.dataset.value?.trim() || !Number.isFinite(value) || (!signed && value < 0))) {
    for (const { node, value } of rows) {
      const raw = node.dataset.value?.trim();
      if (raw) node.append(' ', element('span', 'w-metric', raw + (Number.isFinite(value) ? unit : '')));
    }
    return;
  }
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  const max = rows.reduce((n, row) => Math.max(n, Math.abs(row.value), targetLabel && Number.isFinite(row.target) ? row.target : 0), 0) || 1;
  const stack = element('div', 'w-stack');
  stack.setAttribute('aria-hidden', 'true');
  if (share && total) group.prepend(stack);
  rows.forEach(({ node, value, target }, i) => {
    const label = element('span', '', node.textContent ?? '');
    const amount = element('span', 'w-metric', (signed && value > 0 ? '+' : '') + format(value) + unit);
    const header = element('div', 'w-row');
    node.replaceChildren(header);
    node.classList.add('w-item');
    header.append(label, amount);
    const mark = element('div');
    if (share) {
      const color = 'var(--palette-' + (i % 6 + 1) + ')';
      const dot = element('span');
      dot.style.background = mark.style.background = color;
      label.prepend(dot);
      if (total) {
        const percent = 100 * value / total;
        mark.style.width = percent + '%';
        stack.append(mark);
        amount.append(' ', element('span', 'w-caption', format(Math.round(percent * 10) / 10) + '%'));
      }
      return;
    }
    const track = element('div', 'w-track');
    track.setAttribute('aria-hidden', 'true');
    track.append(mark);
    node.append(track);
    mark.style.width = (signed ? 50 : 100) * Math.abs(value) / max + '%';
    if (signed) {
      mark.style.marginLeft = 50 + Math.min(0, value) / max * 50 + '%';
      if (value < 0) mark.dataset.negative = '';
    } else if (targetLabel && Number.isFinite(target) && target >= 0) {
      const line = element('span');
      line.style.left = 'clamp(1px, ' + 100 * target / max + '%, 100% - 1px)';
      track.append(line);
      amount.append(' ', element('span', 'w-caption', targetLabel + ' ' + format(target) + unit));
    }
  });
}

function sparkline(node: HTMLElement, raw: string) {
  const points = raw.split(',').map(n => n.trim() ? Number(n) : NaN);
  if (points.length < 2 || !points.every(Number.isFinite)) return;
  const min = Math.min(...points);
  const span = Math.max(...points) - min;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = window.document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 96 24');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', points.join(', '));
  const line = window.document.createElementNS(ns, 'polyline');
  line.setAttribute('points', points.map((n, i) => (2 + 92 * i / (points.length - 1)) + ',' + (span ? 22 - 20 * (n - min) / span : 12)).join(' '));
  svg.append(line);
  node.append(svg);
}

/** Keep interactive preview state while a trailing inline script grows without changing visible markup. */
export function createPreview(root: HTMLElement, parse: (markup: string) => void, publish?: (values: number[]) => void) {
  let scriptPrefix: string | undefined;
  let selected: number[] | undefined;
  return (html: string, initial: number[] = []) => {
    if (scriptPrefix && html.startsWith(scriptPrefix) && !/<\/script/i.test(html.slice(scriptPrefix.length))) return;
    // Hide a tag still being written, but keep text such as "a < b".
    const partial = /<(?:[A-Za-z!/?][^<>]*)?$/.exec(html);
    const markup = partial ? html.slice(0, partial.index) : html;
    parse(markup);
    // Only skip updates for a plain, unclosed script confirmed by the HTML parser.
    const last = root.lastChild;
    scriptPrefix = last instanceof HTMLScriptElement && markup.endsWith('<script>' + last.text)
      ? markup.slice(0, markup.length - last.text.length)
      : undefined;
    prepare(root, createSettings(selected ?? initial, values => {
      selected = values;
      publish?.(values);
    }));
  };
}

/** Expand only the opt-in markup. Previews never parse chart data or run a formula. */
export function prepare(root: HTMLElement, settings = createSettings([], () => {})): void {
  root.querySelectorAll<HTMLElement>('div[data-kpi]').forEach(node => {
    const value = node.textContent;
    const render = metric(node, element('div'));
    render({ label: node.dataset.kpi!, value, note: node.dataset.note });
    if (node.dataset.delta) node.querySelector('.w-hero')!.append(' ', element('span', 'w-badge', node.dataset.delta));
    if (node.dataset.sparkline) sparkline(node, node.dataset.sparkline);
  });
  root.querySelectorAll<HTMLElement>('div[data-share]').forEach(node => {
    const { share, left, right } = node.dataset;
    if (share?.trim()) comparison(node, { share: Number(share), left, right });
  });
  root.querySelectorAll<HTMLElement>('.w-tabs').forEach(group => switcher(group, settings));
  root.querySelectorAll<HTMLElement>('div[data-bars]').forEach(bars);
  root.querySelectorAll<HTMLCanvasElement>('canvas[data-chart]').forEach(wrapPlot);
}

/** Materialize a plain-text snapshot only when the host asks. Omit inactive choices and executable markup. */
export function readResult(root: HTMLElement): string {
  function read(child: Node): string {
    if (child.nodeType === Node.TEXT_NODE) return child.textContent ?? '';
    if (child.nodeType !== Node.ELEMENT_NODE) return '';
    const node = child as Element;
    if (node.matches('script, style, template, [hidden], [aria-hidden=true], button:not([aria-pressed=true])')) return '';
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return '';
    if (node.localName === 'input') {
      const input = node as HTMLInputElement;
      if (input.type === 'range') return input.previousElementSibling?.querySelector('.w-number') ? '' : input.value;
      if (input.type === 'checkbox' || input.type === 'radio') return input.checked ? '[x]' : '[ ]';
      if (input.type === 'number') return input.value;
      return input.type === 'text' || input.type === 'search' ? input.value + ' ' : '';
    }
    if (node.localName === 'textarea') return (node as HTMLTextAreaElement).value + '\n';
    if (node.matches('details:not([open])')) {
      const summary = node.querySelector(':scope > summary');
      return summary ? read(summary) + '\n' : '';
    }
    if (node.localName === 'select') return Array.from((node as HTMLSelectElement).selectedOptions, option => option.text).join(', ');
    if (node.matches('svg, canvas, img')) {
      return [node.getAttribute('aria-label') ?? node.getAttribute('alt'), node.getAttribute('aria-description')].filter(Boolean).join(' ') + '\n';
    }
    const text = Array.from(node.childNodes, read).join('');
    if (node.matches('div, p, tr, li, section, h1, h2, h3, br, output')) return text.trim() + '\n';
    return text + ' ';
  }
  return read(root).split('\n').map(line => line.trim()).filter(Boolean).join('\n');
}
