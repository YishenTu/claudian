/** @vitest-environment jsdom */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { deserialize, serialize } from 'node:v8';

import { axe } from '@test/helpers/accessibility';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { createGrokVersionRunner,GROK_LEGACY_VERSION, GROK_UNIFIED_VERSION } from '@test/helpers/providers/grok/GrokVersionRunner';
import { writeGrokCatalog } from '@test/helpers/providers/grokSettings';
import { createSettingsTextEdits } from '@test/helpers/ProviderSettingsHarness';
import { WSLProcessFixture } from '@test/helpers/WSLProcessFixture';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import spawn from 'cross-spawn';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ClaudianSettings } from '@/core/types';
import { t } from '@/i18n/i18n';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { createGrokWorkspaceServices, type GrokWorkspaceServices } from '@/providers/grok/app/GrokWorkspaceServices';
import { grokProviderRegistration } from '@/providers/grok/registration';
import { GrokCLIBuildDetector } from '@/providers/grok/runtime/GrokCLIBuildDetector';
import { getGrokProviderSettings, updateGrokProviderSettings } from '@/providers/grok/settings';
import { grokSettingsTabRenderer } from '@/providers/grok/ui/GrokSettingsTab';
import { refreshCLIInstallations } from '@/shared/settings/CLIInstallationSetting';

registerProviderModules([claudeProviderRegistration, grokProviderRegistration]);

vi.mock('cross-spawn', () => ({ default: vi.fn(() => { throw new Error('Native CLI unavailable in settings test'); }) }));

let fixture: Awaited<ReturnType<typeof createProviderHostFixture>>;
let workspace: GrokWorkspaceServices;
let container: HTMLElement;
let renderer: { dispose(): void } | undefined;
let persist: ReturnType<typeof vi.fn<(settings: ClaudianSettings) => Promise<void>>>;
let notify: ReturnType<typeof vi.fn<(providerId: string) => void>>;
let publish: ReturnType<typeof vi.fn<() => void>>;

function makeCatalog() {
  return {
    defaultModelId: 'grok-4', fingerprint: 'catalog', refreshedAt: Date.now(),
    models: [
      { defaultReasoningEffort: 'medium', displayName: 'Grok 4', rawId: 'grok-4',
        reasoningMetadataResolved: true, reasoningEfforts: [
          { label: 'Low', value: 'low' }, { label: 'Medium', value: 'medium' }, { label: 'High', value: 'high' },
        ], supportsReasoning: true },
      { displayName: 'Kimi Coding', rawId: 'kimi-coding', reasoningEfforts: [], supportsReasoning: false },
    ],
  };
}

beforeEach(async () => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  persist = vi.fn(async () => undefined);
  notify = vi.fn();
  publish = vi.fn();
  fixture = await createProviderHostFixture({ beforePersist: persist, afterPublish: () => publish() });
  updateGrokProviderSettings(fixture.settings, {
    enabled: true, visibleModels: ['grok-4'], preferredReasoningByModel: { 'grok-4': 'medium' },
  });
  writeGrokCatalog(fixture.settings, makeCatalog());
  workspace = await createGrokWorkspaceServices(fixture.host);
  ProviderWorkspaceRegistry.setServices('grok', workspace);
  container = document.body.createDiv();
  vi.mocked(spawn).mockClear();
});

afterEach(async () => {
  renderer?.dispose();
  renderer = undefined;
  await workspace.dispose();
  ProviderWorkspaceRegistry.setServices('grok', undefined);
  await fixture.dispose();
  container.remove();
  vi.restoreAllMocks();
});

async function render(): Promise<void> {
  const rendered = grokSettingsTabRenderer.render(container, {
    plugin: fixture.host, textEdits: createSettingsTextEdits(), notifyProviderModelOptionsChanged: notify,
  });
  if (!rendered) throw new Error('Grok settings must expose cleanup');
  renderer = rendered;
  await workspace.modelCatalog!.refresh();
}

