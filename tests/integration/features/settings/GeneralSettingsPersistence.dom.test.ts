/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createObsidianPlugin, mountSettingTab } from '@test/helpers/ObsidianSettingsHost';
import { fireEvent, within } from '@testing-library/dom';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { t } from '@/i18n/i18n';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);
afterEach(() => document.body.replaceChildren());

const cases = [
  ['chatViewPlacement', 'settings.chatViewPlacement.name', 'right-sidebar', 'main-tab'],
  ['chatFontScale', 'settings.chatFontScale.name', 100, 90],
  ['colorBlindFriendlyColors', 'settings.colorBlindFriendlyColors.name', false, true],
  ['enableZenMode', 'settings.enableZenMode.name', true, false],
  ['enableDualPane', 'settings.enableDualPane.name', true, false],
  ['dualPaneSide', 'settings.dualPaneSide.name', 'right', 'left'],
  ['restoreTabsOnStartup', 'settings.restoreTabsOnStartup.name', true, false],
  ['autoScrollMode', 'settings.autoScrollMode.name', 'prompt', 'always'],
  ['autoScrollMode', 'settings.autoScrollMode.name', 'always', 'off'],
  ['deferMathRenderingDuringStreaming', 'settings.deferMathRenderingDuringStreaming.name', true, false],
  ['enableWidgets', 'settings.enableWidgets.name', true, false],
  ['expandFileEditsByDefault', 'settings.expandFileEditsByDefault.name', false, true],
  ['showTabTitlesByDefault', 'settings.showTabTitlesByDefault.name', true, false],
  ['enableAutoTitleGeneration', 'settings.autoTitle.name', true, false],
  ['titleGenerationModel', 'settings.titleModel.name', '', 'sonnet'],
  ['titleGenerationLocale', 'settings.titleLanguage.name', '', 'zh-CN'],
  ['sessionAutoArchiveAfter', 'settings.sessionAutoArchiveAfter.name', 'off', '7d'],
  ['sessionAutoArchiveProjectSessions', 'settings.sessionAutoArchiveProjectSessions.name', false, true],
  ['requireCommandOrControlEnterToSend', 'settings.requireCommandOrControlEnterToSend.name', false, true],
  ['allowPluginAPIActions', 'settings.allowPluginAPIActions.name', false, true],
] as const;

describe.each(['persist-failure', 'publish-failure', 'success'] as const)('%s', phase => {
  it.each(cases)('keeps the %s control aligned with committed settings', async (key, label, initial, next) => {
    const persist = vi.fn(async () => { if (phase === 'persist-failure') throw new Error('Storage unavailable'); });
    const fixture = await createFeatureHostFixture({
      settings: { [key]: initial, providerConfigs: { claude: { ...claudeCatalogFixture(['sonnet']) } } },
      beforePersist: persist,
      afterPublish: () => { if (phase === 'publish-failure') throw new Error('Publication unavailable'); },
    });
    await fixture.settingsStorage.save(fixture.settings);
    const container = document.body.createEl('main');
    const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
    const dispose = mountSettingTab(tab, container);
    onTestFinished(dispose);
    const role = typeof initial === 'boolean' ? 'switch' : typeof initial === 'number' ? 'slider' : 'combobox';
    const input = within(container).getByRole<HTMLInputElement | HTMLSelectElement>(role, { name: t(label) });
    if (typeof next === 'boolean') fireEvent.click(input);
    else fireEvent.change(input, { target: { value: String(next) } });
    const error = await controlChangeSettled(input).then(() => '', (failure: Error) => failure.message);
    expect(error).toBe(phase === 'persist-failure' ? 'Storage unavailable'
      : phase === 'publish-failure' ? 'Settings were persisted, but post-commit publication failed.' : '');
    const committed = phase === 'persist-failure' ? initial : next;
    expect(fixture.settings[key]).toBe(committed);
    expect(persist).toHaveBeenCalledTimes(1);
    expect((await fixture.settingsStorage.load())[key]).toBe(committed);
    const current = within(container).getByRole<HTMLInputElement | HTMLSelectElement>(role, { name: t(label) });
    expect(typeof initial === 'boolean' ? (current as HTMLInputElement).checked : current.value).toBe(
      typeof committed === 'number' ? String(committed) : committed,
    );
    expect(await axe(current.closest<HTMLElement>('.setting-item')!)).toHaveNoViolations();
  });
});

describe('send-key description', () => {
  it.each(['persist-failure', 'success'] as const)('describes the committed send-key mode after a %s toggle', async phase => {
    const fixture = await createFeatureHostFixture({
      settings: { requireCommandOrControlEnterToSend: false, providerConfigs: { claude: { ...claudeCatalogFixture(['sonnet']) } } },
      beforePersist: async () => { if (phase === 'persist-failure') throw new Error('Storage unavailable'); },
    });
    await fixture.settingsStorage.save(fixture.settings);
    const container = document.body.createEl('main');
    const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
    onTestFinished(mountSettingTab(tab, container));
    const toggle = within(container).getByRole<HTMLInputElement>('switch', { name: t('settings.requireCommandOrControlEnterToSend.name') });
    const description = () => toggle.closest<HTMLElement>('.setting-item')!.querySelector('.setting-item-description')!.textContent;
    const byDefault = t('settings.requireCommandOrControlEnterToSend.descByDefault');
    const whenRequired = t('settings.requireCommandOrControlEnterToSend.descWhenRequired');
    expect(byDefault).not.toBe(whenRequired);
    expect(description()).toBe(byDefault);

    fireEvent.click(toggle);
    await controlChangeSettled(toggle).catch(() => undefined);

    const current = within(container).getByRole<HTMLInputElement>('switch', { name: t('settings.requireCommandOrControlEnterToSend.name') });
    expect(current.checked).toBe(phase === 'success');
    expect(description()).toBe(phase === 'success' ? whenRequired : byDefault);
  });
});
