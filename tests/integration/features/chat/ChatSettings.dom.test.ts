/** @vitest-environment jsdom */
import '@/providers';

import { deserialize, serialize } from 'node:v8';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { createClaudianView } from '@test/helpers/features/chat/ClaudianViewHarness';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { createHarness, releaseSideChatHarnesses } from '@test/helpers/features/chat/SideChatDOMHarness';
import { FakeSideSession } from '@test/helpers/features/chat/SideChatSessionHarness';
import { modelCatalogCases } from '@test/helpers/providerModelCatalogs';
import { writeGrokCatalog } from '@test/helpers/providers/grokSettings';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { App, Component, Notice } from 'obsidian';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@/app/settings/defaultSettings';
import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { formatReasoningValueLabel } from '@/core/providers/reasoning';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, ConversationCreateInput, ConversationMutablePatch } from '@/core/types';
import type { ChatFeatureHost, ChatViewHost } from '@/features/chat/ChatFeatureHost';
import { getSessionSettingsSnapshot, updateSessionProviderSettings, updateSessionReasoning } from '@/features/chat/sessions/sessionSettings';
import { activateTab, destroyTab } from '@/features/chat/tabs/TabLifecycle';
import { refreshTabProviderUI } from '@/features/chat/tabs/tabProviderUI';
import { createTabRuntime } from '@/features/chat/tabs/TabRuntimeFactory';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { ChatViewPublisher } from '@/features/chat/workspace/ChatViewPublisher';
import { setLocale, t } from '@/i18n/i18n';
import { getCodexProviderSettings, updateCodexProviderSettings } from '@/providers/codex/settings';
import { updateOpencodeProviderSettings } from '@/providers/opencode/settings';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';
import { ProfileEditor } from '@/shared/profiles/ProfileEditor';

const originalResizeObserver = globalThis.ResizeObserver;
const originalStructuredClone = globalThis.structuredClone;
beforeEach(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.structuredClone = value => deserialize(serialize(value));
});
afterEach(async () => {
  globalThis.ResizeObserver = originalResizeObserver;
  globalThis.structuredClone = originalStructuredClone;
  ProviderWorkspaceRegistry.clear();
  vi.restoreAllMocks();
  await releaseSideChatHarnesses();
});

function createSettings({ id, populate }: typeof modelCatalogCases[number], advertisesHigh = true): ClaudianSettings {
  const settings = JSON.parse(JSON.stringify(DEFAULT_CLAUDIAN_SETTINGS)) as typeof DEFAULT_CLAUDIAN_SETTINGS;
  populate(settings);
  const config = settings.providerConfigs[id]!;
  const levels = advertisesHigh ? ['low', 'medium', 'high'] : ['low', 'medium'];
  if (id === 'claude') (config.discoveredModels as Array<Record<string, unknown>>)[0].supportedEffortLevels = levels;
  if (id === 'codex' && !advertisesHigh) Object.assign((config.discoveredModels as Array<Record<string, unknown>>)[0], {
    supportedReasoningEfforts: levels.map(value => ({ value, description: value })), defaultReasoningEffort: 'medium',
  });
  if (id === 'deepseek') (config.discoveredModels as Array<Record<string, unknown>>)[0].reasoning = levels.map(id => ({ id, name: formatReasoningValueLabel(id) }));
  if (id === 'pi') (config.discoveredModels as Array<Record<string, unknown>>)[0].thinkingLevels = ['off', ...levels];
  if (id === 'opencode') config.thinkingOptionsByModel = {
    'anthropic/selected': [{ value: 'default', label: 'Default' }, ...levels.map(value => ({ value, label: formatReasoningValueLabel(value) }))],
  };
  if (id === 'grok') writeGrokCatalog(settings, {
    defaultModelId: 'selected', fingerprint: 'test', refreshedAt: 10,
    models: [{ rawId: 'selected', displayName: 'Selected label', reasoningMetadataResolved: true,
      defaultReasoningEffort: 'medium', supportsReasoning: true,
      reasoningEfforts: levels.map(value => ({ value, label: formatReasoningValueLabel(value) })) }],
  });
  settings.savedProviderModel = { [id]: 'old-model' };
  settings.savedProviderEffort = { [id]: id === 'opencode' ? 'low' : 'high' };
  if (id === 'opencode') config.preferredThinkingByModel = { 'anthropic/selected': 'high' };
  return settings;
}

async function createChatHarness(settings: ClaudianSettings, id: ProviderId, selected: string) {
  const harness = await createHarness({ settings });
  ProviderWorkspaceRegistry.register(id, { initialize: async () => ({}) });
  const app = new App();
  Object.assign(app.vault.adapter, { basePath: '/vault' });
  Object.assign(app.vault, { on: () => ({}), offref: () => undefined });
  Object.assign(app.workspace, { getActiveFile: () => null });
  const repository = new ConversationRepository({
    providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings, getVaultPath: () => '/vault',
    persistence: new ConversationPersistenceStore(harness.plugin.storage.getAdapter(), harness.plugin.storage.installationKey),
    onConversationDeleted: async () => undefined,
  });
  const tabs: AssembledTabRuntime[] = [];
  const sessions: FakeSideSession[] = [];
  const persist = vi.fn(async () => undefined);
  const views: ChatViewHost[] = [];
  const publisher = new ChatViewPublisher({
    views: { getAllViews: () => views },
    zenMode: { reconcile() {} }, appearance: { reconcile() {} }, inactiveSessions: { request() {} },
    hasLoadedAllSessionMetadata: () => true,
  });
  const settingsCoordinator = new SettingsCoordinator(settings, persist);
  vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockImplementation((_host, providerId = 'claude') => ({
    providerId,
    createSession: config => {
      const session = new FakeSideSession(config);
      Object.defineProperty(session, 'providerId', { value: providerId });
      sessions.push(session);
      return session;
    },
  }));
  const sessionRuntimes = createSessionRuntimePool(() => plugin);
  const plugin: ChatFeatureHost = Object.create(harness.plugin, Object.getOwnPropertyDescriptors({
    sessionRuntimes,
    app, settings,
    refreshModelControls: (id: ProviderId) => publisher.refreshModelSelector(id),
    executionPersistence: {
      registerExecutionBinding: () => undefined,
      releaseExecutionBinding: () => undefined,
      persistExecutionSnapshot: async () => true,
      assertConversationExecutionAuthority: async () => undefined,
      recordConversationActivity: async () => undefined,
    },
    getActiveEnvironmentVariables: () => '',
    getConversationSummary: (id: string) => repository.getSummary(id),
    getConversationMetadata: (id: string) => repository.getMetadataSync(id),
    getConversationById: async (id: string) => {
      const metadata = repository.getMetadataSync(id);
      return metadata && { ...metadata, messages: [...harness.tab.state.messages] };
    },
    getConversationList: () => repository.list(),
    createConversation: (options: ConversationCreateInput) => repository.create(options),
    updateConversation: async (id: string, patch: ConversationMutablePatch) => { await repository.update(id, patch); },
    mutateSettings: settingsCoordinator.mutate.bind(settingsCoordinator),
  })) as ChatFeatureHost;
  const onProviderChanged = vi.fn(async () => {});
  const createTab = async (blank = false, existingId?: string) => {
    const conversation = blank ? undefined : existingId
      ? (await plugin.getConversationById(existingId))!
      : await repository.create({ providerId: id, selectedModel: selected });
    if (conversation && !existingId) {
      conversation.messages = [...harness.tab.state.messages];
      conversation.sessionId = `session-${conversation.id}`;
      await repository.update(conversation.id, { sessionId: conversation.sessionId });
    }
    const tab = await createTabRuntime({
      plugin,
      component: Object.assign(new Component(), { registerDomEvent: () => undefined, registerEvent: () => undefined }) as never,
      containerEl: document.body.appendChild(document.createElement('div')),
      mentionDataProvider: new VaultMentionDataProvider(plugin.app),
      conversation, onProviderChanged, providerId: id, draftModel: selected, getProviderCatalogConfig: () => null, isRuntimeLive: () => true,
    openConversation: async () => {}, startNewConversation: async () => {},
    });
    if (conversation) {
      await tab.session.runtime.model.hydrate();
      tab.state.currentConversationId = conversation.id;
      tab.state.messages = conversation.messages;
    }
    tabs.push(tab);
    return tab;
  };
  const mountView = async (...mounted: AssembledTabRuntime[]) => {
    const view = await createClaudianView({ host: plugin, tabManager: { getAllTabs: () => mounted } });
    views.push(view);
    onTestFinished(() => view.unload());
  };
  return { createTab, tabs, sessions, persist, plugin, repository, onProviderChanged, mountView };
}

