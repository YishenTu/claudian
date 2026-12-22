import { WIDGET_GUIDE_FILES } from '@/core/prompt/widgetGuide';
import { buildWidgetShell } from '@/features/chat/rendering/widgets/widgetDocument';
import { WIDGET_LIBRARIES } from '@/features/chat/rendering/widgets/WidgetRenderer';
import { WIDGET_THEME_TOKENS } from '@/features/chat/rendering/widgets/WidgetTheme';

const readme = WIDGET_GUIDE_FILES['README.md'];
const html = WIDGET_GUIDE_FILES['html.md'];

it('names every guide module from the README, and only modules that ship', () => {
  const named = [...readme.matchAll(/`([a-z-]+\.md)`/g)].map(match => match[1]);
  expect(new Set(named)).toEqual(new Set(Object.keys(WIDGET_GUIDE_FILES).filter(name => name !== 'README.md')));
});

it('documents exactly the theme tokens a widget document declares', () => {
  const table = html.slice(html.indexOf('| Variable |'), html.indexOf('In scripts, read them'));
  const documented = new Set([...table.matchAll(/`(--[a-z0-9-]+)`/g)].map(match => match[1]));
  // The table writes the palette as the range `--palette-1` … `--palette-6`.
  for (let index = 2; index < 6; index += 1) documented.add(`--palette-${index}`);
  expect([...documented].sort()).toEqual([...WIDGET_THEME_TOKENS].sort());
});

it('documents exactly the libraries a widget can declare', () => {
  const declared = readme.match(/`libs="([a-z]+)"`/)?.[1];
  expect([declared]).toEqual([...WIDGET_LIBRARIES]);
});

it('keeps the built-in class reference and examples in sync with the sandbox', () => {
  const shell = buildWidgetShell({ title: 'Example', noVisibleData: 'No chart data visible', theme: { colorScheme: 'light', css: '' } });
  const available = new Set([...shell.matchAll(/\.(w-[a-z-]+)/g)].map(match => match[1]));
  const documented = new Set(html.match(/\bw-[a-z-]+/g));
  expect(available.size).toBeGreaterThan(0);
  expect(documented).toEqual(available);
  for (const guide of Object.values(WIDGET_GUIDE_FILES)) {
    for (const name of guide.match(/\bw-[a-z-]+/g) ?? []) expect(available).toContain(name);
  }
});
