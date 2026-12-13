/** @vitest-environment jsdom */
import '@/providers';

import { deserialize, serialize } from 'node:v8';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { createSettingsTextEdits } from '@test/helpers/ProviderSettingsHarness';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';
import type { Mock } from 'vitest';

import type { CLIInstallation } from '@/core/providers/cli/CLIInstallationProbe';
import { getEnvironmentVariablesForScope } from '@/core/providers/providerEnvironment';
import { type EnvironmentScope, SettingsPostCommitError } from '@/core/types/settings';
import { setLocale, t } from '@/i18n/i18n';
import { renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';
import { renderEnvironmentSettingsSection } from '@/shared/settings/EnvironmentSettingsSection';

afterEach(() => {
  (Notice as unknown as Mock).mockClear();
  document.body.replaceChildren();
});

it.each([
  { name: 'adding a review key', initial: 'PATH=/before', inserted: 'MY_TOOL_SETTING=custom', shared: 'MY_TOOL_SETTING=custom', provider: 'ANTHROPIC_MODEL=before', warning: 'Review environment ownership for: MY_TOOL_SETTING' },
  { name: 'removing a review key', initial: 'MY_TOOL_SETTING=old', inserted: 'PATH=/after', shared: 'PATH=/after', provider: 'ANTHROPIC_MODEL=before', warning: null },
  { name: 'a legacy snippet changing two rendered scopes', initial: 'PATH=/before', providerInitial: 'PATH=/provider-wrong', legacy: true, inserted: 'PATH=/after\nMY_TOOL_SETTING=custom\nANTHROPIC_MODEL=after', shared: 'PATH=/after\nMY_TOOL_SETTING=custom', provider: 'ANTHROPIC_MODEL=after', warning: 'Review environment ownership for: MY_TOOL_SETTING' },
])('refreshes the review message after $name', async ({ initial, inserted, shared, provider, warning, providerInitial, legacy }) => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  const initialSettings = {
    sharedEnvironmentVariables: initial,
    providerConfigs: { claude: { environmentVariables: providerInitial ?? 'ANTHROPIC_MODEL=before' } },
    envSnippets: [{ id: 'snippet', name: 'Saved configuration', description: '', scope: legacy ? undefined : 'shared' as const, envVars: inserted }],
  };
  let saved = '';
  const { host, settings } = await createProviderHostFixture({
    settings: initialSettings, beforePersist: draft => { saved = JSON.stringify(draft); },
  });
  const applyEnvironmentVariables = vi.spyOn(host, 'applyEnvironmentVariables');
  const applyEnvironmentVariablesBatch = vi.spyOn(host, 'applyEnvironmentVariablesBatch');
  const root = document.body.createDiv({ cls: 'claudian-settings' });
  const general = root.createDiv();
  const specific = root.createDiv();
  const textEdits = createSettingsTextEdits();
  renderEnvironmentSettingsSection({ textEdits, container: general, plugin: host, scope: 'shared', name: 'Shared environment', desc: '', placeholder: '' });
  renderEnvironmentSettingsSection({ textEdits, container: specific, plugin: host, scope: 'provider:claude', name: 'Claude environment', desc: '', placeholder: '' });
  const originalWarning = within(general).queryByText(/^Review environment ownership/);
  expect(originalWarning?.textContent ?? null).toBe(initial.startsWith('MY_TOOL_SETTING') ? 'Review environment ownership for: MY_TOOL_SETTING' : null);
  const originalProviderWarning = within(specific).queryByText(/^Review environment ownership/);
  expect(originalProviderWarning?.textContent ?? null).toBe(legacy ? 'Review environment ownership for: PATH' : null);
  fireEvent.click(within(general).getByRole('button', { name: 'Insert' }));
  // Insertion ends with its environment update; wait for that write to settle.
  const apply = legacy ? applyEnvironmentVariablesBatch : applyEnvironmentVariables;
  await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  await apply.mock.results[0].value;
  await waitFor(() => expect(Notice).toHaveBeenCalledWith(t('settings.environmentApplied')));
  expect({ single: applyEnvironmentVariables.mock.calls.length, batch: applyEnvironmentVariablesBatch.mock.calls.length })
    .toEqual(legacy ? { single: 0, batch: 1 } : { single: 1, batch: 0 });
  expect(getEnvironmentVariablesForScope(settings, 'shared')).toBe(shared);
  expect(getEnvironmentVariablesForScope(settings, 'provider:claude')).toBe(provider);
  expect(getEnvironmentVariablesForScope(JSON.parse(saved), 'shared')).toBe(shared);
  expect((within(general).getByRole('textbox', { name: 'Shared environment' }) as HTMLTextAreaElement).value).toBe(shared);
  const message = within(general).queryByText(/^Review environment ownership/);
  expect(message?.textContent ?? null).toBe(warning);
  expect(message?.classList.contains('claudian-hidden') ?? false).toBe(false);
  expect(within(specific).queryByText(/^Review environment ownership/)).toBeNull();
  expect(await axe(root)).toHaveNoViolations();
});

