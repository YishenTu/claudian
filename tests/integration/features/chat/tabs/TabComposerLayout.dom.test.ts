/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { holdResponse } from '@test/helpers/ConversationPorts';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createRolesFake, roleRecord } from '@test/helpers/features/chat/RolesFake';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { createHarness, releaseSideChatHarnesses, type SideChatDOMHarness } from '@test/helpers/features/chat/SideChatDOMHarness';
import { fireEvent, within } from '@testing-library/dom';
import { App, Component, TFile } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { Conversation, ImageAttachment, UsageInfo } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { renderQueueStrip } from '@/features/chat/composer/QueueStrip';
import { destroyTab } from '@/features/chat/tabs/TabLifecycle';
import { createTabRuntime } from '@/features/chat/tabs/TabRuntimeFactory';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { setLocale, t } from '@/i18n/i18n';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

afterEach(async () => {
  vi.restoreAllMocks();
  await releaseSideChatHarnesses();
  // Each tab gets a fresh host; a real provider handoff initializes the workspace for that host.
  await ProviderWorkspaceRegistry.disposeInitialized();
});

const note = Object.assign(new TFile(), {
  path: 'Notes/Plan.md', name: 'Plan.md', basename: 'Plan', extension: 'md',
});

let backend: SideChatDOMHarness['backend'];
let host: ChatFeatureHost;
let roles: ReturnType<typeof createRolesFake>;

async function createTab(
  linkedContentPath?: string,
  options: { steerable?: boolean; isMultiAgentModeEnabled?: () => boolean } = {},
): Promise<AssembledTabRuntime> {
  const harness = await createHarness(options);
  backend = harness.backend;
  const app = new App();
  Object.assign(app.vault.adapter, { basePath: '/vault' });
  Object.assign(app.vault, {
    on: () => ({}),
    offref: () => undefined,
    getAbstractFileByPath: (path: string) => (path === note.path ? note : null),
  });
  let conversation = {
    id: 'conversation-1', providerId: 'claude', selectedModel: 'claude-sonnet-4-5',
    sessionId: 'main-session', messages: harness.tab.state.messages,
    ...(linkedContentPath ? { linkedContentPath } : {}),
  } as Conversation;
  const pool = createSessionRuntimePool(() => plugin);
  roles = createRolesFake();
  const plugin: ChatFeatureHost = await createChatFeatureHost({
    executionPersistence: {
      registerExecutionBinding() {}, releaseExecutionBinding() {},
      assertConversationExecutionAuthority: async () => undefined,
      persistExecutionSnapshot: async () => true, recordConversationActivity: async () => undefined,
    },
    providerHost: harness.plugin.providerHost, bindSessionTools: harness.plugin.bindSessionTools, projects: harness.plugin.projects, roles, sessionRuntimes: pool,
    chatModelSelection: { beginIntent: () => 1, commitIntent: async () => true },
    setConversationRole: async (_id, roleId) => {
      conversation = { ...conversation, roleId: roleId ?? undefined };
    },
    switchConversationProvider: async (_id, next) => {
      conversation = {
        ...conversation,
        providerId: next.providerId,
        ...(next.selectedModel !== undefined ? { selectedModel: next.selectedModel } : {}),
        ...(next.roleId !== undefined ? { roleId: next.roleId ?? undefined } : {}),
      };
      const { messages: _messages, ...metadata } = conversation;
      return metadata;
    },
    updateConversation: async (_id, patch) => {
      conversation = { ...conversation, ...patch };
    },
    app,
    getCommittedSettings: () => plugin.settings,
    settings: {
      model: 'claude-sonnet-4-5', effortLevel: 'high', permissionMode: 'normal',
      providerConfigs: { claude: { enabled: true, visibleModels: ['claude-sonnet-4-5'],
        discoveredModels: [{ value: 'claude-sonnet-4-5', label: 'Sonnet', supportedEffortLevels: ['low', 'high'] }] } },
    },
    getActiveEnvironmentVariables: () => '',
    getConversationSummary: () => conversation,
    getConversationMetadata: () => conversation,
    getConversationById: async () => conversation,
    getConversationList: () => [{ ...conversation, messageCount: conversation.messages.length, preview: '' }],
  });
  host = plugin;
  const tab = await createTabRuntime({
    plugin,
    component: Object.assign(new Component(), { registerDomEvent: () => undefined, registerEvent: () => undefined }) as never,
    containerEl: document.body.appendChild(document.createElement('div')),
    conversation,
    getProviderCatalogConfig: () => null,
    isRuntimeLive: () => true,
    openConversation: async () => {}, startNewConversation: async () => {},
    mentionDataProvider: new VaultMentionDataProvider(app),
    ...(options.isMultiAgentModeEnabled ? { isMultiAgentModeEnabled: options.isMultiAgentModeEnabled } : {}),
  });
  tab.state.messages = conversation.messages;
  return tab;
}

