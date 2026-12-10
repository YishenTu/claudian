import type { Component } from 'obsidian';

import { normalizeProviderModelSelection } from '@/core/providers/conversationModel';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { BackgroundTasksControl } from '@/features/chat/background-tasks/BackgroundTasksControl';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import { PromptHistoryNavigation } from '@/features/chat/composer/PromptHistoryNavigation';
import { BrowserSelectionController } from '@/features/chat/input/BrowserSelectionController';
import { BuiltInCommandController } from '@/features/chat/input/BuiltInCommandController';
import { CanvasSelectionController } from '@/features/chat/input/CanvasSelectionController';
import { ComposerSelections } from '@/features/chat/input/ComposerSelections';
import type { ResponderBaselineSnapshot } from '@/features/chat/input/InputController';
import { appendQuoteToComposer, formatSelectionQuote, MessageQuoteController } from '@/features/chat/input/MessageQuoteController';
import { SelectionController } from '@/features/chat/input/SelectionController';
import { NavigationController } from '@/features/chat/navigation/NavigationController';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { runKey } from '@/features/chat/rendering/subagents/transcriptAgents';
import { handleForkRequest } from '@/features/chat/sessions/SessionForkSource';
import type { SessionChange } from '@/features/chat/sessions/SessionModel';
import { getSessionProviderId } from '@/features/chat/sessions/sessionProvider';
import { getSessionCapabilities, getSessionSelectedModel, getSessionSettingsSnapshot } from '@/features/chat/sessions/sessionSettings';
import { FullHeightLease } from '@/features/chat/state/FullHeightLease';
import type { TabManagerViewHost } from '@/features/chat/tabs/ChatTab';
import type { PublishedTabRuntimeRef, TabRuntimeConstructionContext, TabRuntimeControllerBundle, TabRuntimeCore } from '@/features/chat/tabs/runtime/TabRuntimeConstruction';
import { hasCancellableSelectedWork } from '@/features/chat/tabs/TabInputEvents';
import { applyProviderUIGating, invalidateTabProviderCommands, refreshTabContextUsage, refreshTabProviderUI, syncComposerDropdownForProvider, syncTabComposerPlaceholder, toggleTabServiceTier } from '@/features/chat/tabs/tabProviderUI';
import type { TabUIComponents } from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';

function getSharedSelectionFocusScopeEls(component: Component): HTMLElement[] {
  return (component as Partial<TabManagerViewHost>).getSharedSelectionFocusScopeEls?.() ?? [];
}