it('shows the generic environment update notice when the detached update fails', async () => {
  let rejectApply: (error: Error) => void = () => {
    throw new Error('applyEnvironmentVariables was not invoked');
  };
  const applyEnvironmentVariables = vi.fn(
    () => new Promise<EnvironmentScope[]>((_resolve, reject) => {
      rejectApply = reject;
    }),
  );
  const { host } = await createProviderHostFixture({ overrides: { applyEnvironmentVariables } });

  const root = document.body.createDiv({ cls: 'claudian-settings' });
  const general = root.createDiv();
  renderEnvironmentSettingsSection({
    textEdits: createSettingsTextEdits(),
    container: general,
    plugin: host,
    scope: 'shared',
    name: 'Environment',
    desc: '',
    placeholder: 'PATH=...',
  });

  const textbox = within(document.body).getByRole('textbox', { name: 'Environment' });
  fireEvent.input(textbox, { target: { value: 'PATH=/synthetic/bin' } });
  fireEvent.blur(textbox);

  expect(applyEnvironmentVariables).toHaveBeenCalledTimes(1);
  expect(applyEnvironmentVariables).toHaveBeenCalledWith('shared', 'PATH=/synthetic/bin');

  rejectApply(new Error('synthetic environment failure'));

  await waitFor(() => expect(Notice).toHaveBeenCalledWith('Could not complete environment update.'));
  expect(await axe(general)).toHaveNoViolations();
});

it('refreshes the rendered CLI installation after a successful environment update', async () => {
  let resolveApply: () => void = () => {
    throw new Error('applyEnvironmentVariables was not invoked');
  };
  const applyEnvironmentVariables = vi.fn(
    () => new Promise<EnvironmentScope[]>((resolve) => {
      resolveApply = () => resolve(['shared']);
    }),
  );
  let installation: CLIInstallation = { path: '/synthetic/cli-old', version: '1.0.0', source: 'auto' };
  const inspect = vi.fn(async () => installation);
  const { host } = await createProviderHostFixture({ overrides: { applyEnvironmentVariables } });

  const root = document.body.createDiv({ cls: 'claudian-settings' });
  const general = root.createDiv();
  renderEnvironmentSettingsSection({
    textEdits: createSettingsTextEdits(),
    container: general,
    plugin: host,
    scope: 'shared',
    name: 'Environment',
    desc: '',
    placeholder: 'PATH=...',
  });
  const cli = root.createDiv();
  renderCLIInstallationSetting({
    container: cli,
    cliName: 'Test CLI',
    name: 'Binary path',
    placeholder: 'Detected automatically',
    getValue: () => '',
    onChange: async () => {},
    inspect,
  });

  await waitFor(() => expect(within(cli).getByText('/synthetic/cli-old')).toBeTruthy());
  fireEvent.click(within(cli).getByRole('button', { name: 'Test CLI installation' }));

  const textbox = within(document.body).getByRole('textbox', { name: 'Environment' });
  fireEvent.input(textbox, { target: { value: 'PATH=/synthetic/bin' } });
  fireEvent.blur(textbox);
  expect(applyEnvironmentVariables).toHaveBeenCalledTimes(1);
  expect(applyEnvironmentVariables).toHaveBeenCalledWith('shared', 'PATH=/synthetic/bin');

  installation = { path: '/synthetic/cli-new', version: '2.0.0', source: 'custom' };
  resolveApply();

  await waitFor(() => expect(within(cli).getByText('/synthetic/cli-new')).toBeTruthy());
  expect(within(cli).queryByText('/synthetic/cli-old')).toBeNull();
});

