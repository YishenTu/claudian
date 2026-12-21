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

export function createSlider(options: SliderOptions, calculate: (value: number) => Result): HTMLElement {
  const { label, value, min = 0, max = 100, step = 1, unit = '' } = options;
  const card = element('div', 'w-card');
  const row = element('div', 'w-row');
  const current = element('span', 'w-metric');
  row.append(element('span', '', label), current);
  const input = element('input', 'w-control');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.setAttribute('aria-label', label);
  const result = element('div');
  const output = element('output');
  const render = metric(result, output);
  card.append(row, input, element('hr'), result);
  const update = () => {
    const number = input.valueAsNumber;
    current.textContent = number + unit;
    input.setAttribute('aria-valuetext', current.textContent);
    const next = calculate(number);
    output.setAttribute('aria-label', next.label);
    render(next);
  };
  input.addEventListener('input', update);
  update();
  return card;
}

function switcher(group: HTMLElement): void {
  const panels = Array.from(group.querySelectorAll<HTMLElement>(':scope > section[data-tab]'));
  if (panels.length === 0) return;
  const row = element('div');
  const buttons = panels.map((panel, index) => {
    const button = element('button', '', panel.dataset.tab);
    button.type = 'button';
    button.addEventListener('click', () => select(index));
    row.append(button);
    return button;
  });
  function select(index: number) {
    panels.forEach((panel, i) => {
      panel.hidden = i !== index;
      buttons[i].setAttribute('aria-pressed', String(i === index));
      buttons[i].classList.toggle('w-button', i === index);
    });
  }
  group.prepend(row);
  select(0);
}

/** Keep interactive preview state while a trailing inline script grows without changing visible markup. */
export function createPreview(root: HTMLElement, parse: (markup: string) => void) {
  let scriptPrefix: string | undefined;
  return (html: string) => {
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
    prepare(root);
  };
}

/** Expand only the opt-in markup. Previews never parse chart data or run a formula. */
export function prepare(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('div[data-kpi]').forEach(node => {
    const value = node.textContent;
    const render = metric(node, element('div'));
    render({ label: node.dataset.kpi!, value, note: node.dataset.note });
  });
  root.querySelectorAll<HTMLElement>('div[data-share]').forEach(node => {
    const { share, left, right } = node.dataset;
    if (share?.trim()) comparison(node, { share: Number(share), left, right });
  });
  root.querySelectorAll<HTMLElement>('.w-tabs').forEach(switcher);
  root.querySelectorAll<HTMLCanvasElement>('canvas[data-chart]').forEach(wrapPlot);
}
