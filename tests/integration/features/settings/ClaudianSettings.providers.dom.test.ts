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
      settingsProvider: 'codex', model: TEST_CODEX_MODEL, enableAutoTitleGeneration: true,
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
    /** What the panel says about Codex: its choice, its socket and cord, and whether its sections are folded away. */
    shown: () => ({
      choice: settingChoice(ui, 'Enable Codex').value,
      socket: ui.getByRole('button', { name: 'Codex' }).getAttribute('aria-description'),
      plugged: ui.getByRole('button', { name: 'Codex' }).classList.contains('claudian-switchboard-port--enabled'),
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

const ON = { choice: 'On', socket: 'On', plugged: true, folded: false };
const OFF = { choice: 'Off', socket: 'Off', plugged: false, folded: true };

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

describe('a change that settles after settings reopened', () => {
  /** Holds the save of one change across a reopened panel. */
  async function reopenDuringSave() {
    const entered = deferred();
    const gate = deferred();
    let held = false;
    const h = await openCodex({
      beforePersist: async () => { if (held) { held = false; entered.resolve(); await gate.promise; } },
    });
    return {
      ...h,
      choice: (name: string) => settingChoice(h.ui, name),
      async change(name: string, label: string) {
        held = true;
        const change = settingChoice(h.ui, name).choose(label);
        await entered.promise;
        await h.reopen();
        return async () => { gate.resolve(); await change; };
      },
    };
  }

  it.each([
    ['Allow other plugins to use the plugin API', 'On', 'Off'],
    ['Require Command/Ctrl+Enter to send', 'On', 'Off'],
    ['Auto-archive inactive sessions', 'After 30 days', 'Off'],
    ['Enable zen mode', 'Off', 'On'],
    ['Sandbox', 'Read only', 'Workspace write'],
  ])('shows the committed %s and accepts the next choice', async (name, chosen, before) => {
    const h = await reopenDuringSave();
    const settle = await h.change(name, chosen);
    expect(h.choice(name).value).toBe(before);
    await settle();
    expect(h.choice(name).value).toBe(chosen);
    await h.choice(name).choose(before);
    expect(h.choice(name).value).toBe(before);
  });

  it('leaves a newer choice alone while that one is still saving', async () => {
    const name = 'Auto-archive inactive sessions';
    const gates = [deferred(), deferred()];
    const entered = deferred();
    let armed = false;
    let saves = 0;
    const h = await openCodex({
      beforePersist: async () => {
        if (!armed) return;
        const gate = gates[saves++];
        entered.resolve();
        await gate.promise;
      },
    });
    onTestFinished(() => gates.forEach(gate => gate.resolve()));
    const archive = () => settingChoice(h.ui, name);
    armed = true;
    const first = archive().choose('After 30 days');
    await entered.promise;
    await h.reopen();
    const second = archive().choose('After 7 days');
    gates[0].resolve();
    await first;
    expect(archive().value).toBe('After 7 days');
    gates[1].resolve();
    await second;
    expect(archive().value).toBe('After 7 days');
    expect((await h.settingsStorage.load()).sessionAutoArchiveAfter).toBe('7d');
  });

  it('lets go of the controls of a closed panel', async () => {
    const h = await openCodex();
    const closed = settingChoice(h.ui, 'Enable zen mode');
    await h.reopen();
    await settingChoice(h.ui, 'Enable zen mode').choose('Off');
    expect(settingChoice(h.ui, 'Enable zen mode').value).toBe('Off');
    expect(closed.value).toBe('On');
  });

  it('keeps an unrelated edit in the reopened panel', async () => {
    const h = await reopenDuringSave();
    const settle = await h.change('Enable zen mode', 'Off');
    fireEvent.click(h.ui.getByRole('button', { name: 'Codex CLI installation' }));
    const path = h.ui.getByRole<HTMLInputElement>('textbox', { name: 'Codex CLI path' });
    path.focus();
    fireEvent.input(path, { target: { value: '/Users/me/custom' } });
    await settle();
    expect(h.choice('Enable zen mode').value).toBe('Off');
    expect(path.isConnected).toBe(true);
    expect(path.value).toBe('/Users/me/custom');
    expect(document.activeElement).toBe(path);
  });

  it('shows what depends on the change as well', async () => {
    const h = await reopenDuringSave();
    const settle = await h.change('Auto-generate conversation titles', 'Off');
    expect(h.ui.queryByRole('combobox', { name: 'Title generation model' })).not.toBeNull();
    await settle();
    expect(h.ui.queryByRole('combobox', { name: 'Title generation model' })).toBeNull();
    await h.choice('Auto-generate conversation titles').choose('On');
    expect(h.ui.queryByRole('combobox', { name: 'Title generation model' })).not.toBeNull();
  });
});