it('recovers with a refreshed installation when a later environment update succeeds', async () => {
  const applyResults: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const applyEnvironmentVariables = vi.fn(
    () => new Promise<EnvironmentScope[]>((resolve, reject) => {
      applyResults.push({ resolve: () => resolve(['shared']), reject });
    }),
  );
  let installation: CLIInstallation = { path: '/synthetic/cli-before', version: '1.0.0', source: 'auto' };
  const inspect = vi.fn(async () => installation);
  const { host } = await createProviderHostFixture({ overrides: { applyEnvironmentVariables } });

  const root = document.body.createDiv({ cls: 'claudian-settings' });
  const general = root.createDiv();
  renderEnvironmentSettingsSection({
    textEdits: createSettingsTextEdits(),
    container: general,
    plugin: host,
    scope: 'shared',
    name: 'Environment',
    desc: '',
    placeholder: 'PATH=...',
  });
  const cli = root.createDiv();
  renderCLIInstallationSetting({
    container: cli,
    cliName: 'Test CLI',
    name: 'Binary path',
    placeholder: 'Detected automatically',
    getValue: () => '',
    onChange: async () => {},
    inspect,
  });

  await waitFor(() => expect(within(cli).getByText('/synthetic/cli-before')).toBeTruthy());
  expect(inspect).toHaveBeenCalledTimes(1);

  const textbox = within(document.body).getByRole('textbox', { name: 'Environment' });
  fireEvent.input(textbox, { target: { value: 'PATH=/synthetic/attempt-one' } });
  fireEvent.blur(textbox);
  expect(applyEnvironmentVariables).toHaveBeenNthCalledWith(1, 'shared', 'PATH=/synthetic/attempt-one');
  applyResults[0].reject(new Error('synthetic first attempt failure'));
  await waitFor(() => expect(Notice).toHaveBeenCalledWith('Could not complete environment update.'));
  expect({ 'inspect call count after failed apply': inspect.mock.calls.length }).toEqual({
    'inspect call count after failed apply': 1,
  });
  expect(within(cli).getByText('/synthetic/cli-before')).toBeTruthy();

  installation = { path: '/synthetic/cli-after', version: '2.0.0', source: 'auto' };
  fireEvent.input(textbox, { target: { value: 'PATH=/synthetic/bin' } });
  fireEvent.blur(textbox);
  expect(applyEnvironmentVariables).toHaveBeenNthCalledWith(2, 'shared', 'PATH=/synthetic/bin');
  applyResults[1].resolve();

  await waitFor(() => expect(within(cli).getByText('/synthetic/cli-after')).toBeTruthy());
  expect(within(cli).queryByText('/synthetic/cli-before')).toBeNull();
});

const applyFailureCases = [
  {
    label: 'pre-commit',
    error: new Error('pre-commit apply rejected for API_KEY=fake-secret-value at /fake/private/path'),
  },
  {
    label: 'post-commit',
    error: new SettingsPostCommitError(new Error('post-commit apply rejected after persistence for TOKEN=fake-token-value at /fake/private/path')),
  },
];

it.each(applyFailureCases)('shows only generic feedback without leakage for a $label apply failure', async ({ error }) => {
  let rejectApply: (error: Error) => void = () => {
    throw new Error('applyEnvironmentVariables was not invoked');
  };
  const applyEnvironmentVariables = vi.fn(
    () => new Promise<EnvironmentScope[]>((_resolve, reject) => {
      rejectApply = reject;
    }),
  );
  const { host } = await createProviderHostFixture({ overrides: { applyEnvironmentVariables } });

  const root = document.body.createDiv({ cls: 'claudian-settings' });
  const general = root.createDiv();
  renderEnvironmentSettingsSection({
    textEdits: createSettingsTextEdits(),
    container: general,
    plugin: host,
    scope: 'shared',
    name: 'Environment',
    desc: '',
    placeholder: 'PATH=...',
  });

  const textbox = within(document.body).getByRole('textbox', { name: 'Environment' });
  fireEvent.input(textbox, { target: { value: 'PATH=/synthetic/bin' } });
  fireEvent.blur(textbox);
  expect(applyEnvironmentVariables).toHaveBeenCalledWith('shared', 'PATH=/synthetic/bin');

  rejectApply(error);

  const expected = t(error instanceof SettingsPostCommitError ? 'settings.environmentRefreshFailed' : 'settings.environmentSaveFailed');
  await waitFor(() => expect(Notice).toHaveBeenCalledWith(expected));
  const noticeMessages = (Notice as unknown as Mock).mock.calls.map((args: unknown[]) => String(args[0]));
  expect(noticeMessages).toEqual([expected]);
  const renderedText = document.body.textContent ?? '';
  expect(renderedText).not.toContain('fake-secret-value');
  expect(renderedText).not.toContain('fake-token-value');
  expect(renderedText).not.toContain('/fake/private/path');
});