export function buildTabRuntimeControllers(
  core: TabRuntimeCore,
  ui: TabUIComponents,
  options: TabRuntimeConstructionContext,
  runtimeRef: PublishedTabRuntimeRef,
): TabRuntimeControllerBundle {
  const { component, forkRequestCallback, isRuntimeLive, openConversation, plugin, startNewConversation } = options;
  const owningLeaf = (component as Partial<TabManagerViewHost>).leaf;
  const { dom, state } = core;
  const model = core.session.runtime.model;
  const { conversationController, inputController, streamController, inlinePrompts } = model;
  const sideChatController = core.session.runtime.sideChat;
  const renderer = new MessageRenderer(plugin, component, dom.messagesEl,
    (id, mode) => conversationController.rewind(id, mode),
    forkRequestCallback ? id => handleForkRequest({
      get conversationId() { return core.session.runtime.conversationId; },
      get providerId() { return core.session.runtime.providerId; },
      get draftModel() { return core.session.runtime.draftModel; },
      state, executionCoordinator: core.executionCoordinator,
      settledTranscriptEnd: messages => model.settledTranscriptEnd(messages),
    }, plugin, id, forkRequestCallback, () => !core.session.runtime.isDisposed) : undefined,
    () => getSessionCapabilities(core, plugin),
    { navigate: (id, branchId) => conversationController.navigateBranch(id, branchId),
      isBusy: () => !core.session.canNavigateConversation },
    async id => { if (isRuntimeLive(runtimeRef.requirePublished())) await openConversation(id); });
  options.registerCleanup('tab message renderer', () => renderer.dispose());
  const sessionRuntime = core.session.runtime;
  const fullHeight = new FullHeightLease();
  const backgroundTasks = new BackgroundTasksControl(dom.inputComposerEl, {
    getTasks: () => model.backgroundTasks,
    stop: task => task.origin.kind === 'provider'
      ? sessionRuntime.stopBackgroundTask(task.origin.taskId)
      : Promise.reject(new Error('Only provider tasks can be stopped.')),
    getAgent: identity => model.transcriptAgent(identity),
    getNestedAgent: (parent, toolCallId) => model.nestedAgent(parent, toolCallId),
    resolveAgentCall: (toolCall, siblings) => model.resolveAgentCall(toolCall, siblings),
    attachContent: rootEl => renderer.createContentSurface(rootEl),
    getProgress: toolCallId => model.subagentManager.getProgress(toolCallId),
    clearFinished: () => model.clearFinished(),
    restoreAgent: identity => model.restoreAgent(identity),
    returnFocus: () => dom.inputEl.focus(),
  }, fullHeight, dom.inputContainerEl);
  options.registerCleanup('tab background tasks', () => backgroundTasks.destroy());
  // An agent card's action opens that agent's history in the task panel.
  const openAgentFromCard = (event: MouseEvent): void => {
    // A pop-out window has its own Element constructor.
    const ElementConstructor = dom.messagesEl.ownerDocument.defaultView?.Element ?? Element;
    const target = event.target instanceof ElementConstructor ? event.target.closest<HTMLElement>('[data-agent-open]') : null;
    const callId = target?.dataset.agentOpen;
    if (!callId) return;
    // Call ids can repeat across messages; the card's message names its run.
    const messageId = target.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
    backgroundTasks.openAgent(messageId ? runKey(messageId, callId) : callId);
  };
  dom.messagesEl.addEventListener('click', openAgentFromCard);
  options.registerCleanup('tab agent card actions', () => dom.messagesEl.removeEventListener('click', openAgentFromCard));
  const messageQuoteController = new MessageQuoteController({
    messagesEl: dom.messagesEl,
    label: t('chat.quote.buttonLabel'),
    onQuote: (text) => {
      runtimeRef.requirePublished().session.claimUserOwnership();
      appendQuoteToComposer(dom.inputEl, formatSelectionQuote(text));
    },
  });
  options.registerCleanup('tab message quote controller', () => messageQuoteController.dispose());

  const composerSelections = new ComposerSelections({
    editor: new SelectionController(
      plugin.app,
      ui.contextTray,
      dom.inputEl,
      [dom.contentEl, dom.inputComposerEl, ...getSharedSelectionFocusScopeEls(component)],
      () => runtimeRef.requirePublished().session.claimUserOwnership(),
      owningLeaf,
    ),
    browser: new BrowserSelectionController(
      plugin.app,
      ui.contextTray,
      dom.inputEl,
      () => runtimeRef.requirePublished().session.claimUserOwnership(),
    ),
    canvas: new CanvasSelectionController(
      plugin.app,
      ui.contextTray,
      dom.inputEl,
      () => runtimeRef.requirePublished().session.claimUserOwnership(),
    ),
  });
  options.registerCleanup('tab composer selections', () => composerSelections.stop());


  const drafts = new ComposerDraftController({
    getInput: () => dom.inputEl,
    getImages: () => ui.imageContextManager,
    getDestination: () => sideChatController.destination,
  });
  const builtInCommandController = new BuiltInCommandController({
    plugin,
    getCurrentConversationId: () => state.currentConversationId,
    getInputContainerEl: () => dom.inputContainerEl,
    getInputEl: () => dom.inputEl,
    getSideChatController: () => sideChatController,
    openConversation: async id => {
      if (isRuntimeLive(runtimeRef.requirePublished())) await openConversation(id);
    },
    startNewConversation: async () => {
      if (isRuntimeLive(runtimeRef.requirePublished())) await startNewConversation();
    },
    approveRecentDenial: () => core.executionCoordinator.approveRecentDenial(),
    toggleFastMode: () => toggleTabServiceTier(runtimeRef.requirePublished(), plugin),
    onResumeDropdownVisibilityChange: () => ui.promptSuggestion.refresh(),
  });
  const promptHistoryNavigation = new PromptHistoryNavigation({
    getMessages: () => conversationController.visibleMessages,
    input: dom.inputEl,
    isEnabled: () => sideChatController.destination === 'main'
      && dom.inputEl.contains(dom.inputEl.ownerDocument.activeElement),
  });
  options.registerCleanup('tab prompt history', () => promptHistoryNavigation.destroy());
  const navigationController = new NavigationController({
    getMessagesEl: () => dom.messagesEl,
    getInputEl: () => dom.inputEl,
    getSettings: () => plugin.settings.keyboardNavigation,
    isStreaming: () => state.isStreaming || inputController.isPreparingMainTurn,
    shouldSkipEscapeHandling: () => {
      if (builtInCommandController.isResumeDropdownVisible()) return true;
      if (ui.composerDropdown.isVisible()) return true;
      if (promptHistoryNavigation.isRecalling) return true;
      return hasCancellableSelectedWork(runtimeRef.requirePublished());
    },
  });
  options.registerCleanup('tab navigation controller', () => navigationController.dispose());
  navigationController.initialize();

  // The tab badge follows the session's status projection, which includes side-chat input requests.
  let publishedAttention = core.session.runtime.statusAttention;
  const publishAttention = (): void => {
    const tab = runtimeRef.current();
    const attention = core.session.runtime.statusAttention;
    if (!tab || attention === publishedAttention) return;
    publishedAttention = attention;
    options.onAttentionChanged?.(tab, attention);
  };
  const unsubscribeAttention = core.session.runtime.subscribe(publishAttention);
  options.registerCleanup('tab session attention listener', () => { unsubscribeAttention(); });

  const onChanged = (change: SessionChange): void => {
    const tab = runtimeRef.current();
    if (!tab) return;
    switch (change) {
      case 'streaming':
        renderer.refreshBranchButtonState();
        options.onStreamingChanged?.(tab, state.isStreaming);
        break;
      case 'rewinding':
        renderer.refreshBranchButtonState();
        options.onRewindingChanged?.(tab, state.isRewinding);
        break;
      case 'attention': publishAttention(); break;
      case 'conversation':
        options.onConversationIdChanged?.(tab, state.currentConversationId);
        syncTabComposerPlaceholder(tab, plugin);
        break;
      case 'identity':
        promptHistoryNavigation.reset();
        ui.promptSuggestion.discard();
        options.onDraftModelChanged?.(tab, tab.draftModel);
        syncTabComposerPlaceholder(tab, plugin);
        break;
      case 'usage':
        refreshTabContextUsage(tab);
        options.onControlsChanged?.(tab);
        break;
      case 'work':
        renderer.refreshBranchButtonState();
        options.onWorkChanged?.(tab);
        break;
      case 'commands':
        invalidateTabProviderCommands(tab, core.providerCatalogResolver);
        options.onCommandContextChanged?.(tab);
        break;
      case 'settings':
        refreshTabProviderUI(tab);
        ui.roleChip.refresh();
        applyProviderUIGating(tab, plugin);
        syncComposerDropdownForProvider(tab, plugin, core.providerCatalogResolver);
        options.onControlsChanged?.(tab);
        break;
      case 'project':
        ui.projectChip.refresh();
        options.onControlsChanged?.(tab);
        break;
      case 'role':
        ui.roleChip.refresh();
        syncTabComposerPlaceholder(tab, plugin);
        options.onControlsChanged?.(tab);
        break;
      case 'tasks': backgroundTasks.refresh(); break;
      case 'agentActivity': backgroundTasks.refreshActivity(); break;
      case 'destination':
        promptHistoryNavigation.reset();
        ui.composerDropdown.setBuiltInsEnabled(sideChatController.destination === 'main');
        refreshTabProviderUI(tab);
        syncTabComposerPlaceholder(tab, plugin);
        ui.promptSuggestion.refresh();
        options.onControlsChanged?.(tab);
        break;
    }
  };
  const view = dom.messagesEl.ownerDocument.defaultView;
  if (view?.IntersectionObserver) {
    const observer = new view.IntersectionObserver(entries => {
      streamController.setViewportVisible(entries[0]?.isIntersecting ?? true);
      model.acknowledgeReviewIfVisible();
    });
    observer.observe(dom.messagesEl);
    options.registerCleanup('tab render visibility observer', () => observer.disconnect());
  }
  return {
    renderer,
    controllers: { drafts, composerSelections, inlinePrompts, conversationController, streamController,
      inputController, builtInCommandController, promptHistoryNavigation, sideChatController, backgroundTasks, fullHeight },
    presentation: {
      renderer, messagesEl: dom.messagesEl, queueIndicatorEl: dom.queueIndicatorEl,
      drafts, selections: composerSelections, builtInCommands: builtInCommandController,
      suggestions: ui.promptSuggestion,
      vaultIndex: ui.fileContextManager,
      side: { component, composerEl: dom.inputComposerEl, inputWrapperEl: dom.inputWrapper, getInputEl: () => dom.inputEl, fullHeight },
      getInputEl: () => dom.inputEl,
      getWelcomeEl: () => dom.welcomeEl,
      setWelcomeEl: element => {
        dom.welcomeEl = element;
        if (element) ui.linkedContentController.mountWelcome(element);
        else ui.linkedContentController.unmountWelcome();
      },
      getPromptParentEl: () => dom.inputContainerEl.parentElement,
      getSuppressedEl: () => dom.inputContainerEl,
      isVisible: () => dom.messagesEl.isConnected && dom.messagesEl.getClientRects().length > 0
        && dom.messagesEl.ownerDocument.visibilityState !== 'hidden',
      onChanged,
      isMultiAgentModeEnabled: () => ui.isMultiAgentModeEnabled(),
      captureResponderBaseline: (): ResponderBaselineSnapshot | null => {
        const providerId = getSessionProviderId(core, plugin);
        if (!providerId || !ProviderRegistry.isEnabled(providerId, plugin.settings)) {
          return null;
        }
        const snapshot = getSessionSettingsSnapshot(core.session.runtime, plugin);
        const model = getSessionSelectedModel(core, plugin) ?? snapshot.model;
        return {
          providerId,
          model,
          reasoning: snapshot.reasoning ?? undefined,
          permissionMode: snapshot.permissionMode,
          serviceTier: snapshot.serviceTier,
          roleId: conversationController.role.roleId ?? null,
        };
      },
      restoreResponderBaseline: async (baseline: ResponderBaselineSnapshot): Promise<boolean> => (
        await ui.applyUnifiedSelection(baseline, {
          silentBanner: true,
          temporaryDelegation: true,
        })
      ),
      applyInlineRole: async (roleId: string): Promise<boolean> => {
        const role = plugin.roles.get(roleId);
        if (!role || role.isArchived || !ProviderRegistry.isEnabled(role.providerId, plugin.settings)) {
          return false;
        }
        const snapshot = getChatSettingsSnapshot(plugin.getCommittedSettings(), role.providerId);
        const model = normalizeProviderModelSelection(
          role.providerId,
          plugin.settings,
          role.model,
        ) ?? (role.model || snapshot.model);
        return await ui.applyUnifiedSelection({
          providerId: role.providerId,
          model,
          ...(role.reasoning ? { reasoning: role.reasoning } : {}),
          ...(role.permissionMode ? { permissionMode: role.permissionMode } : {}),
          roleId: role.id,
        }, {
          silentBanner: true,
          temporaryDelegation: true,
        });
      },
    },
  };
}