function infoRowOf(tab: AssembledTabRuntime): HTMLElement {
  // The info row is the composer's last row, directly under the bordered input box.
  const row = tab.dom.inputWrapper.nextElementSibling as HTMLElement | null;
  expect(row?.parentElement).toBe(tab.dom.inputContainerEl);
  return row!;
}

const usage = (percentage: number): UsageInfo => ({
  model: 'claude-sonnet-4-5', inputTokens: percentage * 2000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
  contextTokens: percentage * 2000, contextWindow: 200000, percentage,
});

it('attaches localized queued follow-ups above the input and preserves composer actions', async () => {
  const tab = await createTab();
  let sending: Promise<void> | undefined;
  try {
    const box = within(tab.dom.inputWrapper);
    expect(box.queryByRole('button', { name: 'Discard queued message' })).toBeNull();

    vi.spyOn(ProviderRegistry, 'getCapabilities').mockReturnValue({
      ...ProviderRegistry.getCapabilities('claude'), supportsTurnSteer: true,
    });
    // A real provider handoff gives the coordinator the active execution that admits steering.
    const handoff = backend.nextRequest(() => true);
    sending = tab.controllers.inputController.sendMessage({ content: 'draft the plan' });
    await handoff;
    tab.controllers.inputController.queue.enqueue({
      content: 'also add a created date', turnRequest: { text: 'also add a created date' },
    });

    const strip = tab.dom.queueIndicatorEl;
    expect(strip.parentElement).toBe(tab.dom.inputWrapper);
    expect(tab.dom.inputWrapper.firstElementChild).toBe(strip);
    const navRowEl = tab.dom.inputContainerEl.querySelector('.claudian-input-nav-row')!;
    expect(navRowEl.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(strip.classList.contains('claudian-hidden')).toBe(false);
    expect(within(strip).getByText('Queued')).toBeDefined();
    expect(within(strip).getByText('also add a created date')).toBeDefined();
    expect(box.getByRole('button', { name: 'Steer Now' }).getAttribute('aria-keyshortcuts')).toBe('Meta+Enter');
    expect(box.getByRole('button', { name: 'Steer Now' }).title).toBe('Shortcut: ⌘↵');
    expect(box.getByRole('button', { name: 'Discard queued message' })).toBeDefined();
    expect(await axe(strip)).toHaveNoViolations();
    await host.mutateSettings(settings => { settings.requireCommandOrControlEnterToSend = true; });
    tab.controllers.inputController.queue.updateIndicator();
    expect(box.getByRole('button', { name: 'Steer Now' }).getAttribute('aria-keyshortcuts')).toBe('Meta+Shift+Enter');
    expect(box.getByRole('button', { name: 'Steer Now' }).title).toBe('Shortcut: ⇧⌘↵');
    await host.mutateSettings(settings => { settings.requireCommandOrControlEnterToSend = false; });

    fireEvent.click(box.getByRole('button', { name: 'Edit queued message' }));
    expect(tab.state.queuedMessage).toBeNull();
    expect(strip.classList.contains('claudian-hidden')).toBe(true);
    expect(box.queryByRole('button', { name: 'Edit queued message' })).toBeNull();
    expect(tab.dom.inputEl.value).toBe('also add a created date');

    tab.controllers.drafts.consume('main');
    const englishQueued = t('chat.queue.queued');
    setLocale('zh-CN');
    expect(t('chat.queue.queued')).not.toBe(englishQueued);
    const image: ImageAttachment = {
      id: 'image', name: 'image.png', mediaType: 'image/png', data: 'aGVsbG8=', size: 5, source: 'paste',
    };
    const content = 'User [images] stays literal';
    tab.controllers.inputController.queue.enqueue({
      content, turnRequest: { text: content, images: [image] },
    });
    const queue = within(strip);
    expect(queue.getByText(t('chat.queue.queued'))).toBeDefined();
    expect(queue.getByText(`${content} ${t('chat.queue.images')}`)).toBeDefined();
    expect(queue.getByRole('button', { name: t('chat.queue.steerNow') })).toBeDefined();
    expect(queue.getByRole('button', { name: t('chat.queue.discard') })).toBeDefined();
    expect(await axe(strip)).toHaveNoViolations();

    fireEvent.click(queue.getByRole('button', { name: t('chat.queue.edit') }));
    expect(tab.state.queuedMessage).toBeNull();
    expect(strip.classList.contains('claudian-hidden')).toBe(true);
    expect(queue.queryByRole('button', { name: t('chat.queue.edit') })).toBeNull();
    expect(tab.dom.inputEl.value).toBe(content);
    expect(tab.controllers.drafts.capture('main').images).toEqual([image]);

    const longContent = '[images] 1234567890123456789012345678901234567890';
    tab.controllers.inputController.queue.enqueue({
      content: longContent, turnRequest: { text: longContent, images: [image] },
    });
    expect(queue.getByText(`[images] 1234567890123456789012345678901... ${t('chat.queue.images')}`)).toBeDefined();
    fireEvent.click(queue.getByRole('button', { name: t('chat.queue.discard') }));
    expect(tab.state.queuedMessage).toBeNull();
    expect(strip.classList.contains('claudian-hidden')).toBe(true);
    expect(backend.latest.getSnapshot().status).toBe('executing');
    expect(backend.latest.cancelCalls).toBe(0);
  } finally {
    setLocale('en');
    try {
      tab.controllers.inputController.queue.clear();
      backend.latest.complete();
      await sending;
    } finally {
      await destroyTab(tab);
    }
  }
});

it.each([
  [false, { key: 'Enter', metaKey: true }, 'steers'],
  [false, { key: 'Enter' }, 'queues'],
  [true, { key: 'Enter', metaKey: true, shiftKey: true }, 'steers'],
  [true, { key: 'Enter', metaKey: true }, 'queues'],
] as const)('with required modifier=%s, composer keydown %o %s while a turn runs', async (required, init, outcome) => {
  const tab = await createTab(undefined, { steerable: true });
  let sending: Promise<void> | undefined;
  try {
    vi.spyOn(ProviderRegistry, 'getCapabilities').mockReturnValue({
      ...ProviderRegistry.getCapabilities('claude'), supportsTurnSteer: true,
    });
    const handoff = backend.nextRequest(() => true);
    sending = tab.controllers.inputController.sendMessage({ content: 'draft the plan' });
    await handoff;
    await host.mutateSettings(settings => { settings.requireCommandOrControlEnterToSend = required; });
    const steered = backend.latestSteerable.nextSteer();
    tab.dom.inputEl.focus();
    tab.controllers.drafts.restore('main', { content: 'use a table instead', images: [] });
    const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });

    tab.dom.inputEl.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(tab.dom.inputEl.value).toBe('');
    const steeredInput = outcome === 'steers' ? (await steered).input : null;
    expect({
      steeredInput, queued: tab.state.queuedMessage?.content ?? null, steers: backend.latestSteerable.steerRequests.length,
    }).toEqual(outcome === 'steers'
      ? { steeredInput: [{ type: 'text', text: 'use a table instead' }], queued: null, steers: 1 }
      : { steeredInput: null, queued: 'use a table instead', steers: 0 });
  } finally {
    await host.mutateSettings(settings => { settings.requireCommandOrControlEnterToSend = false; });
    try {
      tab.controllers.inputController.queue.clear();
      backend.latest.complete();
      await sending;
    } finally {
      await destroyTab(tab);
    }
  }
});