it('starts a new snippet with the draft being saved and keeps newer edits across remount', async () => {
  const gate = deferred();
  const started = deferred();
  const { host, settingsStorage } = await createProviderHostFixture({
    settings: { sharedEnvironmentVariables: 'PATH=/first' },
    beforePersist() { started.resolve(); return gate.promise; },
  });
  const container = document.body.createEl('main');
  const textEdits = createSettingsTextEdits();
  const mount = () => renderEnvironmentSettingsSection({
    textEdits, container, plugin: host, scope: 'shared', name: 'Environment', desc: '', placeholder: '',
  });
  const field = () => within(container).getByRole<HTMLTextAreaElement>('textbox', { name: 'Environment' });
  let unmount = mount();
  try {
    fireEvent.input(field(), { target: { value: 'PATH=/second' } });
    fireEvent.blur(field());
    await started.promise;
    fireEvent.click(within(container).getByRole('button', { name: 'Save current environment as a snippet' }));
    const dialog = within(document.body).getByRole('dialog', { name: 'Save snippet' });
    const snippet = within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: 'Environment variables' });
    const captured = snippet.value;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(captured).toBe('PATH=/second');
    unmount();
    container.empty();
    unmount = mount();
    expect(field().value).toBe('PATH=/second');
    fireEvent.input(field(), { target: { value: 'PATH=/newer' } });
    gate.resolve();
    await waitFor(() => expect(Notice).toHaveBeenCalled());
    expect((await settingsStorage.load()).sharedEnvironmentVariables).toBe('PATH=/second');
    expect(field().value).toBe('PATH=/newer');
    unmount();
    container.empty();
    unmount = mount();
    expect(field().value).toBe('PATH=/newer');
  } finally {
    unmount();
    gate.resolve();
  }
});

it('keeps an inserted snippet when the previous blur fails during insertion', async () => {
  const saving = deferred();
  const release = deferred();
  const persist = vi.fn().mockImplementationOnce(async () => {
    saving.resolve();
    await release.promise;
    throw new Error('Write failed');
  });
  const { host, settingsStorage } = await createProviderHostFixture({
    settings: {
      sharedEnvironmentVariables: 'PATH=/first',
      envSnippets: [{ id: 'saved', name: 'Saved', description: '', scope: 'shared', envVars: 'PATH=/inserted' }],
    },
    beforePersist: persist,
  });
  const container = document.body.createEl('main');
  renderEnvironmentSettingsSection({ textEdits: createSettingsTextEdits(), container, plugin: host, scope: 'shared', name: 'Environment', desc: '', placeholder: '' });
  const field = within(container).getByRole<HTMLTextAreaElement>('textbox', { name: 'Environment' });
  try {
    fireEvent.input(field, { target: { value: 'PATH=/typed' } });
    fireEvent.blur(field);
    await saving.promise;
    fireEvent.click(within(container).getByRole('button', { name: 'Insert' }));
    release.resolve();
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(t('settings.environmentApplied')));
    expect(Notice).toHaveBeenCalledWith(t('settings.environmentSaveFailed'));
    expect((await settingsStorage.load()).sharedEnvironmentVariables).toBe('PATH=/inserted');
    const displayed = field.value;
    field.focus();
    field.blur();
    await host.applyEnvironmentVariablesBatch([]);
    expect({ displayed, saved: (await settingsStorage.load()).sharedEnvironmentVariables })
      .toEqual({ displayed: 'PATH=/inserted', saved: 'PATH=/inserted' });
  } finally {
    release.resolve();
  }
});

