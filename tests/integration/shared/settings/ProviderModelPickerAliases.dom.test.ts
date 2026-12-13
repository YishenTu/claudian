/** @vitest-environment jsdom */
import '@/providers';

import { deserialize, serialize } from 'node:v8';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { createSettingsTextEdits } from '@test/helpers/ProviderSettingsHarness';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import { t } from '@/i18n/i18n';
import { createCodexModels } from '@/providers/codex/runtime/CodexModels';
import { getCodexProviderSettings } from '@/providers/codex/settings';
import { renderProviderModelsSection } from '@/shared/settings/ProviderModelsSection';

afterEach(() => { document.body.replaceChildren(); });

it.each(['Enter', 'Escape'])('leaves composing %s to the provider alias editor', async key => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  const initialSettings = { providerConfigs: { codex: {
    enabled: true, visibleModels: ['gateway-model'], modelAliases: {},
    discoveredModels: [{
      model: 'gateway-model', displayName: 'Gateway model', description: '',
      supportedReasoningEfforts: [{ value: 'high', description: 'High' }], defaultReasoningEffort: 'high',
    }],
  } } };
  let saved = '';
  const { settings, coordinator, host } = await createProviderHostFixture({
    settings: initialSettings, beforePersist: draft => { saved = JSON.stringify(draft); },
  });
  const catalog = createCodexModels(host.getRuntimeHost('codex'), { refresh: async () => ({ kind: 'skipped', models: [], refreshed: false }) });
  await catalog.refresh();
  const textEdits = createSettingsTextEdits();
  const container = document.body.createDiv();
  const picker = renderProviderModelsSection(container, 'codex', 'Codex', catalog, textEdits);
  const field = within(container).getByRole('textbox', { name: 'Alias for Gateway model' }) as HTMLInputElement;
  try {
    expect((await axe(container)).violations).toEqual([]);
    field.focus();
    fireEvent.compositionStart(field);
    fireEvent.input(field, { target: { value: 'unfinished' }, isComposing: true });
    expect(fireEvent.keyDown(field, { key, isComposing: true })).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('unfinished');
    await coordinator.persistCurrent();
    expect(getCodexProviderSettings(JSON.parse(saved)).modelAliases).toEqual({});
    fireEvent.compositionEnd(field);
    fireEvent.input(field, { target: { value: '完成' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(getCodexProviderSettings(settings).modelAliases['gateway-model']).toBe('完成'));
    expect(getCodexProviderSettings(JSON.parse(saved)).modelAliases['gateway-model']).toBe('完成');
  } finally {
    picker.dispose(); await catalog.dispose(); container.remove();
  }
});

it.each(['constructor', 'toString', '__proto__'])('edits and clears an alias for a prototype-named model %s', async modelId => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  const initialSettings = { providerConfigs: { codex: {
    enabled: true, visibleModels: [modelId], modelAliases: {},
    discoveredModels: [{
      model: modelId, displayName: 'Gateway model', description: '',
      supportedReasoningEfforts: [{ value: 'high', description: 'High' }], defaultReasoningEffort: 'high',
    }],
  } } };
  let saved = '';
  const notify = vi.fn();
  const { settings, host } = await createProviderHostFixture({
    settings: initialSettings, beforePersist: draft => { saved = JSON.stringify(draft); },
    overrides: { notifyProviderChatOptionsChanged: notify },
  });
  const catalog = createCodexModels(host.getRuntimeHost('codex'), { refresh: async () => ({ kind: 'skipped', models: [], refreshed: false }) });
  await catalog.refresh();
  const textEdits = createSettingsTextEdits();
  const container = document.body.createDiv();
  const picker = renderProviderModelsSection(container, 'codex', 'Codex', catalog, textEdits);
  const aliasField = () => within(container).getByRole('textbox', { name: 'Alias for Gateway model' }) as HTMLInputElement;
  try {
    expect(aliasField().value).toBe('');
    expect((await axe(container)).violations).toEqual([]);
    aliasField().focus();
    fireEvent.input(aliasField(), { target: { value: ' Friendly name ' } });
    fireEvent.keyDown(aliasField(), { key: 'Enter' });
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    const committed = getCodexProviderSettings(settings).modelAliases;
    expect(Object.hasOwn(committed, modelId)).toBe(true);
    expect(committed[modelId]).toBe('Friendly name');
    expect(getCodexProviderSettings(JSON.parse(saved)).modelAliases[modelId]).toBe('Friendly name');
    await waitFor(() => expect(aliasField().value).toBe('Friendly name'));
    aliasField().focus();
    fireEvent.input(aliasField(), { target: { value: 'Uncommitted' } });
    fireEvent.keyDown(aliasField(), { key: 'Escape' });
    expect(aliasField().value).toBe('Friendly name');
    aliasField().focus();
    fireEvent.input(aliasField(), { target: { value: '' } });
    fireEvent.keyDown(aliasField(), { key: 'Enter' });
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(Object.hasOwn(getCodexProviderSettings(settings).modelAliases, modelId)).toBe(false);
    expect(aliasField().value).toBe('');
    aliasField().focus();
    fireEvent.input(aliasField(), { target: { value: 'Discard' } });
    fireEvent.keyDown(aliasField(), { key: 'Escape' });
    await host.mutateSettingsConditionally(() => false);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(aliasField().value).toBe('');
  } finally {
    picker.dispose(); await catalog.dispose(); container.remove();
  }
});

