// @test-ci {"inputs":["src/style/base/variables.css"]}
/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';

import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createObsidianPlugin, mountSettingTab } from '@test/helpers/ObsidianSettingsHost';
import { createObsidianWorkspace } from '@test/helpers/ObsidianWorkspace';
import { fireEvent, within } from '@testing-library/dom';
import type { Workspace } from 'obsidian';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { WindowAppearance } from '@/features/chat/view/WindowAppearance';
import { ChatViewPublisher } from '@/features/chat/workspace/ChatViewPublisher';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { t } from '@/i18n/i18n';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);
afterEach(() => {
  document.body.replaceChildren();
  document.body.removeAttribute('style');
});

const SCALE = '--claudian-font-scale';

it('applies saved appearance settings in every window and follows committed changes until unload', async () => {
  const style = document.createElement('style');
  style.textContent = readFileSync('src/style/base/variables.css', 'utf8');
  document.head.appendChild(style);
  onTestFinished(() => style.remove());
  const palette = (el: Element = document.body) => {
    const css = getComputedStyle(el);
    return ['--claudian-completed', '--claudian-success', '--claudian-warning', '--claudian-success-rgb', '--claudian-warning-rgb']
      .map(token => css.getPropertyValue(token).trim());
  };
  // A popout already open when the plugin loads, such as after a plugin update.
  const existingPopout = document.implementation.createHTMLDocument('existing popout');
  const leaves = [{ view: { containerEl: existingPopout.body.createDiv() } }];
  const workspace = Object.assign(createObsidianWorkspace(document.body.createDiv()), {
    iterateAllLeaves: (callback: (leaf: (typeof leaves)[number]) => void) => leaves.forEach(callback),
  });
  const publisher = new ChatViewPublisher({
    views: { getAllViews: () => [] },
    zenMode: { reconcile() {} },
    appearance: { reconcile: previous => appearance.reconcile(previous) },
    inactiveSessions: { request() {} },
    hasLoadedAllSessionMetadata: () => true,
  });
  const fixture = await createFeatureHostFixture({
    settings: {
      chatFontScale: 90, colorBlindFriendlyColors: true,
      providerConfigs: { claude: { ...claudeCatalogFixture(['sonnet']) } },
    },
    afterPublish: (settings, previous) => publisher.publishSettings(settings, previous),
  });
  onTestFinished(() => fixture.dispose());
  const appearance = new WindowAppearance({
    workspace: workspace as unknown as Workspace,
    getSettings: () => fixture.settings,
  });
  appearance.start();
  onTestFinished(() => appearance.dispose());
  // A saved palette applies on load, before any settings edit.
  expect(palette()).toEqual([
    'var(--color-cyan)', 'var(--color-blue)', 'var(--color-yellow)', 'var(--color-blue-rgb)', 'var(--color-yellow-rgb)',
  ]);
  expect(document.body.style.getPropertyValue(SCALE)).toBe('0.9');
  expect(existingPopout.body.style.getPropertyValue(SCALE)).toBe('0.9');

  const container = document.body.createEl('main');
  const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
  onTestFinished(mountSettingTab(tab, container));
  const slider = within(container).getByRole<HTMLInputElement>('slider', { name: t('settings.chatFontScale.name') });
  expect(slider).toMatchObject({ min: '80', max: '120', step: '5', value: '90' });

  fireEvent.change(slider, { target: { value: '110' } });
  await controlChangeSettled(slider);
  expect(fixture.settings.chatFontScale).toBe(110);
  expect(document.body.style.getPropertyValue(SCALE)).toBe('1.1');
  expect(existingPopout.body.style.getPropertyValue(SCALE)).toBe('1.1');

  // Popout windows have their own body, which body-mounted chat surfaces inherit from.
  const popout = document.implementation.createHTMLDocument('popout');
  workspace.trigger('window-open', {}, { document: popout });
  expect(popout.body.style.getPropertyValue(SCALE)).toBe('1.1');

  const windows = [document, existingPopout, popout];
  const enabled = () => windows.map(doc => doc.body.classList.contains('claudian-color-blind-friendly'));
  expect(enabled()).toEqual([true, true, true]);
  const colors = within(within(container).getByRole('group', { name: t('settings.colorBlindFriendlyColors.name') }));
  const off = colors.getByRole('button', { name: t('common.off') });
  const on = colors.getByRole('button', { name: t('common.on') });
  fireEvent.mouseEnter(off.closest('.setting-item')!);
  // Its comparison shows both palettes, whichever is in effect. jsdom inherits no tokens, so each side declares its own.
  const [offPicture, onPicture] = container.querySelectorAll('.claudian-display-picture-chat');
  expect(palette(offPicture)).toEqual(palette().map(() => 'initial'));
  expect(palette(onPicture)).toEqual(palette());
  fireEvent.click(off);
  await controlChangeSettled(off);
  expect(palette()).toEqual(['', '', '', '', '']);
  expect(popout.body.style.getPropertyValue(SCALE)).toBe('1.1');
  expect(enabled()).toEqual([false, false, false]);
  fireEvent.click(on);
  await controlChangeSettled(on);
  expect(enabled()).toEqual([true, true, true]);
  workspace.trigger('window-close', {}, { document: existingPopout });
  expect(enabled()).toEqual([true, false, true]);

  appearance.dispose();
  expect(enabled()).toEqual([false, false, false]);
  expect(document.body.style.getPropertyValue(SCALE)).toBe('');
  expect(popout.body.style.getPropertyValue(SCALE)).toBe('');
  expect(existingPopout.body.style.getPropertyValue(SCALE)).toBe('');
  expect(workspace.listenerCount()).toBe(0);
});
