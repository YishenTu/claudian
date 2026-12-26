/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { mountProviderSettings } from '@test/helpers/ProviderSettingsHarness';
import { settingChoice } from '@test/helpers/settingChoices';
import { WSLProcessFixture } from '@test/helpers/WSLProcessFixture';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import spawn from 'cross-spawn';
import { Notice } from 'obsidian';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ProviderCLIResolutionContext } from '@/core/providers/types';
import { createClaudeWorkspaceServices } from '@/providers/claude/app/ClaudeWorkspaceServices';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { getClaudeProviderSettings } from '@/providers/claude/settings';

registerProviderModules([claudeProviderRegistration]);

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

it('persists Windows WSL controls and inspects Linux CLI paths through the selected distro', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const native = new WSLProcessFixture();
  const cli = '/home/me/Claude Code/claude';
  native.binaries.set(cli, { path: cli, version: '2.1.99 (Claude Code)' });
  vi.mocked(spawn).mockReset().mockImplementation(native.spawn);
  const style = document.head.appendChild(document.createElement('style'));
  style.textContent = '.claudian-hidden { display: none; }';
  const key = getInstallationKey();
  try {
    let resolveCli: (settings: Record<string, unknown>, context?: ProviderCLIResolutionContext) => string | null | Promise<string | null> = () => null;
    const writes: string[] = [];
    const fixture = await createProviderHostFixture({
      beforePersist(settings) { writes.push(getClaudeProviderSettings(settings).wslDistroOverride); },
      overrides: {
        workingDirectory: 'C:\\Vault',
        getResolvedProviderCliPath: async (_id, context) => resolveCli(fixture.settings, context),
      },
    });
    const services = await createClaudeWorkspaceServices(fixture.host, { catalogProbe: async () => ({ models: [], outputStyles: [] }) });
    onTestFinished(() => services.dispose());
    resolveCli = (settings, context) => services.cliResolver.resolveFromSettings(settings, context);
    const { container } = mountProviderSettings(services.settingsTabRenderer!, fixture.host);
    const current = () => getClaudeProviderSettings(fixture.settings);
    const durable = async () => getClaudeProviderSettings(await fixture.settingsStorage.load());

    const method = settingChoice(within(container), 'Installation method');
    expect(within(container).queryByRole('textbox', { name: 'WSL distro override' })).toBeNull();
    void method.choose('WSL');
    await waitFor(() => expect(current().installationMethod).toBe('wsl'));
    expect((await durable()).installationMethod).toBe('wsl');
    const distro = await within(container).findByRole('textbox', { name: 'WSL distro override' });
    const before = fixture.lifecycle.getProviderGeneration('claude');
    writes.length = 0;
    for (const value of ['D', 'De', 'Deb', 'Debi', 'Debia', 'Debian']) {
      fireEvent.input(distro, { target: { value } });
    }
    expect(fireEvent.keyDown(distro, { key: 'Enter', isComposing: true })).toBe(true);
    fireEvent.keyDown(distro, { key: 'Enter' });
    fireEvent.blur(distro);
    await waitFor(() => expect(current().wslDistroOverride).toBe('Debian'));
    expect((await durable()).wslDistroOverride).toBe('Debian');
    expect(writes).toEqual(['Debian']);
    expect(fixture.lifecycle.getProviderGeneration('claude')).toBe(before + 1);
    fireEvent.input(distro, { target: { value: 'Old' } });
    fireEvent.input(distro, { target: { value: 'Debian' } });
    fireEvent.blur(distro);

    fireEvent.click(within(container).getByRole('button', { name: 'Claude Code installation' }));
    const input = within(container).getByRole<HTMLInputElement>('textbox', { name: 'Claude Code CLI path' });
    expect(input.placeholder).toBe('claude');
    fireEvent.input(input, { target: { value: cli } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(current().cliPathsByHost[key]).toBe(cli));
    expect((await durable()).cliPathsByHost[key]).toBe(cli);
    expect(fixture.lifecycle.getProviderGeneration('claude')).toBe(before + 2);
    // The path exists only in the distro: host file checks would reject it, and the version comes from the WSL probe.
    await waitFor(() => expect(within(container).getByText('v2.1.99')).toBeTruthy());
    // The host-scoped setting is the configured path, so the inspection reports it as custom.
    expect(within(input.closest<HTMLElement>('.claudian-cli-installation')!).getByRole('status').textContent).toBe('Custom path');
    expect(input.getAttribute('aria-invalid')).toBe('false');
    const probe = native.requests.find(request => request.executable === cli);
    expect(probe?.args.slice(0, 2)).toEqual(['--distribution', 'Debian']);
    expect(probe?.argv).toEqual(['--version']);

    fireEvent.input(input, { target: { value: 'C:\\native\\claude.exe' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(within(container).getByRole('alert').textContent).toContain('WSL mode expects'));
    expect((await durable()).cliPathsByHost[key]).toBe(cli);

    fireEvent.input(distro, { target: { value: '' } });
    void method.choose('Native Windows');
    await waitFor(() => expect(current().installationMethod).toBe('native-windows'));
    expect((await durable()).installationMethod).toBe('native-windows');
    expect((await durable()).wslDistroOverride).toBe('');
    expect(fixture.lifecycle.getProviderGeneration('claude')).toBe(before + 3);
    await waitFor(() => expect(within(container).queryByRole('textbox', { name: 'WSL distro override' })).toBeNull());
    expect((distro as HTMLInputElement).disabled).toBe(true);
    expect((await axe(container)).violations).toEqual([]);
  } finally {
    style.remove();
    Object.defineProperty(process, 'platform', platform);
  }
});

it('retains a failed WSL draft across remount and saves a later return to the original name', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  onTestFinished(() => { Object.defineProperty(process, 'platform', platform); });
  const native = new WSLProcessFixture();
  vi.mocked(spawn).mockReset().mockImplementation(native.spawn);
  const gate = deferred();
  const started = deferred();
  const key = getInstallationKey();
  const persist = vi.fn();
  const fixture = await createProviderHostFixture({
    settings: { providerConfigs: { claude: {
      installationMethodsByHost: { [key]: 'wsl' }, wslDistroOverridesByHost: { [key]: 'Ubuntu' },
    } } },
    beforePersist: persist,
    overrides: { workingDirectory: 'C:\\Vault' },
  });
  const services = await createClaudeWorkspaceServices(fixture.host, { catalogProbe: async () => ({ models: [], outputStyles: [] }) });
  onTestFinished(() => services.dispose());
  let panel = mountProviderSettings(services.settingsTabRenderer!, fixture.host);
  const field = () => panel.ui.getByRole<HTMLInputElement>('textbox', { name: 'WSL distro override' });
  const remount = () => {
    panel.dispose();
    panel = mountProviderSettings(services.settingsTabRenderer!, fixture.host, { textEdits: panel.textEdits });
  };
  await services.modelCatalog!.refresh();
  persist.mockClear().mockRejectedValueOnce(new Error('Storage unavailable')).mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  onTestFinished(() => gate.resolve());
  vi.mocked(Notice).mockClear();
  fireEvent.input(field(), { target: { value: 'Debian' } });
  fireEvent.blur(field());
  await waitFor(() => expect(Notice).toHaveBeenCalled());
  expect(getClaudeProviderSettings(fixture.settings).wslDistroOverride).toBe('Ubuntu');
  remount();
  expect(field().value).toBe('Debian');
  fireEvent.keyDown(field(), { key: 'Enter' });
  await started.promise;
  try {
    remount();
    expect(field().value).toBe('Debian');
    fireEvent.input(field(), { target: { value: 'Ubuntu' } });
    fireEvent.blur(field());
  } finally {
    gate.resolve();
  }
  await waitFor(() => expect(persist).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(getClaudeProviderSettings(fixture.settings).wslDistroOverride).toBe('Ubuntu'));
  expect(getClaudeProviderSettings(await fixture.settingsStorage.load()).wslDistroOverride).toBe('Ubuntu');
  expect(field().value).toBe('Ubuntu');
});

it('keeps a distro name whose save fails while the installation method changes', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  onTestFinished(() => { Object.defineProperty(process, 'platform', platform); });
  vi.mocked(spawn).mockReset().mockImplementation(new WSLProcessFixture().spawn);
  const key = getInstallationKey();
  const started = deferred();
  const gate = deferred();
  const persist = vi.fn();
  const fixture = await createProviderHostFixture({
    settings: { providerConfigs: { claude: {
      installationMethodsByHost: { [key]: 'wsl' }, wslDistroOverridesByHost: { [key]: 'Ubuntu' },
    } } },
    beforePersist: persist,
    overrides: { workingDirectory: 'C:\\Vault' },
  });
  const services = await createClaudeWorkspaceServices(fixture.host, { catalogProbe: async () => ({ models: [], outputStyles: [] }) });
  onTestFinished(() => services.dispose());
  const panel = mountProviderSettings(services.settingsTabRenderer!, fixture.host);
  await services.modelCatalog!.refresh();
  persist.mockClear().mockImplementationOnce(async () => {
    started.resolve();
    await gate.promise;
    throw new Error('Storage unavailable');
  });
  const distro = panel.ui.getByRole<HTMLInputElement>('textbox', { name: 'WSL distro override' });
  fireEvent.input(distro, { target: { value: 'Debian' } });
  fireEvent.blur(distro);
  const method = settingChoice(panel.ui, 'Installation method');
  const change = method.choose('Native Windows');
  await started.promise;
  gate.resolve();
  await change;
  const stored = async () => getClaudeProviderSettings(await fixture.settingsStorage.load());
  expect(await stored()).toMatchObject({ installationMethod: 'native-windows', wslDistroOverride: 'Ubuntu' });
  expect(distro.value).toBe('Debian');
  await method.choose('WSL');
  expect(await stored()).toMatchObject({ installationMethod: 'wsl', wslDistroOverride: 'Debian' });
});