it.each(['zh-CN', 'en'] as const)('renders the %s steering label without queued actions', locale => {
  const strip = document.body.appendChild(document.createElement('div'));
  try {
    setLocale('en');
    const englishLabel = t('chat.queue.steering');
    setLocale(locale);
    const label = t('chat.queue.steering');
    expect(label !== englishLabel).toBe(locale !== 'en');
    renderQueueStrip(strip, {
      kind: 'steering', message: { content: 'User [images] stays literal', turnRequest: { text: 'follow-up' } },
    }, { steer() {}, edit() {}, discard() {} });
    expect(within(strip).getByText(label)).toBeDefined();
    expect(within(strip).getByText('User [images] stays literal')).toBeDefined();
    expect(within(strip).queryAllByRole('button')).toHaveLength(0);
  } finally {
    setLocale('en');
    strip.remove();
  }
});

it.each(['Edit queued message', 'Discard queued message'])(
  'keeps the focused %s action usable when the queue refreshes', async label => {
    const tab = await createTab();
    const release = holdResponse(tab.session.runtime.turns);
    try {
      const queue = tab.controllers.inputController.queue;
      queue.enqueue({ content: 'First follow-up', turnRequest: { text: 'First follow-up' } });
      const strip = within(tab.dom.queueIndicatorEl);
      tab.dom.inputEl.focus();
      queue.updateIndicator();
      expect(tab.dom.inputEl.contains(document.activeElement)).toBe(true);
      strip.getByRole('button', { name: label }).focus();
      queue.enqueue({ content: 'Second follow-up', turnRequest: { text: 'Second follow-up' } });
      const updated = strip.getByRole('button', { name: label });
      expect(document.activeElement).toBe(updated);
      expect(strip.getByText('First follow-up Second follow-up')).toBeDefined();
      expect(await axe(tab.dom.queueIndicatorEl)).toHaveNoViolations();
      fireEvent.click(updated);
      expect(queue.message).toBeNull();
      expect(tab.dom.inputEl.value).toBe(label === 'Edit queued message' ? 'First follow-up\n\nSecond follow-up' : '');
    } finally {
      tab.controllers.inputController.queue.clear();
      await release();
      await destroyTab(tab);
    }
  },
);