function toggle(): HTMLInputElement {
  return within(container).getByRole('switch', { name: 'Enable Grok Build' }) as HTMLInputElement;
}
async function changeEnabled(): Promise<void> {
  const input = toggle();
  fireEvent.change(input);
  await controlChangeSettled(input);
}
function cliInput(): HTMLInputElement {
  const disclosure = within(container).getByRole('button', { name: 'Grok Build installation' });
  if (disclosure.getAttribute('aria-expanded') === 'false') fireEvent.click(disclosure);
  return within(container).getByRole('textbox', { name: 'CLI path' }) as HTMLInputElement;
}
async function setCLIPath(value: string): Promise<void> {
  const input = cliInput();
  fireEvent.input(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(input.disabled).toBe(false));
}
async function executable(name = 'grok'): Promise<string> {
  const file = path.join(fixture.vault.root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '#!/bin/sh\n', { mode: 0o755 });
  return file;
}
function expectSuccessfulSave(): void {
  expect(notify).toHaveBeenCalledWith('grok');
  expect(within(container).getByRole('alert').textContent).toBe('');
}

it('commits Grok enablement inside a transition without creating metadata', async () => {
  updateGrokProviderSettings(fixture.settings, { enabled: false });
  const boundaries: boolean[] = [];
  fixture.lifecycle.registerTransitionHook('grok', {
    beforeTransition: () => { boundaries.push(getGrokProviderSettings(fixture.settings).enabled); },
    afterTransition: () => { boundaries.push(getGrokProviderSettings(fixture.settings).enabled); },
  });
  await render();
  await changeEnabled();
  expect(boundaries).toEqual([false, true]);
  expect(getGrokProviderSettings(fixture.settings).enabled).toBe(true);
  expect(toggle().checked).toBe(true);
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(persist).toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith('grok');
});

it('resynchronizes the Grok toggle when disabling the final provider is rejected', async () => {
  for (const id of ProviderRegistry.getRegisteredProviderIds()) ProviderRegistry.setEnabled(id, fixture.settings, id === 'grok');
  await render();
  await changeEnabled();
  expect(toggle().checked).toBe(true);
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(getGrokProviderSettings(fixture.settings).enabled).toBe(true);
  expect(persist).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  expect(within(container).getByText(t('settings.providerEnablement.lastProviderWarning'))).toBeTruthy();
});