it('retains a failed alias draft across refresh and remount and allows a successful retry', async () => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  const initialSettings = { providerConfigs: { codex: {
    enabled: true, visibleModels: ['gateway-model'], modelAliases: {},
    discoveredModels: [{
      model: 'gateway-model', displayName: 'Gateway model', description: '',
      supportedReasoningEfforts: [{ value: 'high', description: 'High' }], defaultReasoningEffort: 'high',
    }],
  } } };
  let rejectSave!: (reason: Error) => void;
  const save = new Promise<void>((_resolve, reject) => { rejectSave = reject; });
  const persist = vi.fn().mockImplementationOnce(async () => save).mockResolvedValue(undefined);
  const { settings, host } = await createProviderHostFixture({ settings: initialSettings, beforePersist: persist });
  const catalog = createCodexModels(host.getRuntimeHost('codex'), { refresh: async () => ({ kind: 'skipped', models: [], refreshed: false }) });
  await catalog.refresh();
  const textEdits = createSettingsTextEdits();
  const container = document.body.createDiv();
  let picker = renderProviderModelsSection(container, 'codex', 'Codex', catalog, textEdits);
  const aliasField = () => within(container).getByRole('textbox', { name: 'Alias for Gateway model' }) as HTMLInputElement;
  try {
    aliasField().focus();
    fireEvent.input(aliasField(), { target: { value: 'My alias draft' } });
    fireEvent.keyDown(aliasField(), { key: 'Enter' });
    rejectSave(new Error('settings storage unavailable'));
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(t('settings.modelPicker.aliasSaveFailed')));
    picker.refresh();
    expect(aliasField().value).toBe('My alias draft');
    picker.dispose();
    container.empty();
    picker = renderProviderModelsSection(container, 'codex', 'Codex', catalog, textEdits);
    expect(aliasField().value).toBe('My alias draft');
    expect(getCodexProviderSettings(settings).modelAliases).toEqual({});
    expect((await axe(container)).violations).toEqual([]);
    aliasField().focus();
    fireEvent.keyDown(aliasField(), { key: 'Enter' });
    await waitFor(() => expect(getCodexProviderSettings(settings).modelAliases['gateway-model']).toBe('My alias draft'));
    picker.refresh();
    expect(aliasField().value).toBe('My alias draft');
    expect(persist).toHaveBeenCalledTimes(2);
  } finally {
    picker.dispose(); await catalog.dispose(); container.remove();
  }
});

