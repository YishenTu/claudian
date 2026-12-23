/**
 * Widget theme tokens, resolved from Obsidian's theme to concrete values because the sandboxed frame
 * cannot see the host's CSS variables. Token names are the contract the widget guide documents.
 */
const COLOR_TOKENS: ReadonlyArray<readonly [token: string, color: (surface: string, dark: boolean) => string]> = [
  ['--text', () => 'var(--text-normal)'],
  // Mixed rather than taken from the theme, whose muted text can be too faint for captions and axis labels.
  ['--text-muted', surface => mix('--text-normal', 66, surface)],
  ['--text-faint', () => 'var(--text-faint)'],
  ['--border', surface => mix('--text-normal', 12, surface)],
  ['--accent', () => 'var(--interactive-accent)'],
  ['--text-on-accent', () => 'var(--text-on-accent)'],
  ['--surface-raised', () => 'var(--background-secondary)'],
  // Neighbors stay apart for color-blind readers: orange, green and red never touch.
  ['--palette-1', () => 'var(--color-blue)'],
  ['--palette-2', toned('--color-orange')],
  ['--palette-3', toned('--color-cyan')],
  ['--palette-4', () => 'var(--color-red)'],
  ['--palette-5', () => 'var(--color-purple)'],
  ['--palette-6', toned('--color-green')],
];

function mix(variable: string, percent: number, base: string): string {
  return `color-mix(in srgb, var(${variable}) ${percent}%, ${base})`;
}

/** Brings the brightest hues level with the others, so no series shouts or fades into the surface. */
function toned(variable: string): (surface: string, dark: boolean) => string {
  return (surface, dark) => (dark ? mix(variable, 82, surface) : mix(variable, 86, 'var(--text-normal)'));
}

const VALUE_TOKENS: ReadonlyArray<readonly [token: string, variable: string]> = [
  ['--radius', '--radius-m'],
  ['--font-mono', '--font-monospace'],
];

/** Every token a widget document's `:root` can declare; the widget guide documents these names. */
export const WIDGET_THEME_TOKENS: readonly string[] = [
  ...COLOR_TOKENS.map(([token]) => token),
  '--surface',
  '--font',
  '--font-size',
  ...VALUE_TOKENS.map(([token]) => token),
];

/** Keeps a theme value inside its declaration. */
function declarationValue(value: string): string {
  return value.replace(/[<>{};]/g, '').trim();
}

/** Alpha of a computed color: `rgba(r, g, b, a)` or a slash form such as `color(srgb r g b / a)`. */
function alphaOf(color: string): number {
  const slash = color.match(/\/\s*([\d.]+)(%?)\s*\)$/);
  const comma = color.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)$/);
  const alpha = slash ?? comma;
  if (!alpha) return color === 'transparent' ? 0 : 1;
  return slash?.[2] ? Number(alpha[1]) / 100 : Number(alpha[1]);
}

export interface WidgetTheme {
  /**
   * Must match on every frame boundary: Chromium paints an opaque backdrop behind a frame whose document
   * scheme differs from its iframe element's, and Obsidian gives iframe elements `normal`.
   */
  colorScheme: 'light' | 'dark';
  /** Declarations for the widget document's `:root`: an opaque surface, palette, and fonts. */
  css: string;
}

export function readWidgetTheme(source: HTMLElement): WidgetTheme {
  const doc = source.ownerDocument;
  const view = doc.defaultView;
  const colorScheme = doc.body.classList.contains('theme-dark') ? 'dark' : 'light';
  if (!view) return { colorScheme, css: '' };
  const probe = source.createSpan({ attr: { 'aria-hidden': 'true' } });
  const resolveColor = (color: string) => {
    probe.style.color = color;
    return view.getComputedStyle(probe).color;
  };
  try {
    const dark = colorScheme === 'dark';
    const declarations: string[] = [];
    // Widgets paint cards and tooltips with this, so it must cover what lies beneath even under a translucent
    // theme, where the primary background can be transparent.
    const surface = [resolveColor('var(--background-primary)'), resolveColor('var(--background-secondary)')]
      .find(color => color !== '' && alphaOf(color) >= 1) ?? (dark ? '#1e1e1e' : '#ffffff');
    for (const [token, color] of COLOR_TOKENS) {
      const value = declarationValue(resolveColor(color(surface, dark)));
      if (value) declarations.push(`${token}: ${value};`);
    }
    declarations.push(`--surface: ${declarationValue(surface)};`);
    const computed = view.getComputedStyle(source);
    // The chat's own type, so a widget follows the user's chat font scale.
    for (const [token, value] of [['--font', computed.fontFamily], ['--font-size', computed.fontSize]]) {
      if (declarationValue(value)) declarations.push(`${token}: ${declarationValue(value)};`);
    }
    for (const [token, variable] of VALUE_TOKENS) {
      const value = declarationValue(computed.getPropertyValue(variable));
      if (value) declarations.push(`${token}: ${value};`);
    }
    return { colorScheme, css: `:root { ${declarations.join(' ')} }` };
  } finally {
    probe.remove();
  }
}