it('resynchronizes the Grok toggle when the enablement transition fails', async () => {
  const transitionError = new Error('transition failed');
  fixture.lifecycle.registerTransitionHook('grok', { beforeTransition: () => { throw transitionError; } });
  await render();
  vi.mocked(spawn).mockClear();
  await expect(changeEnabled()).rejects.toBe(transitionError);
  expect(toggle().checked).toBe(true);
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(getGrokProviderSettings(fixture.settings).enabled).toBe(true);
  expect(persist).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('validates an executable CLI file before persisting it', async () => {
  const file = await executable();
  await fs.chmod(file, 0o644);
  await render();
  await setCLIPath(file);
  expect(persist).not.toHaveBeenCalled();
  expect(cliInput().getAttribute('aria-invalid')).toBe('true');
  expect(within(container).getByRole('alert').textContent).toBe(t('settings.cliPath.validation.notExecutable'));
  await fs.chmod(file, 0o755);
  await setCLIPath(file);
  expect(getGrokProviderSettings(fixture.settings).cliPathsByHost).toEqual({ [fixture.storage.installationKey]: file });
  expectSuccessfulSave();
});

it('accepts a CLI path pasted with surrounding quotes', async () => {
  const file = await executable('my tools/grok');
  await render();
  await setCLIPath(`"${file}"`);
  expect(getGrokProviderSettings(fixture.settings).cliPathsByHost).toEqual({ [fixture.storage.installationKey]: `"${file}"` });
  expectSuccessfulSave();
});

it('retains the CLI path draft for retry after a pre-commit write failure', async () => {
  const file = await executable();
  persist.mockRejectedValueOnce(new Error('write failed'));
  const transitions: string[] = [];
  fixture.lifecycle.registerTransitionHook('grok', { beforeTransition: () => { transitions.push('start'); } });
  await render();
  await setCLIPath(file);
  expect(getGrokProviderSettings(fixture.settings).cliPathsByHost).toEqual({});
  expect(cliInput().value).toBe(file);
  expect(within(container).getByRole('alert').textContent).toBe(t('settings.cliInstallation.saveFailed'));
  expect(notify).not.toHaveBeenCalled();
  await setCLIPath(file);
  expect(transitions).toEqual(['start', 'start']);
  expect(persist).toHaveBeenCalledTimes(2);
  expect(getGrokProviderSettings(fixture.settings).cliPathsByHost).toEqual({ [fixture.storage.installationKey]: file });
  expectSuccessfulSave();
});

it('keeps a committed CLI path after recycle failure and allows reverting it', async () => {
  const file = await executable();
  const transitions: string[] = [];
  fixture.lifecycle.registerTransitionHook('grok', {
    beforeTransition: () => { transitions.push('start'); },
    afterTransition: () => { if (transitions.length === 1) throw new Error('recycle failed'); },
  });
  await render();
  await setCLIPath(file);
  expect(getGrokProviderSettings(fixture.settings).cliPathsByHost).toEqual({ [fixture.storage.installationKey]: file });
  expect(cliInput().value).toBe(file);
  expect(within(container).getByRole('alert').textContent).toBe(t('settings.cliInstallation.saveFailed'));
  expect(notify).not.toHaveBeenCalled();
  await setCLIPath('');
  expect(transitions).toEqual(['start', 'start']);
  expect(persist).toHaveBeenCalledTimes(2);
  expect(getGrokProviderSettings(fixture.settings).cliPathsByHost).toEqual({});
  expectSuccessfulSave();
});

it('rejects an existing relative CLI path', async () => {
  const file = await executable();
  // Relative to the Vault, which shares the file's drive; relative to `process.cwd()` crosses drives on CI Windows and stays absolute.
  const relative = path.relative(fixture.vault.root, file);
  expect(path.isAbsolute(relative)).toBe(false);
  await render();
  await setCLIPath(relative);
  expect(persist).not.toHaveBeenCalled();
  expect(cliInput().getAttribute('aria-invalid')).toBe('true');
  expect(within(container).getByRole('alert').textContent).toBe(t('settings.cliPath.validation.mustBeAbsolute'));
});

it('retains the current catalog and resolves the committed CLI inside a provider execution transition', async () => {
  const file = await executable();
  const catalog = structuredClone(getGrokProviderSettings(fixture.settings).currentCatalog);
  const previous = await executable('old/grok');
  updateGrokProviderSettings(fixture.settings, { cliPathsByHost: { [fixture.storage.installationKey]: previous } });
  expect(workspace.cliResolver.resolveFromSettings(fixture.settings)).toBe(previous);
  const boundaries: Array<{ path: string | undefined; resolvedPath: string | null; models: typeof catalog }> = [];
  const observe = () => { boundaries.push({
    path: getGrokProviderSettings(fixture.settings).cliPathsByHost[fixture.storage.installationKey],
    resolvedPath: workspace.cliResolver.resolveFromSettings(fixture.settings),
    models: structuredClone(getGrokProviderSettings(fixture.settings).currentCatalog),
  }); };
  fixture.lifecycle.registerTransitionHook('grok', { beforeTransition: observe, afterTransition: observe });
  await render();
  await setCLIPath(file);
  expect(boundaries).toEqual([
    { path: previous, resolvedPath: previous, models: catalog },
    { path: file, resolvedPath: file, models: catalog },
  ]);
  expect(getGrokProviderSettings(fixture.settings).currentCatalog?.models).toHaveLength(2);
  expectSuccessfulSave();
});

it.each([
  ['1.x', GROK_LEGACY_VERSION, true],
  ['the unified build', GROK_UNIFIED_VERSION, false],
  ['a CLI that does not report its version', null, false],
])('asks to switch to the unified build only when the CLI is 1.x: %s', async (_label, version, asked) => {
  await workspace.dispose();
  workspace = await createGrokWorkspaceServices(fixture.host, {
    cliBuild: new GrokCLIBuildDetector(fixture.host.getRuntimeHost('grok'), createGrokVersionRunner(version)),
  });
  ProviderWorkspaceRegistry.setServices('grok', workspace);
  const file = await executable();
  vi.spyOn(fixture.host, 'getResolvedProviderCliPath').mockResolvedValue(file);
  await render();
  await waitFor(() => expect(container.querySelector('.claudian-cli-installation-path')?.textContent).toBe(file));
  fireEvent.click(within(container).getByRole('button', { name: 'Grok Build installation' }));
  const note = within(container).queryByText(t('settings.grok.switchToUnified'), { exact: false });
  expect(note?.querySelector('code')?.textContent).toBe(asked ? 'grok update --channel unified' : undefined);
  expect(note ? within(note).getByRole('link', { name: t('settings.grok.switchGuide') }).getAttribute('href') : undefined)
    .toBe(asked ? 'https://docs.grok.com/build/whats-new' : undefined);
  // Hidden when empty, as its margins would leave a gap.
  expect(container.querySelector<HTMLElement>('.claudian-cli-installation-details')?.hidden).toBe(!asked);
});

it('drops the switch notice once the CLI is updated in place to the unified build', async () => {
  const runner = createGrokVersionRunner(GROK_LEGACY_VERSION);
  await workspace.dispose();
  workspace = await createGrokWorkspaceServices(fixture.host, {
    cliBuild: new GrokCLIBuildDetector(fixture.host.getRuntimeHost('grok'), runner),
  });
  ProviderWorkspaceRegistry.setServices('grok', workspace);
  vi.spyOn(fixture.host, 'getResolvedProviderCliPath').mockResolvedValue(await executable());
  await render();
  const prompt = t('settings.grok.switchToUnified');
  await within(container).findByText(prompt, { exact: false });
  runner.stdout = GROK_UNIFIED_VERSION;
  refreshCLIInstallations(container);
  await waitFor(() => expect(within(container).queryByText(prompt, { exact: false })).toBeNull());
});

it('renders only the Grok environment scope without skill or command sections', async () => {
  updateGrokProviderSettings(fixture.settings, { environmentVariables: 'GROK_PROFILE=review' });
  await render();
  expect(within(container).getByRole('heading', { name: 'Models' })).toBeTruthy();
  expect(within(container).getByRole('heading', { name: 'Environment' })).toBeTruthy();
  const environment = within(container).getByRole('textbox', { name: t('settings.grok.environment.name') }) as HTMLTextAreaElement;
  expect(environment.value).toBe('GROK_PROFILE=review');
  for (const name of ['Authentication', 'Grok account', 'Bring your own model', 'Grok-native custom models', 'Agents', 'Subagents', 'Skills', 'Commands', 'Hidden Grok commands']) {
    expect(within(container).queryByText(name)).toBeNull();
  }
  expect((await axe(container, { runOnly: ['button-name', 'label', 'aria-valid-attr', 'aria-valid-attr-value'] })).violations).toEqual([]);
});

describe('Windows installation method', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let wsl: WSLProcessFixture;
  beforeEach(() => {
    wsl = new WSLProcessFixture();
    wsl.binaries.set('grok', { path: '/home/me/.local/bin/grok', version: 'grok 1.2.3' });
    vi.mocked(spawn).mockImplementation(wsl.spawn);
    // A Windows vault, as the fixture's own `overrides` would supply it; WSL maps it to the Linux cwd.
    Object.defineProperty(fixture.host, 'workingDirectory', { value: 'C:\\vault' });
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    vi.mocked(spawn).mockImplementation(() => { throw new Error('Native CLI unavailable in settings test'); });
  });

  it.each([
    ['native-windows', 'wsl', 'rejected'], ['wsl', 'native-windows', 'rejected'],
    ['native-windows', 'wsl', 'accepted'], ['wsl', 'native-windows', 'accepted'],
    ['native-windows', 'wsl', 'committed-error'], ['wsl', 'native-windows', 'committed-error'],
  ] as const)('synchronizes %s → %s controls with settings after a %s save', async (initial, requested, outcome) => {
    // Seed through the runtime path so the runtime baseline matches the initial target.
    await fixture.host.applyProviderRuntimeSettings(['grok'], settings => {
      updateGrokProviderSettings(settings, { installationMethod: initial, wslDistroOverride: 'Ubuntu' });
    });
    persist.mockClear();
    if (outcome === 'rejected') persist.mockRejectedValueOnce(new Error('Disk full'));
    if (outcome === 'committed-error') publish.mockImplementationOnce(() => { throw new Error('Runtime reset failed'); });
    await render();
    const method = within(container).getByRole('combobox', { name: 'Installation method' }) as HTMLSelectElement;
    const distro = within(container).getByRole('textbox', { name: 'WSL distro override' }) as HTMLInputElement;
    const cli = cliInput();
    const card = cli.closest<HTMLElement>('.claudian-cli-installation')!;
    expect(method.value).toBe(initial);
    fireEvent.change(method, { target: { value: requested } });
    const failure = await controlChangeSettled(method).then(() => null, (error: unknown) => error);
    expect(failure).toEqual({
      accepted: null,
      rejected: new Error('Disk full'),
      'committed-error': expect.objectContaining({ committed: true, cause: new Error('Runtime reset failed') }),
    }[outcome]);
    // The method change is written once and records no conversation-session invalidation.
    expect(persist.mock.calls.map(([settings]) => [
      getGrokProviderSettings(settings).installationMethod, Object.hasOwn(settings, 'pendingProviderSessionInvalidations'),
    ])).toEqual([[requested, false]]);
    const expected = outcome === 'rejected' ? initial : requested;
    expect(getGrokProviderSettings(fixture.settings).installationMethod).toBe(expected);
    expect(getGrokProviderSettings(await fixture.settingsStorage.load()).installationMethod).toBe(expected);
    expect(method.value).toBe(expected);
    expect(distro.disabled).toBe(expected !== 'wsl');
    expect(cli.placeholder).toBe(expected === 'wsl' ? 'grok' : 'C:\\Users\\you\\.grok\\bin\\grok.exe');
    fireEvent.input(cli, { target: { value: '/missing/linux/grok' } });
    await waitFor(() => expect(cli.getAttribute('aria-invalid')).toBe(String(expected !== 'wsl')));
    // Enter starts the save (disabling the field) only for a valid path; enabled again means it settled.
    fireEvent.keyDown(cli, { key: 'Enter' });
    await waitFor(() => expect(cli.disabled).toBe(false));
    // WSL accepts a Linux path that does not exist on the Windows host; native Windows rejects it before saving.
    const savedPath = expected === 'wsl' ? '/missing/linux/grok' : undefined;
    expect(getGrokProviderSettings(fixture.settings).cliPathsByHost[fixture.storage.installationKey]).toBe(savedPath);
    expect(getGrokProviderSettings(await fixture.settingsStorage.load()).cliPathsByHost[fixture.storage.installationKey]).toBe(savedPath);
    expect((await axe(card)).violations).toEqual([]);
  });

  it('inspects the Grok CLI inside the selected distro', async () => {
    updateGrokProviderSettings(fixture.settings, { installationMethod: 'wsl', wslDistroOverride: 'Ubuntu' });
    await render();
    const card = cliInput().closest<HTMLElement>('.claudian-cli-installation')!;
    await waitFor(() => expect(within(card).getByText('/home/me/.local/bin/grok')).toBeTruthy());
    expect(within(card).getByText('v1.2.3')).toBeTruthy();
    // Model discovery also launches `grok` through WSL; only the installation probe is asserted here.
    const probes = wsl.requests.filter(request => request.executable !== 'grok');
    expect(probes.map(request => [request.executable, request.argv.at(-1)])).toEqual([['/bin/sh', 'grok'], ['/home/me/.local/bin/grok', '--version']]);
    for (const request of probes) expect(request.args).toEqual(expect.arrayContaining(['--distribution', 'Ubuntu', '--cd', '/mnt/c/vault']));
  });
});
