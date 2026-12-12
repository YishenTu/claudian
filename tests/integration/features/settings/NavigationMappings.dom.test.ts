/** @vitest-environment jsdom */
import '@/providers';

import { deserialize, serialize } from 'node:v8';

import { axe } from '@test/helpers/accessibility';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { createObsidianPlugin } from '@test/helpers/ObsidianSettingsHost';
import { fireEvent, within } from '@testing-library/dom';

import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { buildNavMappingText } from '@/features/settings/keyboardNavigation';
import { t } from '@/i18n/i18n';

it('keeps and then persists the newer navigation draft when an older save completes', async () => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  vi.useFakeTimers();
  let usingFakeTimers = true;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const saved: string[] = [];
  const { settings, coordinator, host } = await createFeatureHostFixture({
    settings: { enableAutoTitleGeneration: false },
    beforePersist: async draft => {
      saved.push(buildNavMappingText(draft.keyboardNavigation));
      if (saved.length === 1) await gate;
    },
  });
  const tab = new ClaudianSettingTab(host.app, createObsidianPlugin(host.app), host);
  const container = document.body.createDiv();
  try {
    tab['renderGeneralTab'](container);
    const row = within(container).getByRole('textbox', { name: t('settings.navMappings.name') }).closest<HTMLElement>('.setting-item')!;
    const input = within(row).getByRole('textbox') as HTMLTextAreaElement;
    const first = 'map k scrollUp\nmap j scrollDown\nmap f focusInput';
    const latest = 'map u scrollUp\nmap d scrollDown\nmap e focusInput';
    fireEvent.input(input, { target: { value: first } });
    await vi.advanceTimersByTimeAsync(500);
    expect(saved).toEqual([first]);
    fireEvent.input(input, { target: { value: latest } });
    release();
    await coordinator.persistCurrent();
    expect(input.value).toBe(latest);
    await vi.advanceTimersByTimeAsync(500);
    await coordinator.persistCurrent();
    expect(buildNavMappingText(settings.keyboardNavigation)).toBe(latest);
    expect(saved).toContain(latest);
    const savedBeforeBlur = saved.length;
    fireEvent.blur(input);
    await coordinator.persistCurrent();
    expect(input.value).toBe(latest);
    // The explicit persistence barrier is the only new write.
    expect(saved).toHaveLength(savedBeforeBlur + 1);
    vi.useRealTimers();
    usingFakeTimers = false;
    expect((await axe(row, { runOnly: ['aria-valid-attr', 'aria-valid-attr-value'] })).violations).toEqual([]);
  } finally {
    release();
    if (usingFakeTimers) { vi.clearAllTimers(); vi.useRealTimers(); }
    container.remove();
  }
});

it('restores keyboard mappings when the panel reopens before the debounce expires', async () => {
  const fixture = await createFeatureHostFixture({ settings: { enableAutoTitleGeneration: false } });
  const { host, settings } = fixture;
  const tab = new ClaudianSettingTab(host.app, createObsidianPlugin(host.app), host);
  const container = document.body.createDiv();
  const input = () => within(container).getByRole<HTMLTextAreaElement>('textbox', { name: t('settings.navMappings.name') });
  let close = tab['renderSettings'](container);
  const latest = 'map u scrollUp\nmap d scrollDown\nmap e focusInput';
  try {
    fireEvent.input(input(), { target: { value: latest } });
    close();
    close = tab['renderSettings'](container);
    expect(input().value).toBe(latest);
    await tab['textEdits'].flush();
    expect(buildNavMappingText(settings.keyboardNavigation)).toBe(latest);
  } finally {
    close();
    container.remove();
    await fixture.dispose();
  }
});

it('drops superseded navigation keys without discarding a pending change to another field', async () => {
  const fixture = await createFeatureHostFixture({ settings: { enableAutoTitleGeneration: false } });
  const { host, settings } = fixture;
  const initial = buildNavMappingText(settings.keyboardNavigation);
  const tab = new ClaudianSettingTab(host.app, createObsidianPlugin(host.app), host);
  const container = document.body.createDiv();
  const close = tab['renderSettings'](container);
  try {
    const controls = within(container);
    const input = controls.getByRole<HTMLTextAreaElement>('textbox', { name: t('settings.navMappings.name') });
    const name = controls.getByRole('textbox', { name: t('settings.userName.name') });
    const valid = 'map u scrollUp\nmap d scrollDown\nmap e focusInput';
    expect(initial).not.toBe(valid);
    fireEvent.input(name, { target: { value: 'Ada' } });
    fireEvent.input(input, { target: { value: valid } });
    fireEvent.input(input, { target: { value: 'map u scrollUp' } });
    fireEvent.blur(input);

    expect(input.value).toBe(initial);
    await tab['textEdits'].flush();
    expect(settings.userName).toBe('Ada');
    expect(buildNavMappingText(settings.keyboardNavigation)).toBe(initial);
  } finally {
    close();
    container.remove();
    await fixture.dispose();
  }
});
