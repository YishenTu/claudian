/** @vitest-environment jsdom */
import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { createObsidianPlugin, mountSettingTab } from '@test/helpers/ObsidianSettingsHost';
import { settingChoice } from '@test/helpers/settingChoices';
import { fireEvent, within } from '@testing-library/dom';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { getCodexProviderSettings } from '@/providers/codex/settings';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration]);

afterEach(async () => {
  await ProviderWorkspaceRegistry.disposeInitialized();
  document.body.replaceChildren();
});

/** Opens the Providers tab on Codex, with its real panel over the real settings owner. */
async function openCodex(
  hooks: Pick<NonNullable<Parameters<typeof createFeatureHostFixture>[0]>, 'beforePersist' | 'afterPublish'> = {},
  codex: Record<string, unknown> = {},
) {
  const fixture = await createFeatureHostFixture({
    settings: {
      settingsProvider: 'codex', model: TEST_CODEX_MODEL,
      providerConfigs: {
        codex: { enabled: true, discoveredModels: structuredClone(TEST_CODEX_CATALOG), ...codex },
        claude: { enabled: true, ...claudeCatalogFixture(['sonnet']) },
      },
    },
    ...hooks,
  });
  const container = document.body.createEl('main');
  const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
  const dispose = mountSettingTab(tab, container);
  onTestFinished(async () => { dispose(); await fixture.dispose(); });
  const ui = within(container);
  fireEvent.click(ui.getByRole('button', { name: 'Providers' }));
  await ui.findByRole('group', { name: 'Enable Codex' });
  return {
    ...fixture,
    ui,
    enable: () => settingChoice(ui, 'Enable Codex'),
    method: () => settingChoice(ui, 'Installation method'),
    stored: async () => getCodexProviderSettings(await fixture.settingsStorage.load()),
    /** What the panel says about Codex: its choice, its socket, and whether its sections are folded away. */
    shown: () => ({
      choice: settingChoice(ui, 'Enable Codex').value,
      socket: ui.getByRole('button', { name: 'Codex' }).getAttribute('aria-description'),
      folded: ui.getByRole('group', { name: 'Enable Codex' })
        .closest('.claudian-settings-provider-content')!.classList.contains('claudian-settings-provider-content--disabled'),
    }),
    async reopen() {
      tab.hide();
      tab.update();
      await ui.findByRole('group', { name: 'Enable Codex' });
    },
  };
}

const ON = { choice: 'On', socket: 'On', folded: false };
const OFF = { choice: 'Off', socket: 'Off', folded: true };

it('plugs a provider in and out with its enablement', async () => {
  const h = await openCodex();
  expect(h.shown()).toEqual(ON);
  await h.enable().choose('Off');
  expect(h.shown()).toEqual(OFF);
  await h.enable().choose('On');
  expect(h.shown()).toEqual(ON);
});

it.each(['persist', 'publish'] as const)('shows the committed enablement everywhere when the %s step fails', async step => {
  let armed = false;
  const fail = () => { if (armed) throw new Error('Unavailable'); };
  const h = await openCodex(step === 'persist' ? { beforePersist: fail } : { afterPublish: fail });
  armed = true;
  await expect(h.enable().choose('Off')).rejects.toThrow();
  armed = false;
  expect(h.shown()).toEqual(step === 'persist' ? ON : OFF);
});

it('shows an enablement change that settles after settings reopened, and accepts the next one', async () => {
  const h = await openCodex();
  const entered = deferred();
  const gate = deferred();
  const unhook = h.lifecycle.registerTransitionHook('codex', {
    beforeTransition: () => { entered.resolve(); return gate.promise; },
  });
  const change = h.enable().choose('Off');
  await entered.promise;
  try {
    await h.reopen();
    expect(h.shown()).toEqual(ON);
  } finally {
    gate.resolve();
  }
  await change;
  unhook();
  expect(h.shown()).toEqual(OFF);
  await h.enable().choose('On');
  expect((await h.stored()).enabled).toBe(true);
});

it('shows an installation method that settles after settings reopened', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  onTestFinished(() => { Object.defineProperty(process, 'platform', platform); });
  const entered = deferred();
  const gate = deferred();
  let armed = false;
  const h = await openCodex({
    beforePersist: async () => { if (armed) { entered.resolve(); await gate.promise; } },
  }, { installationMethodsByHost: { [getInstallationKey()]: 'native-windows' } });
  armed = true;
  const change = h.method().choose('WSL');
  await entered.promise;
  try {
    await h.reopen();
    expect(h.method().value).toBe('Native Windows');
  } finally {
    gate.resolve();
  }
  await change;
  expect((await h.stored()).installationMethod).toBe('wsl');
  expect(h.method().value).toBe('WSL');
});