it('shows the linked note in an info row under the input box', async () => {
  const tab = await createTab(note.path);
  try {
    const row = infoRowOf(tab);
    const info = within(row);
    const linked = info.getByRole('button', { name: 'Linked content: Notes/Plan.md' });
    expect(linked.textContent).toBe('Plan');
    // Locked after the first message: shown, activatable, not removable.
    expect(info.queryByRole('button', { name: /^Remove/ })).toBeNull();
    // The in-box tray is left to per-turn context.
    expect(within(tab.dom.inputWrapper).queryByRole('button', { name: /Linked content/ })).toBeNull();

    tab.state.usage = usage(42);
    expect(info.queryByRole('progressbar')).toBeNull();
    expect(await axe(row)).toHaveNoViolations();
  } finally {
    await destroyTab(tab);
  }
});

it('shows context usage in the toolbar next to the model picker', async () => {
  const tab = await createTab();
  try {
    // Without a linked note the row still holds its place, so the composer does not shift.
    const row = infoRowOf(tab);
    expect(row.classList.contains('claudian-hidden')).toBe(false);

    tab.state.usage = usage(42);
    const toolbar = tab.dom.inputWrapper.querySelector<HTMLElement>(':scope > .claudian-input-toolbar')!;
    const meter = within(toolbar).getByRole('progressbar', { name: 'Context usage: 42% · 84k / 200k' });
    const modelAnchor = toolbar.querySelector('.claudian-toolbar-chip-anchor--model');
    expect(modelAnchor?.nextElementSibling).toBe(meter);
    expect(within(row).queryByRole('progressbar')).toBeNull();
  } finally {
    await destroyTab(tab);
  }
});