function expandModel(tab: AssembledTabRuntime) {
  const ui = within(tab.dom.inputComposerEl);
  if (!ui.queryByRole('dialog', { name: 'Model options' })) {
    fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
  }
  return ui;
}

function reasoningStops(tab: AssembledTabRuntime): string[] {
  const ui = expandModel(tab);
  const slider = ui.getByRole<HTMLInputElement>('slider', { name: 'Thinking' });
  const initial = slider.value;
  const preview = (value: string) => {
    fireEvent.input(slider, { target: { value } });
    return slider.getAttribute('aria-valuetext')!;
  };
  const labels = Array.from({ length: Number(slider.max) + 1 }, (_, index) => preview(String(index)));
  preview(initial);
  if (ui.queryByRole('button', { name: 'Persistent' })) labels.push('∞');
  return labels;
}

function chooseReasoning(tab: AssembledTabRuntime, label: string): void {
  const stops = reasoningStops(tab);
  expect(stops).toContain(label);
  const ui = within(tab.dom.inputComposerEl);
  if (label === '∞') fireEvent.click(ui.getByRole('button', { name: 'Persistent' }));
  else fireEvent.change(ui.getByRole('slider'), { target: { value: String(stops.indexOf(label)) } });
}

async function selectReasoning(tab: AssembledTabRuntime, reasoning: string, label = formatReasoningValueLabel(reasoning)) {
  const ui = within(tab.dom.inputComposerEl);
  chooseReasoning(tab, label);
  await waitFor(() => expect(ui.getByText(label, { selector: '.claudian-thinking-current' })).toBeDefined());
  if (label === '∞') expect(ui.getByRole('button', { name: 'Persistent', pressed: true })).toBeDefined();
  else expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe(label);
  fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
}

async function submitMessage(tab: AssembledTabRuntime, sessions: FakeSideSession[], reasoning: string) {
  const ui = within(tab.dom.inputComposerEl);
  const text = `Send ${tab.state.messages.length} with ${reasoning}`;
  (ui.getByRole('textbox') as HTMLTextAreaElement).value = text;
  const previousRequests = new Set(sessions.flatMap(session => session.requests));
  const pending = tab.controllers.inputController.sendMessage();
  const findSession = () => sessions.find(session => {
    const request = session.requests.at(-1);
    return request && !previousRequests.has(request)
      && request.input.some(part => part.type === 'text' && part.text === text);
  });
  await waitFor(() => expect(findSession()).toBeDefined());
  const session = findSession()!;
  try {
    return session.requests.at(-1)!.configuration;
  } finally {
    session.complete();
    await pending;
  }
}

async function expectSubmission(
  tab: AssembledTabRuntime,
  sessions: FakeSideSession[],
  model: string,
  reasoning: string,
  label = formatReasoningValueLabel(reasoning),
) {
  const ui = within(tab.dom.inputComposerEl);
  expect(ui.getByText(label, { selector: '.claudian-thinking-current' })).toBeDefined();
  expect(await submitMessage(tab, sessions, reasoning)).toMatchObject({ model, reasoning });
  expect(ui.getByText(label, { selector: '.claudian-thinking-current' })).toBeDefined();
}

it.each(modelCatalogCases.flatMap(entry => [true, false].map(advertisesHigh => ({ ...entry, advertisesHigh }))))(
  '$id displays and submits the same settings (native High advertised: $advertisesHigh)', async (entry) => {
    const { id, selected, advertisesHigh } = entry;
    const settings = createSettings(entry, advertisesHigh);
    const { createTab, sessions, tabs } = (await createChatHarness(settings, id, selected));
    try {
      const tab = await createTab();
      const initial = advertisesHigh ? 'high' : 'medium';
      expect(getChatSettingsSnapshot(settings, id, selected).reasoning).toBe(initial);
      expect(settings).not.toHaveProperty('reasoning');
      const permissionButton = within(tab.dom.inputComposerEl).queryByRole('button', { name: /^Permission mode:/ });
      expect(permissionButton !== null).toBe(id !== 'pi');
      for (const reasoning of [initial, 'low']) {
        if (reasoning !== initial) await selectReasoning(tab, reasoning);
        await expectSubmission(tab, sessions, getChatSettingsSnapshot(settings, id, selected).model, reasoning);
        expect(settings).not.toHaveProperty('reasoning');
      }
    } finally {
      for (const tab of tabs) await destroyTab(tab);
    }
  },
);

it.each(['en', 'zh-CN'] as const)('defaults Codex to automatic review and persists and submits each permission selection in %s', async locale => {
  setLocale('en');
  // Mode names stay English in every locale; the surrounding copy follows it.
  const labels = ProviderRegistry.getChatUIConfig('codex').getPermissionModeOptions!({})!.map(option => option.label);
  const englishAutoReview = t('chat.permissionMode.current', { mode: labels[0] });
  const entry = modelCatalogCases.find(({ id }) => id === 'codex')!;
  const settings = createSettings(entry);
  const savedMode = settings.savedProviderPermissionMode.codex;
  const initialPermissionMode = settings.permissionMode;
  const { createTab, sessions, tabs } = (await createChatHarness(settings, entry.id, entry.selected));
  try {
    setLocale(locale);
    const buttonName = (label: string) => t('chat.permissionMode.current', { mode: label });
    expect(buttonName(labels[0]) !== englishAutoReview).toBe(locale !== 'en');
    const tab = await createTab();
    const ui = within(tab.dom.inputComposerEl);
    let currentLabel = labels[0];
    expect(ui.getByRole('button', { name: buttonName(currentLabel) })).toBeDefined();
    for (const [label, mode] of [
      [labels[1], 'normal'], [labels[2], 'yolo'], [labels[0], 'auto-review'],
    ]) {
      fireEvent.click(ui.getByRole('button', { name: buttonName(currentLabel) }));
      fireEvent.click(ui.getByRole('menuitemradio', { name: new RegExp(`^${label}`) }));
      await waitFor(() => expect(ui.getByRole('button', { name: buttonName(label) })).toBeDefined());
      expect(settings.savedProviderPermissionMode.codex).toBe(savedMode);
      currentLabel = label;
      await expectSubmission(tab, sessions, getChatSettingsSnapshot(settings, entry.id, entry.selected).model, 'high');
      expect(sessions.at(-1)?.requests.at(-1)?.configuration.permissionMode).toBe(mode);
    }
    const reopened = await createTab();
    expect(within(reopened.dom.inputComposerEl).getByRole('button', { name: buttonName(labels[0]) })).toBeDefined();
    expect(settings.permissionMode).toBe(initialPermissionMode);
  } finally {
    setLocale('en');
    for (const tab of tabs) await destroyTab(tab);
  }
});