it.each(['publisher', 'observer'])('keeps a saved alias and updates the other subscribers after the %s fails', async fault => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  const initialSettings = { providerConfigs: { codex: {
    enabled: true, visibleModels: ['gateway-model'], modelAliases: {},
    discoveredModels: [{
      model: 'gateway-model', displayName: 'Gateway model', description: '',
      supportedReasoningEfforts: [{ value: 'high', description: 'High' }], defaultReasoningEffort: 'high',
    }],
  } } };
  const persist = vi.fn();
  const { host, settingsStorage, notifications } = await createProviderHostFixture({
    settings: initialSettings,
    beforePersist: persist,
    afterPublish() { if (fault === 'publisher') throw new Error('Publish failed'); },
  });
  const catalog = createCodexModels(host.getRuntimeHost('codex'), { refresh: async () => ({ kind: 'skipped', models: [], refreshed: false }) });
  await catalog.refresh();
  if (fault === 'observer') catalog.observe(() => { throw new Error('Observer failed'); });
  const observed: string[] = [];
  catalog.observe(() => observed.push(catalog.getSnapshot().aliases['gateway-model']));
  const textEdits = createSettingsTextEdits();
  const container = document.body.createDiv();
  const picker = renderProviderModelsSection(container, 'codex', 'Codex', catalog, textEdits);
  const field = () => within(container).getByRole<HTMLInputElement>('textbox', { name: 'Alias for Gateway model' });
  try {
    vi.mocked(Notice).mockClear();
    field().focus();
    fireEvent.input(field(), { target: { value: ' Friendly name ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(Notice).toHaveBeenCalled());
    expect(getCodexProviderSettings(await settingsStorage.load()).modelAliases['gateway-model']).toBe('Friendly name');
    expect(observed).toEqual(['Friendly name']);
    expect(notifications).toEqual(['codex']);
    picker.refresh();
    expect(field().value).toBe('Friendly name');
    expect(Notice).toHaveBeenCalledWith(t('settings.modelPicker.refreshFailed'));
    expect(persist).toHaveBeenCalledTimes(1);
  } finally {
    picker.dispose();
    await catalog.dispose();
  }
});

it.each([true, false])('reconciles the current picker after a held alias write (edited again: %s)', async editAgain => {
  globalThis.structuredClone ??= value => deserialize(serialize(value));
  const initialSettings = { providerConfigs: { codex: {
    enabled: true, visibleModels: ['gateway-model'], modelAliases: {},
    discoveredModels: [{
      model: 'gateway-model', displayName: 'Gateway model', description: '',
      supportedReasoningEfforts: [{ value: 'high', description: 'High' }], defaultReasoningEffort: 'high',
    }],
  } } };
  const gate = deferred();
  const started = deferred();
  const persist = vi.fn(() => { started.resolve(); return gate.promise; });
  const { host, settingsStorage } = await createProviderHostFixture({ settings: initialSettings, beforePersist: persist });
  const catalog = createCodexModels(host.getRuntimeHost('codex'), { refresh: async () => ({ kind: 'skipped', models: [], refreshed: false }) });
  await catalog.refresh();
  const textEdits = createSettingsTextEdits();
  const container = document.body.createDiv();
  let picker = renderProviderModelsSection(container, 'codex', 'Codex', catalog, textEdits);
  const field = () => within(container).getByRole<HTMLInputElement>('textbox', { name: 'Alias for Gateway model' });
  try {
    field().focus();
    fireEvent.input(field(), { target: { value: ' First ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await started.promise;
    picker.dispose();
    container.empty();
    picker = renderProviderModelsSection(container, 'codex', 'Codex', catalog, textEdits);
    expect(field().value).toBe(' First ');
    field().focus();
    if (editAgain) fireEvent.input(field(), { target: { value: 'Second' } });
    gate.resolve();
    await waitFor(() => expect(catalog.getSnapshot().aliases['gateway-model']).toBe('First'));
    await waitFor(() => expect(field().value).toBe(editAgain ? 'Second' : 'First'));
    fireEvent.keyDown(field(), { key: 'Escape' });
    await host.mutateSettingsConditionally(() => false);
    expect(field().value).toBe('First');
    expect(getCodexProviderSettings(await settingsStorage.load()).modelAliases['gateway-model']).toBe('First');
    expect(persist).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    picker.dispose();
    await catalog.dispose();
  }
});