it('keeps the prior field on failed snippet insertion and a later draft during a successful insert', async () => {
  const gate = deferred();
  const started = deferred();
  const save = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  const { host, settingsStorage } = await createProviderHostFixture({
    settings: {
      sharedEnvironmentVariables: 'PATH=/first',
      envSnippets: [{ id: 'saved', name: 'Saved', description: '', scope: 'shared', envVars: 'PATH=/inserted' }],
    },
    beforePersist: save,
  });
  const container = document.body.createEl('main');
  renderEnvironmentSettingsSection({ textEdits: createSettingsTextEdits(), container, plugin: host, scope: 'shared', name: 'Environment', desc: '', placeholder: '' });
  const field = within(container).getByRole<HTMLTextAreaElement>('textbox', { name: 'Environment' });
  const insert = within(container).getByRole('button', { name: 'Insert' });
  fireEvent.click(insert);
  await waitFor(() => expect(Notice).toHaveBeenCalledWith(t('settings.envSnippets.insertFailed')));
  expect(field.value).toBe('PATH=/first');
  try {
    fireEvent.click(insert);
    await started.promise;
    fireEvent.input(field, { target: { value: 'PATH=/newer' } });
    gate.resolve();
    await waitFor(() => expect(Notice).toHaveBeenCalledTimes(2));
    expect((await settingsStorage.load()).sharedEnvironmentVariables).toBe('PATH=/inserted');
    expect(field.value).toBe('PATH=/newer');
  } finally {
    gate.resolve();
  }
});

it.each([
  ['success', 'Variables de entorno aplicadas.'],
  ['before', 'No se pudieron actualizar las variables de entorno.'],
  ['after', 'Se guardaron las variables de entorno, pero algunos controles no se actualizaron.'],
  ['cleanup', 'Se guardaron las variables de entorno, pero algunos controles no se actualizaron.'],
])('reports one localized environment result after a %s save', async (outcome, message) => {
  expect(setLocale('es')).toBe(true);
  onTestFinished(() => { setLocale('en'); });
  const persist = vi.fn(() => { if (outcome === 'before') throw new Error('API_KEY=private'); });
  const { host, lifecycle, settingsStorage } = await createProviderHostFixture({
    beforePersist: persist,
    afterPublish() { if (outcome === 'after') throw new Error('API_KEY=private'); },
  });
  if (outcome === 'cleanup') {
    onTestFinished(lifecycle.registerTransitionHook('codex', {
      afterTransition() { throw new Error('API_KEY=private'); },
    }));
  }
  const textEdits = createSettingsTextEdits();
  const container = document.body.createEl('main');
  renderEnvironmentSettingsSection({ textEdits, container, plugin: host, scope: 'shared', name: 'Entorno', desc: '', placeholder: '' });
  expect(t('common.edit')).not.toBe('Edit');
  const field = within(container).getByRole('textbox', { name: 'Entorno' });
  fireEvent.input(field, { target: { value: 'MY_TOOL_SETTING=custom' } });
  fireEvent.blur(field);
  await waitFor(() => expect(Notice).toHaveBeenCalled());
  expect(vi.mocked(Notice).mock.calls.map(([notice]) => notice)).toEqual([message]);
  expect(within(container).getByText('Revisa a qué entorno pertenece cada variable: MY_TOOL_SETTING')).toBeTruthy();
  expect(host.getEnvironmentVariablesForScope('shared')).toBe(outcome === 'before' ? '' : 'MY_TOOL_SETTING=custom');
  expect(textEdits.getText('shared')?.value).toBe(outcome === 'before' ? 'MY_TOOL_SETTING=custom' : undefined);
  if (outcome !== 'before') fireEvent.blur(field);
  await host.applyEnvironmentVariablesBatch([]);
  expect((await settingsStorage.load()).sharedEnvironmentVariables).toBe(outcome === 'before' ? '' : 'MY_TOOL_SETTING=custom');
  await host.mutateSettingsConditionally(() => false);
  expect(persist).toHaveBeenCalledTimes(1);
});