it.each(['claude', 'codex', 'grok'] as const)('shows and submits the %s fail-closed mode for an unknown session permission', async id => {
  const entry = modelCatalogCases.find(candidate => candidate.id === id)!;
  const { createTab, sessions, tabs, plugin } = (await createChatHarness(createSettings(entry), id, entry.selected));
  try {
    const tab = await createTab();
    const { fallbackValue } = ProviderRegistry.getModelPolicy(id).permissionModes!;
    const options = ProviderRegistry.getChatUIConfig(id).getPermissionModeOptions!({})!;
    // The first option differs from the fallback, so showing it would not fail closed.
    expect(options[0].value).not.toBe(fallbackValue);
    const fallback = options.find(option => option.value === fallbackValue)!;
    await updateSessionProviderSettings(tab.session.runtime, plugin, { selectedPermissionMode: 'retired-mode' });
    refreshTabProviderUI(tab);
    expect(within(tab.dom.inputComposerEl).getByRole('button', {
      name: t('chat.permissionMode.current', { mode: fallback.label }),
    })).toBeDefined();
    await expectSubmission(tab, sessions, getChatSettingsSnapshot(plugin.settings, id, entry.selected).model, 'high');
    expect(sessions.at(-1)?.requests.at(-1)?.configuration.permissionMode).toBe(fallbackValue);
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('keeps permission and service tier independent across sessions and parent model eviction', async () => {
  const entry = modelCatalogCases.find(({ id }) => id === 'codex')!;
  const { createTab, sessions, tabs, plugin } = (await createChatHarness(createSettings(entry), entry.id, entry.selected));
  const saved = structuredClone(plugin.settings);
  try {
    const first = await createTab();
    const second = await createTab();
    await updateSessionProviderSettings(first.session.runtime, plugin, { selectedPermissionMode: 'yolo', selectedServiceTier: 'fast' });
    const model = getChatSettingsSnapshot(plugin.settings, entry.id, entry.selected).model;
    await expectSubmission(second, sessions, model, 'high');
    expect(sessions.at(-1)?.requests.at(-1)?.configuration).toMatchObject({ permissionMode: 'auto-review', serviceTier: 'default' });
    // An unrelated change commits only itself; the second session's own selections stay local.
    await updateSessionReasoning(second.session.runtime, plugin, 'low');
    expect(plugin.settings).toMatchObject({
      savedProviderEffort: saved.savedProviderEffort, savedProviderPermissionMode: saved.savedProviderPermissionMode, savedProviderServiceTier: { codex: 'fast' },
    });
    refreshTabProviderUI(second);
    await expectSubmission(second, sessions, model, 'low');
    expect(sessions.at(-1)?.requests.at(-1)?.configuration).toMatchObject({ permissionMode: 'auto-review', serviceTier: 'default' });
    const identity = first.conversationId!;
    const runtime = first.session.runtime;
    await first.session.runtime.model.hydrate();
    await destroyTab(first);
    await waitFor(() => expect(runtime.peekModel).toBeNull());
    const reopened = await createTab(false, identity);
    expect(reopened.session.runtime).toBe(runtime);
    await expectSubmission(reopened, sessions, model, 'high');
    expect(sessions.at(-1)?.requests.at(-1)?.configuration).toMatchObject({ permissionMode: 'yolo', serviceTier: 'fast' });
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('displays and submits High for a saved OpenCode Default preference', async () => {
  const entry = modelCatalogCases.find(({ id }) => id === 'opencode')!;
  const settings = createSettings(entry);
  settings.savedProviderEffort.opencode = 'default';
  settings.providerConfigs.opencode!.preferredThinkingByModel = { 'anthropic/selected': 'default' };
  const { createTab, sessions, tabs } = (await createChatHarness(settings, entry.id, entry.selected));
  try {
    const tab = await createTab();
    expect(reasoningStops(tab)).not.toContain('Default');
    await expectSubmission(tab, sessions, entry.selected, 'high');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it.each([
  { name: 'Off-only without a saved preference', efforts: ['off'], saved: undefined, expected: 'off', stops: null },
  { name: 'Off-only with a stale saved High', efforts: ['off'], saved: 'high', expected: 'off', stops: null },
  { name: 'Off and High', efforts: ['off', 'high'], saved: undefined, expected: 'high', stops: ['Off', 'High'] },
])('DeepSeek displays and submits supported reasoning for $name', async ({ efforts, saved, expected, stops }) => {
  const entry = modelCatalogCases.find(({ id }) => id === 'deepseek')!;
  const settings = createSettings(entry);
  const config = settings.providerConfigs.deepseek!;
  (config.discoveredModels as Array<Record<string, unknown>>)[0].reasoning = efforts.map(id => ({ id, name: formatReasoningValueLabel(id) }));
  if (saved) config.preferredReasoningByModel = { [entry.selected]: saved };
  else delete settings.savedProviderEffort.deepseek;
  const { createTab, sessions, tabs } = (await createChatHarness(settings, entry.id, entry.selected));
  try {
    const tab = await createTab();
    const ui = within(tab.dom.inputComposerEl);
    const modelButton = ui.getByRole('button', { name: /^Model: Selected label/ });
    const shown = expandModel(tab).queryByRole('slider') ? reasoningStops(tab) : null;
    expect(shown).toEqual(stops);
    expect(modelButton.getAttribute('aria-label')).toBe(`Model: Selected label${stops ? `, effort ${formatReasoningValueLabel(expected)}` : ''}`);
    const text = `Send with ${efforts.join(' and ')}`;
    (ui.getByRole('textbox') as HTMLTextAreaElement).value = text;
    const pending = tab.controllers.inputController.sendMessage();
    const findSession = () => sessions.find(session => session.requests.at(-1)?.input.some(part => part.type === 'text' && part.text === text));
    await waitFor(() => expect(findSession()).toBeDefined());
    const session = findSession()!;
    try {
      expect(session.requests.at(-1)?.configuration).toMatchObject({ model: entry.selected, reasoning: expected });
    } finally {
      session.complete();
      await pending;
    }
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it.each(modelCatalogCases)('$id keeps displayed and submitted reasoning independent across tabs', async (entry) => {
  const { id, selected } = entry;
  const settings = createSettings(entry);
  const { createTab, sessions, tabs } = (await createChatHarness(settings, id, selected));
  const model = getChatSettingsSnapshot(settings, id, selected).model;
  const otherReasoning = id === 'codex' ? 'medium' : 'low';
  try {
    const tabA = await createTab();
    const tabB = await createTab();
    await selectReasoning(tabA, 'high');
    await selectReasoning(tabB, otherReasoning);
    expect(within(tabA.dom.inputComposerEl).getByText('High', { selector: '.claudian-thinking-current' })).toBeDefined();
    await expectSubmission(tabA, sessions, model, 'high');
    await expectSubmission(tabB, sessions, model, otherReasoning);
    const tabC = await createTab();
    await expectSubmission(tabC, sessions, model, 'high');
    await selectReasoning(tabA, 'high');
    // Ordinary refreshes must not replace a tab's selection with the future-tab seed.
    refreshTabProviderUI(tabB);
    refreshTabProviderUI(tabC);
    await expectSubmission(tabA, sessions, model, 'high');
    await expectSubmission(tabB, sessions, model, otherReasoning);
    await expectSubmission(tabC, sessions, model, 'high');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

function createTwoModelHarness() {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'codex')!;
  const settings = createSettings(entry);
  const catalog = getCodexProviderSettings(settings).discoveredModels;
  updateCodexProviderSettings(settings, {
    visibleModels: [entry.selected, 'gpt-alternate'],
    discoveredModels: [catalog[0], { ...catalog[0], model: 'gpt-alternate', displayName: 'Alternate' }],
  });
  return createChatHarness(settings, entry.id, entry.selected);
}

it('keeps the latest model choice when the previous conversation write is pending', async () => {
  const { createTab, tabs, plugin } = await createTwoModelHarness();
  const gate = deferred();
  const write = plugin.updateConversation.bind(plugin);
  const update = vi.spyOn(plugin, 'updateConversation').mockImplementation(async (...args) => {
    await gate.promise;
    await write(...args);
  });
  try {
    const tab = await createTab();
    const ui = expandModel(tab);
    fireEvent.click(ui.getByRole('button', { name: 'Change model (GPT-5.5)' }));
    fireEvent.click(ui.getByRole('option', { name: 'Alternate' }));
    expect(update).toHaveBeenCalledWith(tab.conversationId, { selectedModel: 'openai-codex/gpt-alternate' });
    fireEvent.click(ui.getByRole('option', { name: 'GPT-5.5', selected: true }));
    gate.resolve();
    await Promise.all(update.mock.results.map(result => result.value));
    expect(plugin.getConversationSummary(tab.conversationId!)?.selectedModel).toBe('openai-codex/gpt-5.5');
    expect(ui.getByRole('button', { name: 'Change model (GPT-5.5)' })).toBe(document.activeElement);
  } finally {
    gate.resolve();
    for (const tab of tabs) await destroyTab(tab);
  }
});

async function selectModel(tab: AssembledTabRuntime, label: string) {
  const ui = expandModel(tab);
  fireEvent.click(ui.getByRole('button', { name: /^Change model/ }));
  fireEvent.click(ui.getByRole('option', { name: label }));
  await ui.findByRole('button', { name: `Change model (${label})` });
  return ui;
}

it('uses the saved effort on each model switch, including a return to an earlier model', async () => {
  const { createTab, sessions, tabs } = await createTwoModelHarness();
  try {
    const tab = await createTab();
    await selectReasoning(tab, 'low');
    const ui = await selectModel(tab, 'Alternate');
    expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe('Low');
    await expectSubmission(tab, sessions, 'openai-codex/gpt-alternate', 'low');
    await selectReasoning(tab, 'high');
    await expectSubmission(tab, sessions, 'openai-codex/gpt-alternate', 'high');
    await selectModel(tab, 'GPT-5.5');
    expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe('High');
    await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', 'high');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('keeps the displayed SDK report across model selection until the new model reports a window', async () => {
  const { createTab, tabs } = await createTwoModelHarness();
  try {
    const tab = await createTab();
    const ui = within(tab.dom.inputComposerEl);
    const report = async (model: string, contextTokens: number, contextWindow: number) => {
      await tab.controllers.streamController.handleStreamChunk({ type: 'usage', usage: {
        model, contextTokens, contextWindow, inputTokens: contextTokens,
        cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
        percentage: contextWindow ? Math.round(contextTokens / contextWindow * 100) : 0,
      } }, tab.state.messages[0]);
    };
    await report('gpt-5.5', 100_000, 1_000_000);
    const meter = ui.getByRole('button', { name: 'Context usage: 10% · 100k / 1000k' });
    const expectShown = (context: string) => {
      expect(ui.getByRole('button', { name: `Context usage: ${context}` })).toBe(meter);
      expect(meter.parentElement!.classList.contains('claudian-hidden')).toBe(false);
    };
    await selectModel(tab, 'Alternate');
    expectShown('10% · 100k / 1000k');
    await report('gpt-alternate', 50_000, 0);
    expectShown('10% · 100k / 1000k');
    await report('gpt-alternate', 50_000, 200_000);
    expectShown('25% · 50k / 200k');
    await selectModel(tab, 'GPT-5.5');
    expectShown('25% · 50k / 200k');
    expect((await axe(meter)).violations).toEqual([]);
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('keeps the previous tab effort and future-tab seed when saving a selection fails', async () => {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'codex')!;
  const settings = createSettings(entry);
  const { createTab, sessions, tabs, plugin } = (await createChatHarness(settings, entry.id, entry.selected));
  try {
    const tab = await createTab();
    await selectReasoning(tab, 'medium');
    vi.spyOn(plugin, 'updateConversation').mockRejectedValueOnce(new Error('disk full'));
    chooseReasoning(tab, 'High');
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('Failed to change effort level'));
    refreshTabProviderUI(tab);
    await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', 'medium');
    await expectSubmission(await createTab(), sessions, 'openai-codex/gpt-5.5', 'high');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

function createPersistentHarness() {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'codex')!;
  const settings = createSettings(entry);
  const [model] = getCodexProviderSettings(settings).discoveredModels;
  updateCodexProviderSettings(settings, { discoveredModels: [{
    ...model,
    supportedReasoningEfforts: [
      ...model.supportedReasoningEfforts,
      { value: 'ultra', description: '' },
      { value: 'persistent', description: '' },
    ],
  }] });
  return createChatHarness(settings, entry.id, entry.selected);
}

it('remembers separate Persistent return levels for main and side chat on the same model', async () => {
  const { createTab, tabs, sessions } = await createPersistentHarness();
  vi.spyOn(ProviderRegistry.getConversationHistoryService('codex'), 'buildForkProviderState')
    .mockImplementation(async (sessionId, resumeAt) => ({ forkSource: { sessionId, resumeAt } }));
  try {
    const tab = await createTab();
    const side = tab.controllers.sideChatController;
    const started = side.handleCommandSubmission('Explore settings', []);
    await waitFor(() => expect(sessions[0]?.requests).toHaveLength(1));
    sessions[0].establishChild('child-session');
    sessions[0].complete();
    await started;
    side.collapse();
    await selectReasoning(tab, 'low');
    await selectReasoning(tab, 'persistent', '∞');
    side.expand();
    await selectReasoning(tab, 'medium');
    await selectReasoning(tab, 'persistent', '∞');
    side.collapse();
    const ui = expandModel(tab);
    fireEvent.click(ui.getByRole('button', { name: 'Persistent', pressed: true }));
    await waitFor(() => expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe('Low'));
    side.expand();
    fireEvent.click(ui.getByRole('button', { name: 'Persistent', pressed: true }));
    expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe('Medium');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('retains the Persistent return level when the conversation gets a new toolbar', async () => {
  const { createTab, tabs } = await createPersistentHarness();
  try {
    const first = await createTab();
    await selectReasoning(first, 'medium');
    await selectReasoning(first, 'persistent', '∞');
    const id = first.conversationId!;
    await destroyTab(first);
    const reopened = await createTab(false, id);
    const ui = expandModel(reopened);
    fireEvent.click(ui.getByRole('button', { name: 'Persistent', pressed: true }));
    await waitFor(() => expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe('Medium'));
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('restores the previous slider level after Persistent and submits it with the Fast switch', async () => {
  const { createTab, sessions, tabs } = await createPersistentHarness();
  try {
    const tab = await createTab();
    await selectReasoning(tab, 'medium');
    await selectReasoning(tab, 'persistent', '∞');
    const ui = expandModel(tab);
    expect(ui.getByRole<HTMLInputElement>('slider').max).toBe('4');
    fireEvent.click(ui.getByRole('button', { name: 'Persistent' }));
    await waitFor(() => expect(ui.getByRole('button', { name: /Model: .*effort Medium/ })).toBeDefined());
    fireEvent.click(ui.getByRole('switch', { name: 'Fast' }));
    await waitFor(() => expect(ui.getByRole('switch', { checked: true })).toBeDefined());
    await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', 'medium');
    expect(sessions.at(-1)?.requests.at(-1)?.configuration.serviceTier).toBe('priority');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it.each([
  ['ultra', 'Ultra'],
  ['persistent', '∞'],
])('displays and submits Codex %s until the model stops advertising it', async (effort, label) => {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'codex')!;
  const settings = createSettings(entry);
  const catalog = getCodexProviderSettings(settings).discoveredModels;
  updateCodexProviderSettings(settings, {
    discoveredModels: [{
      ...catalog[0],
      supportedReasoningEfforts: [...catalog[0].supportedReasoningEfforts, { value: effort, description: '' }],
    }],
  });
  const { createTab, sessions, tabs } = (await createChatHarness(settings, entry.id, entry.selected));
  try {
    const tab = await createTab();
    await selectReasoning(tab, effort, label);
    const ui = within(tab.dom.inputComposerEl);
    const name = formatReasoningValueLabel(effort);
    const button = ui.getByRole('button', { name: new RegExp(`effort ${name}`) });
    expandModel(tab);
    expect((await axe(ui.getByRole('dialog', { name: 'Model options' }))).violations).toEqual([]);
    fireEvent.click(button);
    await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', effort, label);
    const peer = await createTab();
    await selectReasoning(peer, 'medium');
    updateCodexProviderSettings(settings, { discoveredModels: catalog });
    refreshTabProviderUI(tab);
    expect(reasoningStops(tab)).not.toContain(label);
    // Losing a supported choice uses the model default, not another tab's saved effort.
    await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', 'high');
    await expectSubmission(peer, sessions, 'openai-codex/gpt-5.5', 'medium');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it.each([true, false])('seeds tabs from committed reasoning while a save is pending (succeeds: %s)', async (succeeds) => {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'codex')!;
  const settings = createSettings(entry);
  const { createTab, sessions, tabs, plugin } = (await createChatHarness(settings, entry.id, entry.selected));
  let resolveSave!: (value: undefined) => void;
  let rejectSave!: (error: Error) => void;
  const save = new Promise<undefined>((resolve, reject) => {
    resolveSave = resolve;
    rejectSave = reject;
  });
  const update = plugin.updateConversation.bind(plugin);
  const mutate = vi.spyOn(plugin, 'updateConversation');
  const saveError = new Error('disk full');
  try {
    const source = await createTab();
    mutate.mockImplementationOnce(async (...args) => { await save; return update(...args); });
    chooseReasoning(source, 'Medium');
    await waitFor(() => expect(mutate).toHaveBeenCalled());

    const duringSave = await createTab();
    await expectSubmission(duringSave, sessions, 'openai-codex/gpt-5.5', 'high');
    if (succeeds) {
      resolveSave(undefined);
    } else {
      rejectSave(saveError);
    }
    const result = await Promise.allSettled([mutate.mock.results[0].value]);
    expect(result).toEqual([succeeds
      ? { status: 'fulfilled', value: undefined }
      : { status: 'rejected', reason: saveError }]);
    refreshTabProviderUI(duringSave);
    await expectSubmission(duringSave, sessions, 'openai-codex/gpt-5.5', 'high');
    await expectSubmission(await createTab(), sessions, 'openai-codex/gpt-5.5', 'high');
  } finally {
    resolveSave(undefined);
    await mutate.mock.results[0]?.value.catch(() => undefined);
    for (const tab of tabs) await destroyTab(tab);
  }
});

test.each(['provider switch', 'switch back', 'closing'] as const)('draft toolbar changes stay local (%s)', async transition => {
  const entry = modelCatalogCases.find(entry => entry.id === 'claude')!;
  const settings = createSettings(entry);
  const { plugin, createTab } = (await createChatHarness(settings, entry.id, entry.selected));
  const tab = await createTab(true);
  tab.session.selectDraft(entry.id, entry.selected);
  try {
    let release!: () => void;
    const blocker = plugin.mutateSettings(() => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    const beforeMode = getSessionSettingsSnapshot(tab.session.runtime, plugin).permissionMode;
    const before = structuredClone(settings);
    const nextMode = beforeMode === 'yolo' ? 'manual' : 'yolo';
    const pending = updateSessionProviderSettings(tab.session.runtime, plugin, { selectedPermissionMode: nextMode });
    if (transition === 'closing') tab.session.beginClose();
    else {
      tab.session.selectDraft('codex', 'openai-codex/gpt-5.5');
      if (transition === 'switch back') tab.session.selectDraft(entry.id, entry.selected);
    }
    release();
    await Promise.all([blocker, pending]);
    if (transition === 'provider switch') tab.session.selectDraft(entry.id, entry.selected);
    expect(getSessionSettingsSnapshot(tab.session.runtime, plugin).permissionMode).toBe(nextMode);
    expect(settings).toEqual(before);
  } finally { await destroyTab(tab); }
});

it('promotes the draft choices even when another tab has since changed the defaults', async () => {
  const { createTab, sessions, tabs, plugin } = await createTwoModelHarness();
  try {
    const draft = await createTab(true);
    const other = await createTab();
    await updateSessionReasoning(draft.session.runtime, plugin, 'low');
    await updateSessionProviderSettings(draft.session.runtime, plugin, { selectedPermissionMode: 'normal', selectedServiceTier: 'priority' });
    await updateSessionReasoning(other.session.runtime, plugin, 'high');
    await updateSessionProviderSettings(other.session.runtime, plugin, { selectedPermissionMode: 'yolo', selectedServiceTier: 'default' });
    refreshTabProviderUI(draft);
    await expectSubmission(draft, sessions, 'openai-codex/gpt-5.5', 'low');
    expect(plugin.getConversationSummary(draft.conversationId!)).toMatchObject({
      selectedReasoning: 'low', selectedPermissionMode: 'normal', selectedServiceTier: 'priority',
    });
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it.each(['claude', 'codex'])('applies a draft %s mode only if the promoted draft still uses that provider', async provider => {
  const entry = modelCatalogCases.find(candidate => candidate.id === provider)!;
  const settings = createSettings(entry);
  if (provider === 'claude') modelCatalogCases.find(candidate => candidate.id === 'codex')!.populate(settings);
  settings.savedProviderPermissionMode = { claude: 'manual', codex: provider === 'claude' ? 'normal' : 'yolo' };
  const { createTab, sessions, tabs, plugin } = await createChatHarness(settings, entry.id, entry.selected);
  if (provider === 'claude') ProviderWorkspaceRegistry.register('codex', { initialize: async () => ({}) });
  try {
    const draft = await createTab(true);
    const runtime = draft.session.runtime;
    const mode = provider === 'claude' ? 'yolo' : 'normal';
    await updateSessionProviderSettings(runtime, plugin, { selectedPermissionMode: mode });
    if (provider === 'claude') {
      draft.session.selectDraft('codex', 'openai-codex/gpt-5.5');
      refreshTabProviderUI(draft);
    }
    await expectSubmission(draft, sessions, 'openai-codex/gpt-5.5', 'high');
    expect(runtime.conversationId).not.toBeNull();
    expect(settings.savedProviderPermissionMode[provider]).not.toBe(mode);
    expect(plugin.getConversationSummary(runtime.conversationId!)?.selectedPermissionMode).toBe('normal');
    await expectSubmission(draft, sessions, 'openai-codex/gpt-5.5', 'high');
    expect(sessions.at(-1)?.requests.at(-1)?.configuration.permissionMode).toBe('normal');
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it.each(['draft', 'started'])('keeps the new model’s effort when a previous save finishes in a %s session', async kind => {
  const { createTab, tabs, plugin, persist } = await createTwoModelHarness();
  const saving = deferred();
  const release = deferred();
  try {
    const tab = await createTab(kind === 'draft');
    const runtime = tab.session.runtime;
    await updateSessionProviderSettings(runtime, plugin, { selectedPermissionMode: 'yolo', selectedServiceTier: 'default' });
    persist.mockImplementationOnce(async () => {
      saving.resolve();
      await release.promise;
    });
    const changing = updateSessionProviderSettings(runtime, plugin, {
      selectedReasoning: 'low', selectedPermissionMode: 'normal', selectedServiceTier: 'priority',
    });
    await saving.promise;
    const model = 'openai-codex/gpt-alternate';
    if (runtime.conversationId) await plugin.updateConversation(runtime.conversationId, { selectedModel: model });
    else tab.session.selectDraft('codex', model);
    expect(getSessionSettingsSnapshot(runtime, plugin)).toMatchObject({
      model, reasoning: 'high', permissionMode: 'yolo', serviceTier: 'default',
    });
    release.resolve();
    await changing;
    expect(plugin.settings.savedProviderEffort.codex).not.toBe('low');
    expect(getSessionSettingsSnapshot(runtime, plugin)).toMatchObject({
      model, reasoning: 'high', permissionMode: 'normal', serviceTier: 'priority',
    });
  } finally {
    release.resolve();
    for (const tab of tabs) await destroyTab(tab);
  }
});

function scanLegacyConversation(repository: ConversationRepository, providerId: ProviderId, selectedModel: string) {
  const time = testDate().getTime();
  repository.beginMetadataScan().publishBatch([{
    source: 'device', needsMigration: false,
    metadata: { id: 'legacy', providerId, title: 'Legacy', createdAt: time, lastActivityAt: time, selectedModel },
  }]);
}

it.each(['opencode', 'deepseek'])('refreshes a legacy %s tab when only the model-specific effort changes', async id => {
  const entry = modelCatalogCases.find(candidate => candidate.id === id)!;
  const settings = createSettings(entry);
  settings.savedProviderEffort[id] = 'low';
  if (id === 'deepseek') settings.providerConfigs[id]!.preferredReasoningByModel = { [entry.selected]: 'high' };
  const { createTab, tabs, repository, plugin, mountView } = await createChatHarness(settings, entry.id, entry.selected);
  scanLegacyConversation(repository, entry.id, entry.selected);
  try {
    const other = await createTab();
    const tab = await createTab(false, 'legacy');
    await mountView(other, tab);
    const ui = within(tab.dom.inputComposerEl);
    expect(ui.getByRole('button', { name: /Model: .*effort High/ })).toBeDefined();
    await updateSessionReasoning(other.session.runtime, plugin, 'low');
    expect(ui.getByRole('button', { name: /Model: .*effort High/ })).toBeDefined();
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('keeps a started chat on the dragged effort while its session is still being saved', async () => {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'claude')!;
  const { createTab, tabs, plugin, mountView } = await createChatHarness(createSettings(entry), entry.id, entry.selected);
  const save = plugin.updateConversation.bind(plugin);
  const started = deferred();
  const release = deferred();
  try {
    const tab = await createTab();
    await mountView(tab);
    const slider = expandModel(tab).getByRole<HTMLInputElement>('slider');
    const shown = () => slider.getAttribute('aria-valuetext');
    expect(shown()).not.toBe('Low');
    plugin.updateConversation = async (...args) => { started.resolve(); await release.promise; return save(...args); };
    // A drag previews through input events before change commits it.
    fireEvent.input(slider, { target: { value: '0' } });
    fireEvent.change(slider);
    await started.promise;
    expect(shown()).toBe('Low');
    release.resolve();
    await waitFor(() => expect(getSessionSettingsSnapshot(tab.session.runtime, plugin).reasoning).toBe('low'));
    expect(shown()).toBe('Low');
  } finally {
    release.resolve();
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('shows live defaults across views until the first turn saves them for a legacy conversation', async () => {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'codex')!;
  const settings = createSettings(entry);
  settings.savedProviderPermissionMode.codex = 'yolo';
  const { createTab, tabs, sessions, repository, plugin, mountView } = await createChatHarness(settings, entry.id, entry.selected);
  const model = 'openai-codex/gpt-5.5';
  scanLegacyConversation(repository, entry.id, model);
  try {
    await plugin.mutateSettings(draft => { draft.savedProviderPermissionMode.codex = 'normal'; });
    const other = await createTab();
    const tab = await createTab(false, 'legacy');
    await mountView(other);
    await mountView(tab);
    const ui = within(tab.dom.inputComposerEl);
    expect(ui.getByRole('button', { name: 'Permission mode: Ask for approval' })).toBeDefined();
    const source = within(other.dom.inputComposerEl);
    fireEvent.click(source.getByRole('button', { name: 'Permission mode: Ask for approval' }));
    fireEvent.click(source.getByRole('menuitemradio', { name: /^Full access/ }));
    await source.findByRole('button', { name: 'Permission mode: Full access' });
    expect((await axe(ui.getByRole('button', { name: 'Permission mode: Ask for approval' }))).violations).toEqual([]);
    await updateSessionProviderSettings(other.session.runtime, plugin, { selectedReasoning: 'low' });
    expect(ui.getByRole('button', { name: /Model: .*effort High/ })).toBeDefined();
    await updateSessionProviderSettings(other.session.runtime, plugin, { selectedServiceTier: 'priority' });
    expect(ui.getByRole('button', { name: /Model: .*effort High, fast mode on/ })).toBeDefined();
    await expectSubmission(tab, sessions, model, 'high');
    expect(sessions.at(-1)?.requests.at(-1)?.configuration).toMatchObject({ permissionMode: 'normal', serviceTier: 'priority' });
    await updateSessionProviderSettings(other.session.runtime, plugin, {
      selectedPermissionMode: 'normal', selectedReasoning: 'high', selectedServiceTier: 'default',
    });
    expect(ui.getByRole('button', { name: 'Permission mode: Ask for approval' })).toBeDefined();
    expect(ui.getByRole('button', { name: /Model: .*effort High, fast mode on/ })).toBeDefined();
    expect(repository.getSummary('legacy')).toMatchObject({
      selectedPermissionMode: 'normal', selectedReasoning: 'high', selectedServiceTier: 'priority',
    });
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

async function createProfileHarness() {
  const codex = modelCatalogCases.find(entry => entry.id === 'codex')!;
  const settings = createSettings(codex);
  modelCatalogCases.find(entry => entry.id === 'claude')!.populate(settings);
  const harness = await createChatHarness(settings, 'claude', 'sonnet');
  ProviderWorkspaceRegistry.register('codex', { initialize: async () => ({}) });
  const saveWriter = () => harness.plugin.profiles.save({
    name: 'Writer', description: '', prompt: 'Write clearly.', providerId: 'codex', model: codex.selected,
    reasoning: 'low', permissionMode: 'normal',
  });
  return { ...harness, settings, saveWriter };
}

it('submits and locks the complete profile while its provider is still starting', async () => {
  const { createTab, tabs, plugin, onProviderChanged, sessions, saveWriter } = await createProfileHarness();
  const startup = deferred();
  try {
    const writer = await saveWriter();
    const tab = await createTab(true);
    activateTab(tab);
    onProviderChanged.mockReturnValueOnce(startup.promise);
    const ui = expandModel(tab);
    const { runtime } = tab.session;
    const published: (string | undefined)[] = [];
    const unsubscribe = runtime.subscribe(() => {
      if (runtime.providerId === 'codex') published.push(runtime.model.conversationController.context.profileId);
    });
    fireEvent.click(ui.getByRole('option', { name: /^Writer/ }));
    unsubscribe();
    expect(onProviderChanged).toHaveBeenCalledOnce();
    expect(published[0]).toBe(writer.id);
    const config = await submitMessage(tab, sessions, 'low');
    expect(config).toMatchObject({ model: 'openai-codex/gpt-5.5', reasoning: 'low', permissionMode: 'normal' });
    expect(config.systemInstructions.instructions).toContain(writer.prompt);
    expect(plugin.getConversationSummary(tab.conversationId!)).toMatchObject({
      providerId: 'codex', profileId: writer.id, selectedModel: 'openai-codex/gpt-5.5',
      selectedReasoning: 'low', selectedPermissionMode: 'normal',
    });
  } finally {
    startup.resolve();
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('applies the second pick during shared startup and restores the previous profile and choices on failure', async () => {
  const { createTab, tabs, plugin, onProviderChanged, saveWriter } = await createProfileHarness();
  const startup = deferred();
  try {
    const writer = await saveWriter();
    const tab = await createTab(true);
    activateTab(tab);
    await plugin.profiles.save({ ...writer, id: undefined, name: 'Reviewer', permissionMode: 'yolo', reasoning: 'medium' });
    const editor = await plugin.profiles.save({
      ...writer, id: undefined, name: 'Editor', providerId: 'claude', model: 'sonnet', permissionMode: 'manual',
    });
    const ui = expandModel(tab);
    fireEvent.click(ui.getByRole('option', { name: /^Writer/ }));
    await ui.findByRole('option', { name: /^Writer/, selected: true });
    fireEvent.click(ui.getByRole('option', { name: /^Editor/ }));
    await ui.findByRole('option', { name: /^Editor/, selected: true });
    onProviderChanged.mockClear().mockReturnValueOnce(startup.promise);
    fireEvent.click(ui.getByRole('option', { name: /^Writer/ }));
    // The checkmark moves optimistically. Start the second pick during actual provider startup.
    await waitFor(() => expect(onProviderChanged).toHaveBeenCalledOnce());
    fireEvent.click(ui.getByRole('option', { name: /^Reviewer/ }));
    expect(onProviderChanged).toHaveBeenCalledOnce();
    expect(ui.getByRole('option', { name: /^Reviewer/, selected: true })).toBeDefined();
    expect(getSessionSettingsSnapshot(tab.session.runtime, plugin)).toMatchObject({
      model: 'openai-codex/gpt-5.5', reasoning: 'medium', permissionMode: 'yolo',
    });
    startup.reject(new Error('Provider initialization failed'));
    await waitFor(() => expect(tab.providerId).toBe('claude'));
    expect(tab.controllers.conversationController.context.profileId).toBe(editor.id);
    expect(ui.getByRole('button', { name: 'Permission mode: Manual' })).toBeDefined();
    tab.session.selectDraft('codex', 'openai-codex/gpt-5.5');
    expect(getSessionSettingsSnapshot(tab.session.runtime, plugin)).toMatchObject({
      reasoning: 'low', permissionMode: 'normal',
    });
  } finally {
    startup.resolve();
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('distinguishes upstreams in profile details and editor options without repeating an existing group', async () => {
  const entry = modelCatalogCases.find(entry => entry.id === 'opencode')!;
  const settings = createSettings(entry);
  const discoveredModels = [
    { rawId: 'anthropic/sonnet', label: 'Anthropic/Sonnet' },
    { rawId: 'openrouter/sonnet', label: 'OpenRouter/Sonnet' },
    { rawId: 'openai/mini', label: 'OpenAI/OpenAI Mini' },
  ];
  updateOpencodeProviderSettings(settings, { discoveredModels, visibleModels: discoveredModels.map(model => model.rawId) });
  const { createTab, tabs, plugin } = await createChatHarness(settings, entry.id, 'opencode:anthropic/sonnet');
  try {
    const tab = await createTab(true);
    activateTab(tab);
    for (const { rawId } of discoveredModels) {
      await plugin.profiles.save({
        name: rawId, description: '', prompt: '', providerId: entry.id, model: `opencode:${rawId}`,
        reasoning: null, permissionMode: 'normal',
      });
    }
    const ui = expandModel(tab);
    expect(ui.getByRole('option', { name: 'anthropic/sonnet, Anthropic/Sonnet · Ask' })).toBeDefined();
    expect(ui.getByRole('option', { name: 'openrouter/sonnet, OpenRouter/Sonnet · Ask' })).toBeDefined();
    expect(ui.getByRole('option', { name: 'openai/mini, OpenAI Mini · Ask' })).toBeDefined();
    new ProfileEditor(plugin).open();
    const dialog = within(document.body).getByRole('dialog', { name: 'Add profile' });
    const model = within(dialog).getByRole('combobox', { name: 'Model' });
    try {
      const group = within(model).getByRole('group', { name: 'OpenCode' });
      for (const name of ['Anthropic/Sonnet', 'OpenRouter/Sonnet', 'OpenAI Mini']) {
        expect(within(group).getByRole('option', { name })).toBeDefined();
      }
      expect((await axe(dialog)).violations).toEqual([]);
    } finally {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    }
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('keeps a saved effort when renaming an OpenCode profile before model metadata loads', async () => {
  const entry = modelCatalogCases.find(entry => entry.id === 'opencode')!;
  const settings = createSettings(entry);
  delete settings.providerConfigs.opencode!.thinkingOptionsByModel;
  const { plugin } = await createChatHarness(settings, entry.id, entry.selected);
  const writer = await plugin.profiles.save({
    name: 'Writer', description: '', prompt: '', providerId: entry.id, model: entry.selected,
    reasoning: 'low', permissionMode: 'normal',
  });
  const modal = new ProfileEditor(plugin, writer);
  modal.open();
  try {
    const editor = within(within(document.body).getByRole('dialog', { name: 'Edit profile' }));
    fireEvent.input(editor.getByRole('textbox', { name: 'Name' }), { target: { value: 'Author' } });
    fireEvent.click(editor.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(plugin.profiles.get(writer.id)?.name).toBe('Author'));
    expect(plugin.profiles.get(writer.id)?.reasoning).toBe('low');
  } finally {
    modal.close();
  }
});

it.each(['low', null])('shows profile permission during OpenCode discovery and submits %s effort after it', async expected => {
  const entry = modelCatalogCases.find(entry => entry.id === 'opencode')!;
  const settings = createSettings(entry);
  const config = settings.providerConfigs.opencode!;
  const levels = config.thinkingOptionsByModel;
  delete config.thinkingOptionsByModel;
  delete config.preferredThinkingByModel;
  settings.savedProviderPermissionMode = { opencode: 'normal' };
  const { createTab, tabs, plugin, sessions } = await createChatHarness(settings, entry.id, entry.selected);
  const metadata = deferred();
  try {
    const tab = await createTab(true);
    activateTab(tab);
    const prepare = vi.spyOn(ProviderRegistry.getChatUIConfig(entry.id), 'prepareModelMetadata').mockReturnValue(metadata.promise);
    await plugin.profiles.save({
      name: 'Writer', description: '', prompt: '', providerId: entry.id, model: entry.selected,
      reasoning: 'low', permissionMode: 'yolo',
    });
    const ui = expandModel(tab);
    fireEvent.click(ui.getByRole('option', { name: /^Writer/ }));
    await waitFor(() => expect(prepare).toHaveBeenCalled());
    expect(ui.getByRole('button', { name: 'Permission mode: YOLO' })).toBeDefined();
    config.thinkingOptionsByModel = expected ? levels : { 'anthropic/selected': [{ value: 'default', label: 'Default' }] };
    metadata.resolve();
    await ui.findByRole('option', { name: /^Writer/, selected: true });
    expect(await submitMessage(tab, sessions, 'low')).toMatchObject({ model: entry.selected, reasoning: expected });
  } finally {
    metadata.resolve();
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('applies a profile across providers to this draft only and locks its reference on send', async () => {
  const { createTab, sessions, tabs, plugin, persist, onProviderChanged, settings, saveWriter } = await createProfileHarness();
  try {
    const tab = await createTab(true);
    activateTab(tab);
    // With no effort or tier on this model, the original picker opens directly on its models.
    const ui = expandModel(tab);
    expect(ui.getByRole('option', { name: 'Selected label' })).toBeDefined();
    expect(ui.queryByRole('button', { name: /^Profile / })).toBeNull();
    fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
    const profile = await saveWriter();
    await plugin.profiles.save({ ...profile, id: undefined, name: 'Missing', model: 'retired' });
    await plugin.profiles.save({ ...profile, id: undefined, name: 'Offline', providerId: 'unregistered' });
    const before = structuredClone(settings);
    expandModel(tab);
    expect(ui.getByRole<HTMLButtonElement>('option', { name: /Offline.*disabled/i }).disabled).toBe(true);
    const writer = ui.getByRole('option', { name: 'Writer, GPT-5.5 · Low · Ask for approval' });
    expect(writer.tabIndex).toBe(0);
    writer.focus();
    fireEvent.keyDown(writer, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(ui.getByRole('button', { name: /^Change model/ }));
    expect(ui.getByRole<HTMLButtonElement>('option', { name: /Missing.*unavailable/i }).disabled).toBe(true);
    expect((await axe(ui.getByRole('dialog'))).violations).toEqual([]);
    vi.mocked(Notice).mockClear();
    onProviderChanged.mockRejectedValueOnce(new Error('Provider initialization failed'));
    fireEvent.click(ui.getByRole('option', { name: /^Writer/ }));
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(t('chat.modelPicker.changeModelFailed')));
    expect(tab.providerId).toBe('claude');
    expect(ui.getByRole('button', { name: 'Model: Selected label' })).toBeDefined();
    expect(ui.queryByRole('option', { selected: true })).toBeNull();
    fireEvent.click(ui.getByRole('option', { name: /^Writer/ }));
    await ui.findByRole('option', { name: /^Writer/, selected: true });
    expect(getSessionSettingsSnapshot(tab.session.runtime, plugin)).toMatchObject({
      model: 'openai-codex/gpt-5.5', reasoning: 'low', permissionMode: 'normal',
    });
    expect(settings).toEqual(before);
    expect(persist).not.toHaveBeenCalled();
    fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
    const chip = ui.getByRole('button', { name: /^Model: GPT-5.5/ });
    expect(chip.textContent).toContain('GPT-5.5');
    expect(chip.textContent).not.toContain('Writer');
    await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', 'low');
    expect(plugin.getConversationSummary(tab.conversationId!)).toMatchObject({
      profileId: profile.id, selectedModel: 'openai-codex/gpt-5.5', selectedPermissionMode: 'normal', selectedReasoning: 'low',
    });
    expandModel(tab);
    expect(ui.getByText('Fixed for this chat')).toBeDefined();
    expect(ui.queryByRole('option', { name: /^Writer/ })).toBeNull();
    const next = await createTab(true);
    expect(expandModel(next).getByRole('option', { name: /^Writer/, selected: false })).toBeDefined();
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('saves a Pi setup without a permission mode and leaves the draft permission alone on pick', async () => {
  const entry = modelCatalogCases.find(candidate => candidate.id === 'pi')!;
  const settings = createSettings(entry);
  settings.permissionMode = 'manual';
  const { createTab, tabs, plugin, persist } = await createChatHarness(settings, entry.id, entry.selected);
  try {
    const tab = await createTab(true);
    activateTab(tab);
    await plugin.profiles.save({
      name: 'Writer', description: '', prompt: '', providerId: 'pi', model: entry.selected,
      reasoning: 'off', permissionMode: null,
    });
    const ui = expandModel(tab);
    new ProfileEditor(plugin, { providerId: entry.id, model: entry.selected, reasoning: 'off', permissionMode: null }).open();
    const editor = within(within(document.body).getByRole('dialog', { name: 'Add profile' }));
    fireEvent.input(editor.getByRole('textbox', { name: 'Name' }), { target: { value: 'Review' } });
    fireEvent.click(editor.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(plugin.profiles.list()).toHaveLength(2));
    expect(plugin.profiles.lookupByName('Review')).toMatchObject({
      status: 'found', profile: { providerId: 'pi', permissionMode: null },
    });
    // Make an accidental replacement by a fresh projection observable.
    expect(getSessionSettingsSnapshot(tab.session.runtime, plugin).permissionMode).toBe('manual');
    settings.permissionMode = 'yolo';
    const before = structuredClone(settings);
    expandModel(tab);
    fireEvent.click(ui.getByRole('option', { name: /^Writer/ }));
    await ui.findByRole('option', { name: /^Writer/, selected: true });
    expect(getSessionSettingsSnapshot(tab.session.runtime, plugin)).toMatchObject({
      reasoning: 'off', permissionMode: 'manual',
    });
    expect(settings).toEqual(before);
    expect(persist).not.toHaveBeenCalled();
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('shows a lone Default profile inside the picker before and after the first send', async () => {
  const { createTab, tabs, plugin, sessions } = await createTwoModelHarness();
  try {
    const profile = await plugin.profiles.save({
      name: 'Default', description: '', prompt: '', providerId: 'codex', model: 'gpt-5.5',
      reasoning: 'high', permissionMode: 'normal',
    });
    const tab = await createTab(true);
    activateTab(tab);
    tab.session.runtime.selectDraftProfile(profile);
    const ui = expandModel(tab);
    const chip = ui.getByRole('button', { name: /^Model: GPT-5.5/ });
    expect(chip.textContent).not.toContain('Default');
    const option = ui.getByRole('option', { name: /^Default, GPT-5.5/, selected: true });
    const detail = within(option).getByText(/^GPT-5.5 · High/);
    expect(detail.firstChild).toBe(option.querySelector('svg[data-provider="codex"]'));
    expect((await axe(ui.getByRole('dialog'))).violations).toEqual([]);
    fireEvent.click(chip);
    await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', 'high');
    expandModel(tab);
    expect(ui.getByText('Default')).toBeDefined();
    expect(ui.getByText('Fixed for this chat')).toBeDefined();
    expect(ui.queryByRole('option', { name: /^Default/ })).toBeNull();
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('reveals the selected profile in a long list and preserves scrolling on refresh', async () => {
  const { createTab, tabs, plugin } = await createTwoModelHarness();
  const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
  try {
    for (let i = 0; i < 8; i++) {
      await plugin.profiles.save({
        name: 'Agent ' + i, description: '', prompt: '', providerId: 'codex', model: 'gpt-5.5',
        reasoning: 'high', permissionMode: 'normal',
      });
    }
    const tab = await createTab(true);
    activateTab(tab);
    tab.session.runtime.selectDraftProfile(plugin.profiles.list().at(-1)!);
    const ui = expandModel(tab);
    const selected = ui.getByRole('option', { name: /^Agent 7/, selected: true });
    await waitFor(() => expect(reveal.mock.contexts.includes(selected)).toBe(true));
    const list = ui.getByRole('listbox', { name: 'Profiles' });
    list.scrollTop = 40;
    reveal.mockClear();
    tab.ui.modelSelector.updateDisplay();
    await Promise.resolve();
    expect(reveal).not.toHaveBeenCalled();
    expect(ui.getByRole('listbox', { name: 'Profiles' }).scrollTop).toBe(40);
  } finally {
    reveal.mockRestore();
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('resets model and effort independently of permissions before and after the first send', async () => {
  const { createTab, tabs, plugin, sessions } = await createTwoModelHarness();
  try {
    const profile = await plugin.profiles.save({
      name: 'Review', description: '', prompt: '', providerId: 'codex', model: 'gpt-5.5',
      reasoning: 'low', permissionMode: 'normal',
    });
    const tab = await createTab(true);
    activateTab(tab);
    const runtime = tab.session.runtime;
    runtime.selectDraftProfile(profile);
    await updateSessionProviderSettings(runtime, plugin, { selectedPermissionMode: 'yolo' });
    const discard = vi.spyOn(tab.ui.promptSuggestion, 'discard');
    for (const bound of [false, true]) {
      expect(!!runtime.conversationId).toBe(bound);
      const alternate = 'openai-codex/gpt-alternate';
      if (runtime.conversationId) await plugin.updateConversation(runtime.conversationId, { selectedModel: alternate });
      else runtime.selectDraft('codex', alternate);
      await updateSessionReasoning(runtime, plugin, 'high');
      const ui = expandModel(tab);
      discard.mockClear();
      fireEvent.click(ui.getByRole('button', { name: /^Reset to GPT-5.5/ }));
      await waitFor(() => expect(getSessionSettingsSnapshot(runtime, plugin)).toMatchObject({
        model: 'openai-codex/gpt-5.5', reasoning: 'low', permissionMode: 'yolo',
      }));
      await ui.findByRole('button', { name: /^Model: GPT-5.5, effort Low/ });

      fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
      await expectSubmission(tab, sessions, 'openai-codex/gpt-5.5', 'low');
    }
    expect(discard).toHaveBeenCalled();
    discard.mockRestore();
    await plugin.profiles.remove(profile.id);
    expect(expandModel(tab).queryByRole('button', { name: /^Reset to/ })).toBeNull();
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});

it('keeps the profile on manual model changes and resets only model and effort', async () => {
  const { createTab, tabs, plugin } = await createTwoModelHarness();
  try {
    const tab = await createTab(true);
    await updateSessionProviderSettings(tab.session.runtime, plugin, { selectedServiceTier: 'priority' });
    await plugin.profiles.save({
      name: 'Review', description: '', prompt: '', providerId: 'codex', model: 'gpt-5.5',
      reasoning: 'retired', permissionMode: 'retired',
    });
    const ui = expandModel(tab);
    fireEvent.click(ui.getByRole('option', { name: /^Review/ }));
    await ui.findByRole('option', { name: /^Review/, selected: true });
    expect(getSessionSettingsSnapshot(tab.session.runtime, plugin)).toMatchObject({
      reasoning: 'high', permissionMode: 'normal', serviceTier: 'priority',
    });
    const savedDefaults = structuredClone(plugin.settings);
    await selectModel(tab, 'Alternate');
    expect(plugin.settings).toEqual(savedDefaults);
    expect(ui.getByRole('option', { name: /^Review/, selected: true })).toBeDefined();
    fireEvent.click(ui.getByRole('button', { name: /^Reset to GPT-5.5/ }));
    await waitFor(() => expect(getSessionSettingsSnapshot(tab.session.runtime, plugin)).toMatchObject({
      model: 'openai-codex/gpt-5.5', reasoning: 'high', permissionMode: 'normal', serviceTier: 'priority',
    }));
  } finally {
    for (const tab of tabs) await destroyTab(tab);
  }
});
