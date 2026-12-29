import { createExecutionPersistence } from '@test/helpers/ChatExecutionHarness';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createProjectsFake } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { testDate } from '@test/helpers/testClock';
import { Component } from 'obsidian';

import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderConversationHistoryService, ProviderRegistration } from '@/core/providers/types';
import type { ChatMessage, Conversation } from '@/core/types';
import { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import { ImageContextManager } from '@/features/chat/composer/ImageContextManager';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { captureLatestCompletedForkSource } from '@/features/chat/sessions/SessionForkSource';
import { getSessionSelectedModel } from '@/features/chat/sessions/sessionSettings';
import { SideChatController } from '@/features/chat/side-chat/SideChatController';
import { FullHeightLease } from '@/features/chat/state/FullHeightLease';
import { destroyTab } from '@/features/chat/tabs/TabLifecycle';
import { createTabRuntime } from '@/features/chat/tabs/TabRuntimeFactory';
import { t } from '@/i18n/i18n';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

const cleanups: Array<() => Promise<void>> = [];

export async function releaseSideChatHarnesses(): Promise<void> {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  document.body.replaceChildren();
  vi.clearAllMocks();
}

export async function createHarness(options: {
  formatQuestionReply?: ProviderRegistration['formatQuestionReply'];
  resolveExecutionWorkspace?: ProviderRegistration['resolveExecutionWorkspace'];
  onDestinationChanged?: () => void;
  subagentAdapter?: ProviderRegistration['subagentAdapter'];
  taskResultInterpreter?: ProviderRegistration['taskResultInterpreter'];
  supportsFork?: boolean;
  checkpoint?: string | null;
  settings?: Record<string, unknown>;
  supportsEphemeralFork?: boolean;
  buildForkProviderState?: ProviderConversationHistoryService['buildForkProviderState'];
  steerable?: boolean;
} = {}) {
  const backend = new FakeSideBackend({ steerable: options.steerable });
  const forkState = { forkSource: { resumeAt: 'checkpoint-1', sessionId: 'main-session' } };
  ProviderRegistry.register('claude', {
    ...claudeProviderRegistration,
    formatQuestionReply: options.formatQuestionReply,
    resolveExecutionWorkspace: options.resolveExecutionWorkspace,
    capabilities: { ...claudeProviderRegistration.capabilities, providerId: 'claude', supportsFork: options.supportsFork ?? true, supportsEphemeralSessions: true, supportsEphemeralFork: options.supportsEphemeralFork },
    modelPolicy: ProviderRegistry.getModelPolicy('claude'),
    chatUIConfig: ProviderRegistry.getChatUIConfig('claude'),
    createExecutionBackend: () => backend,
    subagentAdapter: options.subagentAdapter,
    taskResultInterpreter: options.taskResultInterpreter ?? claudeProviderRegistration.taskResultInterpreter,
    historyService: {
      ...claudeProviderRegistration.historyService,
      buildForkProviderState: options.buildForkProviderState ?? (() => forkState),
      hydrateConversationHistory: async () => ({}),
      resolveSessionIdForConversation: () => 'main-session',
    },
    isEnabled: () => true,
  });

  const composerEl = document.body.appendChild(document.createElement('div'));
  composerEl.className = 'claudian-input-composer';
  const inputContainerEl = composerEl.appendChild(document.createElement('div'));
  inputContainerEl.className = 'claudian-input-container';
  const inputWrapperEl = inputContainerEl.appendChild(document.createElement('div'));
  inputWrapperEl.className = 'claudian-input-wrapper';
  const inputEl = inputWrapperEl.appendChild(document.createElement('textarea'));
  inputEl.placeholder = t('chat.composer.placeholder');

  const checkpoint = options.checkpoint === undefined ? 'checkpoint-1' : options.checkpoint;
  const messages: ChatMessage[] = [
    { content: 'Remember A', id: 'u1', role: 'user', timestamp: testDate().getTime() },
    {
      ...(checkpoint ? { assistantMessageId: checkpoint } : {}),
      content: 'Noted A', id: 'a1', role: 'assistant', timestamp: testDate({ seconds: 1 }).getTime(),
    },
  ];
  const conversation = conversationRecord('conversation-1', { sessionId: 'main-session', messages });
  /** Sessions besides the tab's own; an id a test did not add is an empty one. */
  const otherConversations = new Map<string, Conversation>();
  const findConversation = (id: string) => id === conversation.id ? conversation : otherConversations.get(id) ?? conversationRecord(id);
  // The view refreshes its tabs' pills on every session status change.
  const pool = createSessionRuntimePool(() => plugin, { onStatusChanged: () => tab.controllers.backgroundTasks.refresh() });
  const messaging = new SessionMessagingService({
    getHost: () => plugin,
    getActiveConversationId: () => tab.conversationId,
    refreshModelControls: () => undefined,
  });
  const plugin = await createChatFeatureHost({
    sessionRuntimes: pool, executionPersistence: createExecutionPersistence(),
    bindSessionTools: id => messaging.bindSessionTools(id),
    getConversationMetadata: findConversation,
    getConversationById: async id => findConversation(id),
    updateConversation: async () => undefined,
    renameConversation: async () => undefined,
    getConversationSummary: id => plugin.getConversationMetadata(id),
    settings: { enableAutoTitleGeneration: false, ...options.settings },
    projects: createProjectsFake(),
  });

  const openedConversations: string[] = [];
  const component = new Component();
  const tab = await createTabRuntime({
    plugin, component, containerEl: document.createElement('div'), conversation, tabId: 'tab-1',
    mentionDataProvider: new VaultMentionDataProvider(plugin.app), getProviderCatalogConfig: () => null,
    isRuntimeLive: () => true, openConversation: async id => { openedConversations.push(id); }, startNewConversation: async () => undefined,
  });
  await tab.session.runtime.model.hydrate();
  tab.state.messages = messages;
  const imageContextManager = new ImageContextManager(plugin.app.keymap, inputWrapperEl, inputEl, {});
  const settings = plugin.settings;
  const lifecycleRegistry = plugin.providerHost.executionLifecycleRegistry;
  const destinationChanges: string[] = [];
  const drafts = new ComposerDraftController();
  const controller = new SideChatController({
    drafts,
    parent: {
      get conversationId() { return tab.conversationId; },
      get providerId() { return tab.providerId; },
      get isLive() { return true; },
      getSettings: () => getChatSettingsSnapshot(settings, tab.providerId!, getSessionSelectedModel(tab, plugin)),
      captureForkSource: () => captureLatestCompletedForkSource({
        ...tab, settledTranscriptEnd: messages => tab.controllers.inputController.settledTranscriptEnd(messages),
      }, plugin, () => true),
    },
    onDestinationChanged: () => { destinationChanges.push(controller.destination); options.onDestinationChanged?.(); },
    plugin,
  });
  drafts.attach({
    getInput: () => inputEl, getImages: () => imageContextManager, getDestination: () => controller.destination,
    onShown: () => controller.handleComposerInput(),
  });
  const fullHeight = new FullHeightLease();
  controller.attachPresentation({ component: new Component(), composerEl, inputWrapperEl, getInputEl: () => inputEl, fullHeight });
  cleanups.push(async () => {
    await controller.dispose();
    imageContextManager.destroy();
    await destroyTab(tab);
    await pool.dispose();
    component.unload();
    await messaging.dispose();
    await lifecycleRegistry.dispose();
    ProviderRegistry.register('claude', claudeProviderRegistration);
  });
  return {
    backend, composerEl, controller, drafts, destinationChanges, fullHeight, imageContextManager,
    inputContainerEl, inputEl, inputWrapperEl, lifecycleRegistry, openedConversations, otherConversations, plugin, tab,
  };
}

/** Returns a holder so the pending submission is not unwrapped by `await`. */
export async function startSideChat(
  harness: SideChatDOMHarness,
  prompt = 'Explore B',
): Promise<{ started: Promise<boolean> }> {
  const request = harness.backend.nextRequest(request => request.toolPolicy.kind === 'provider-default');
  const started = harness.controller.handleCommandSubmission(prompt, []);
  expect((await request).toolPolicy.kind).toBe('provider-default');
  return { started };
}

export type SideChatDOMHarness = Awaited<ReturnType<typeof createHarness>>;
