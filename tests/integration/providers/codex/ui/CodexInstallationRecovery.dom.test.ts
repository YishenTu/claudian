/** @vitest-environment jsdom */



import { axe } from '@test/helpers/accessibility';
import { createCodexWorkspaceHarness } from '@test/helpers/providers/codex/CodexWorkspaceHarness';
import { createSettingsTextEdits } from '@test/helpers/ProviderSettingsHarness';
import { INSTALLATION_METHODS, settingChoice } from '@test/helpers/settingChoices';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { getCodexProviderSettings } from '@/providers/codex/settings';
import { CommittedControls } from '@/shared/settings/CommittedControls';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration]);

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const fixtures: Awaited<ReturnType<typeof createCodexWorkspaceHarness>>[] = [];
const controls: Array<{ dispose(): void }> = [];

afterEach(async () => {
  controls.splice(0).forEach(control => control.dispose());
  await Promise.all(fixtures.splice(0).map(fixture => fixture.dispose()));
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.restoreAllMocks(); document.body.replaceChildren();
});

it.each([
  ['native-windows', 'wsl', 'rejected'], ['wsl', 'native-windows', 'rejected'],
  ['native-windows', 'wsl', 'accepted'], ['wsl', 'native-windows', 'accepted'],
  ['native-windows', 'wsl', 'committed-error'], ['wsl', 'native-windows', 'committed-error'],
] as const)('synchronizes %s → %s controls with settings after a %s save', async (initial, requested, outcome) => {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
  const key = getInstallationKey();
  const persist = vi.fn(async () => { if (outcome === 'rejected') throw new Error('Disk full'); });
  const fixture = await createCodexWorkspaceHarness({
    installationMethodsByHost: { [key]: initial }, wslDistroOverridesByHost: { [key]: 'Ubuntu' },
  }, { beforePersist: persist });
  fixtures.push(fixture);
  const { settings, host } = fixture;
  await fixture.settingsStorage.save(settings);
  if (outcome === 'committed-error') {
    onTestFinished(fixture.lifecycle.registerTransitionHook('codex', {
      afterTransition() { throw new Error('Runtime reset failed'); },
    }));
  }
  const container = document.body.createDiv();
  const control = fixture.services.settingsTabRenderer!.render(container, {
    plugin: host, textEdits: createSettingsTextEdits(), controls: new CommittedControls(), notifyProviderModelOptionsChanged() {},
  });
  if (control) controls.push(control);
  const method = settingChoice(within(container), 'Installation method');
  const distro = within(container).getByPlaceholderText('Ubuntu') as HTMLInputElement;
  const cliCard = container.querySelector<HTMLElement>('.claudian-cli-installation')!;
  fireEvent.click(within(cliCard).getByRole('button', { name: 'Codex CLI installation' }));
  const cli = within(cliCard).getByRole('textbox', { name: 'Codex CLI path' }) as HTMLInputElement;
  expect(method.value).toBe(INSTALLATION_METHODS[initial]);
  vi.mocked(Notice).mockClear();
  await method.choose(INSTALLATION_METHODS[requested]);
  expect(vi.mocked(Notice).mock.calls.map(([message]) => message)).toEqual({
    accepted: [],
    rejected: ['Could not save the launch settings. Try again.'],
    'committed-error': ['Launch settings were saved, but the installation could not refresh.'],
  }[outcome]);
  const expected = outcome === 'rejected' ? initial : requested;
  expect(getCodexProviderSettings(settings).installationMethod).toBe(expected);
  expect(method.value).toBe(INSTALLATION_METHODS[expected]);
  expect(distro.disabled).toBe(expected !== 'wsl');
  expect(cli.placeholder).toBe(expected === 'wsl' ? 'codex' : 'C:\\Users\\you\\AppData\\Roaming\\npm\\codex.exe');
  fireEvent.input(cli, { target: { value: '/missing/linux/codex' } });
  await waitFor(() => expect(cli.getAttribute('aria-invalid')).toBe(String(expected !== 'wsl')));
  expect((await axe(cliCard)).violations).toEqual([]);
  expect(persist).toHaveBeenCalled();
  expect(getCodexProviderSettings(await fixture.settingsStorage.load()).installationMethod).toBe(expected);
});