it('unifies active role into the bottom-left model selector, enforces Scheme A bare-model exit, and gates role UI behind multi-agent mode', async () => {
  let multiAgentEnabled = false;
  const tab = await createTab(undefined, { isMultiAgentModeEnabled: () => multiAgentEnabled });
  try {
    const createdRole = roleRecord({
      id: 'role-ideator',
      name: '点子王',
      providerId: 'claude',
      model: 'claude-sonnet-4-5',
      instructions: 'Draft creative angles first.',
      color: 'red',
    });
    roles.put(createdRole);
    tab.composer.refreshMultiAgentMode();

    const row = infoRowOf(tab);
    const info = within(row);
    const toolbar = tab.dom.inputWrapper.querySelector<HTMLElement>(':scope > .claudian-input-toolbar')!;
    const modelBtn = toolbar.querySelector<HTMLButtonElement>('.claudian-model-btn')!;
    const badgeEl = modelBtn.querySelector<HTMLElement>('.claudian-model-role-badge')!;

    // Bottom info row never renders a separate role chip; multi-agent off hides role prefix.
    expect(info.queryByRole('button', { name: t('chat.roles.assignChipLabel') })).toBeNull();
    expect(badgeEl.classList.contains('claudian-hidden')).toBe(true);
    expect(tab.dom.inputEl.placeholder).toBe(t('chat.composer.placeholder'));

    const mentionSource = tab.ui.fileContextManager.getMentionSource();
    const disabledMatch = mentionSource.match('@', 1)!;
    const disabledItems = mentionSource.load(disabledMatch, new AbortController().signal);
    expect(disabledItems.some(item => item.id.startsWith('role:'))).toBe(false);

    tab.composer.focus();
    tab.dom.inputEl.value = '@点子王 ';
    expect(tab.dom.inputEl.querySelector('.claudian-composer-role')).toBeNull();

    multiAgentEnabled = true;
    tab.composer.refreshMultiAgentMode();

    expect(info.queryByRole('button', { name: t('chat.roles.assignChipLabel') })).toBeNull();
    expect(badgeEl.classList.contains('claudian-hidden')).toBe(true);
    expect(tab.dom.inputEl.placeholder).toBe(t('chat.composer.placeholder'));
    expect(await axe(row)).toHaveNoViolations();
    expect(tab.dom.inputEl.querySelector('.claudian-composer-role')).not.toBeNull();

    const enabledMatch = mentionSource.match('@', 1)!;
    const enabledItems = mentionSource.load(enabledMatch, new AbortController().signal);
    expect(enabledItems.some(item => item.id === `role:${createdRole.id}`)).toBe(true);

    // Role with stale static model still renders actual active model (Sonnet) in placeholder & pill.
    const mismatchedRole = roleRecord({
      id: 'role-coder',
      name: '编程',
      providerId: 'claude',
      model: 'claude-opus-4-5',
      instructions: 'Code carefully.',
      color: 'blue',
    });
    roles.put(mismatchedRole);
    await tab.ui.applyUnifiedSelection({
      providerId: 'claude',
      model: 'claude-sonnet-4-5',
      roleId: mismatchedRole.id,
    });

    expect(info.queryByRole('button', { name: t('chat.roles.chipLabel', { name: '编程' }) })).toBeNull();
    expect(badgeEl.classList.contains('claudian-hidden')).toBe(false);
    expect(badgeEl.textContent).toContain('编程');
    expect(modelBtn.textContent).toContain('Sonnet');
    expect(tab.dom.inputEl.placeholder).toContain('编程');
    expect(tab.dom.inputEl.placeholder).toContain('Sonnet');
    expect(tab.dom.inputEl.placeholder).not.toContain('claude-opus-4-5');

    // Scheme A: picking a bare model from ModelSelector exits the active role cleanly.
    fireEvent.click(modelBtn);
    const popover = toolbar.querySelector<HTMLElement>('.claudian-model-popover')!;
    const rolesTab = within(popover).getByRole('tab', { name: t('chat.unifiedPicker.sections.roles') });
    const claudeTab = within(popover).getByRole('tab', { name: ProviderRegistry.getProviderDisplayName('claude') });
    expect(rolesTab.getAttribute('aria-selected')).toBe('true');
    expect(claudeTab.classList.contains('is-current-provider')).toBe(true);
    expect(within(popover).getByRole('option', { name: /编程/ })).toBeDefined();
    expect(within(popover).getByRole('option', { name: t('chat.roles.noRole') })).toBeDefined();
    expect(popover.querySelector('.claudian-model-parts')?.classList.contains('claudian-model-parts--inert')).toBe(false);
    fireEvent.click(claudeTab);
    fireEvent.click(within(popover).getByRole('option', { name: 'Sonnet' }));

    await vi.waitFor(() => {
      expect(tab.controllers.conversationController.role.roleId).toBeUndefined();
      expect(badgeEl.classList.contains('claudian-hidden')).toBe(true);
      expect(tab.dom.inputEl.placeholder).toBe(t('chat.composer.placeholder'));
    });

    await tab.ui.applyUnifiedSelection({
      providerId: 'claude',
      model: 'claude-sonnet-4-5',
      roleId: createdRole.id,
    });
    expect(badgeEl.classList.contains('claudian-hidden')).toBe(false);

    multiAgentEnabled = false;
    tab.composer.refreshMultiAgentMode();
    expect(badgeEl.classList.contains('claudian-hidden')).toBe(true);
    expect(tab.dom.inputEl.querySelector('.claudian-composer-role')).toBeNull();
  } finally {
    await destroyTab(tab);
  }
});

it('links left rail tabs, filtered roles/models, and right-hand thinking levels across providers', async () => {
  const tab = await createTab(undefined, { isMultiAgentModeEnabled: () => true });
  try {
    let claudeModels = ProviderRegistry.getModelPolicy('claude').getModelOptions({});
    let codexModels = ProviderRegistry.getModelPolicy('codex').getModelOptions({});
    await host.mutateSettings(settings => {
      const rawSettings = settings as unknown as Record<string, unknown>;
      const existingConfigs = (rawSettings.providerConfigs as Record<string, Record<string, unknown>> | undefined) ?? {};
      rawSettings.providerConfigs = {
        ...existingConfigs,
        codex: {
          ...(existingConfigs.codex ?? {}),
          enabled: true,
          visibleModels: ['gpt-5.4'],
          discoveredModels: [{
            model: 'gpt-5.4',
            displayName: 'GPT 5.4',
            description: 'Frontier Codex model',
            supportedReasoningEfforts: [
              { value: 'low', description: 'Fast responses' },
              { value: 'medium', description: 'Balanced reasoning' },
              { value: 'high', description: 'Deep reasoning' },
              { value: 'xhigh', description: 'Extra high reasoning' },
            ],
            defaultReasoningEffort: 'xhigh',
            serviceTiers: [],
            defaultServiceTier: null,
            inputModalities: ['text', 'image'],
            isDefault: true,
          }],
        },
      };
      ProviderRegistry.setEnabled('codex', rawSettings, true);
      claudeModels = ProviderRegistry.getModelPolicy('claude').getModelOptions(rawSettings);
      codexModels = ProviderRegistry.getModelPolicy('codex').getModelOptions(rawSettings);
    });
    const claudeModel = claudeModels[0].value;
    const codexModel = codexModels[0].value;

    const claudeRole = roleRecord({
      id: 'role-claude-link',
      name: '点子王',
      providerId: 'claude',
      model: claudeModel,
      instructions: 'Brainstorm ideas.',
      color: 'red',
    });
    const codexRole = roleRecord({
      id: 'role-codex-link',
      name: '平民',
      providerId: 'codex',
      model: codexModel,
      reasoning: 'xhigh',
      instructions: 'Inspect execution details.',
      color: 'blue',
    });
    roles.put(claudeRole);
    roles.put(codexRole);
    tab.composer.refreshMultiAgentMode();

    await tab.ui.applyUnifiedSelection({
      providerId: 'claude',
      model: claudeModel,
      reasoning: 'high',
      roleId: claudeRole.id,
    });

    const toolbar = tab.dom.inputWrapper.querySelector<HTMLElement>(':scope > .claudian-input-toolbar')!;
    const modelBtn = toolbar.querySelector<HTMLButtonElement>('.claudian-model-btn')!;
    const claudeName = ProviderRegistry.getProviderDisplayName('claude');
    const codexName = ProviderRegistry.getProviderDisplayName('codex');

    // Opening with an active role selects [✨], marks Claude active on the rail, and keeps Thinking live.
    fireEvent.click(modelBtn);
    const popover = toolbar.querySelector<HTMLElement>('.claudian-model-popover')!;
    const partsEl = popover.querySelector<HTMLElement>('.claudian-model-parts')!;
    expect(within(popover).getByRole('tab', { name: t('chat.unifiedPicker.sections.roles') }).getAttribute('aria-selected')).toBe('true');
    expect(within(popover).getByRole('tab', { name: claudeName }).classList.contains('is-current-provider')).toBe(true);
    expect(within(popover).getByRole('option', { name: /点子王/ })).toBeDefined();
    expect(within(popover).getByRole('option', { name: /平民/ })).toBeDefined();
    expect(partsEl.classList.contains('claudian-model-parts--inert')).toBe(false);
    expect(partsEl.hasAttribute('inert')).toBe(false);
    expect(within(partsEl).getByRole('option', { name: 'High' }).getAttribute('aria-selected')).toBe('true');

    // Clicking Codex filters middle roles to only Codex roles + Codex models, and dims Thinking for non-active CLI.
    fireEvent.click(within(popover).getByRole('tab', { name: codexName }));
    expect(within(popover).getByRole('tab', { name: codexName }).getAttribute('aria-selected')).toBe('true');
    expect(within(popover).getByRole('tab', { name: claudeName }).classList.contains('is-current-provider')).toBe(true);
    expect(within(popover).queryByRole('option', { name: /点子王/ })).toBeNull();
    expect(within(popover).getByRole('option', { name: /平民/ })).toBeDefined();
    expect(within(popover).getByRole('option', { name: codexModels[0].label })).toBeDefined();
    expect(partsEl.classList.contains('claudian-model-parts--inert')).toBe(true);
    expect(partsEl.hasAttribute('inert')).toBe(true);

    // Selecting the Codex role updates active rail provider indicator and refreshes Thinking levels un-dimmed.
    fireEvent.click(within(popover).getByRole('option', { name: /平民/ }));
    await vi.waitFor(() => {
      expect(within(popover).getByRole('tab', { name: codexName }).classList.contains('is-current-provider')).toBe(true);
      expect(within(popover).getByRole('tab', { name: claudeName }).classList.contains('is-current-provider')).toBe(false);
      expect(partsEl.classList.contains('claudian-model-parts--inert')).toBe(false);
      expect(partsEl.hasAttribute('inert')).toBe(false);
      expect(within(partsEl).getByRole('option', { name: 'xHigh' }).getAttribute('aria-selected')).toBe('true');
    });

    // Clearing the active role from the [✨] tab returns to the underlying CLI (Codex) with Thinking active.
    fireEvent.click(within(popover).getByRole('tab', { name: t('chat.unifiedPicker.sections.roles') }));
    expect(within(popover).getByRole('option', { name: /点子王/ })).toBeDefined();
    fireEvent.click(within(popover).getByRole('option', { name: t('chat.roles.noRole') }));
    await vi.waitFor(() => {
      expect(within(popover).getByRole('tab', { name: codexName }).getAttribute('aria-selected')).toBe('true');
      expect(partsEl.classList.contains('claudian-model-parts--inert')).toBe(false);
    });
  } finally {
    await destroyTab(tab);
    await host.mutateSettings(settings => {
      const rawSettings = settings as unknown as Record<string, unknown>;
      const existingConfigs = (rawSettings.providerConfigs as Record<string, Record<string, unknown>> | undefined) ?? {};
      rawSettings.providerConfigs = {
        ...existingConfigs,
        codex: {
          ...(existingConfigs.codex ?? {}),
          enabled: false,
          discoveredModels: [],
        },
      };
      ProviderRegistry.setEnabled('codex', rawSettings, false);
    });
  }
});
