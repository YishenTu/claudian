import { type Component, setIcon } from 'obsidian';

import { detectSideChatCommand, isSideChatCommandSupported } from '@/core/commands/builtInCommands';
import { BackgroundTasksControl } from '@/features/chat/background-tasks/BackgroundTasksControl';
import { collectLinkedSessions, stopLinkedSession } from '@/features/chat/background-tasks/LinkedSession';
import { PromptHistoryNavigation } from '@/features/chat/composer/PromptHistoryNavigation';
import { BrowserSelectionController } from '@/features/chat/input/BrowserSelectionController';
import { BuiltInCommandController } from '@/features/chat/input/BuiltInCommandController';
import { CanvasSelectionController } from '@/features/chat/input/CanvasSelectionController';
import { ComposerSelections } from '@/features/chat/input/ComposerSelections';
import { appendQuoteToComposer, formatSelectionQuote, MessageQuoteController } from '@/features/chat/input/MessageQuoteController';
import { SelectionController } from '@/features/chat/input/SelectionController';
import { NavigationController } from '@/features/chat/navigation/NavigationController';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { runKey } from '@/features/chat/rendering/subagents/transcriptAgents';
import { handleForkRequest } from '@/features/chat/sessions/SessionForkSource';
import type { SessionChange } from '@/features/chat/sessions/SessionModel';
import { getSessionCapabilities } from '@/features/chat/sessions/sessionSettings';
import { FullHeightLease } from '@/features/chat/state/FullHeightLease';
import type { TabManagerViewHost } from '@/features/chat/tabs/ChatTab';
import type { PublishedTabRuntimeRef, TabRuntimeConstructionContext, TabRuntimeControllerBundle, TabRuntimeCore } from '@/features/chat/tabs/runtime/TabRuntimeConstruction';
import { cancelSelectedDestinationTurn, hasCancellableSelectedWork } from '@/features/chat/tabs/TabInputEvents';
import { applyProviderUIGating, invalidateTabProviderCommands, refreshTabContextUsage, refreshTabProviderUI, syncComposerDropdownForProvider, toggleTabServiceTier } from '@/features/chat/tabs/tabProviderUI';
import type { TabUIComponents } from '@/features/chat/tabs/types';
import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';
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
  const linkedSessions = () => collectLinkedSessions(plugin, sessionRuntime.conversationId);
  const backgroundTasks = new BackgroundTasksControl(dom.inputComposerEl, {
    getTasks: () => model.listBackgroundTasks(linkedSessions()),
    stop: ({ origin }) => {
      if (origin.kind === 'provider') return sessionRuntime.stopBackgroundTask(origin.taskId);
      if (origin.kind === 'session') return stopLinkedSession(plugin, origin.sessionId);
      return Promise.reject(new Error('An agent only the transcript records cannot be stopped.'));
    },
    openSession: id => { if (isRuntimeLive(runtimeRef.requirePublished())) void openConversation(id); },
    getAgent: identity => model.transcriptAgent(identity),
    getNestedAgent: (parent, toolCallId) => model.nestedAgent(parent, toolCallId),
    resolveAgentCall: (toolCall, siblings) => model.resolveAgentCall(toolCall, siblings),
    attachContent: rootEl => renderer.createContentSurface(rootEl),
    getProgress: toolCallId => model.subagentManager.getProgress(toolCallId),
    clearFinished: () => model.clearFinished(linkedSessions()),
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
    sideChat: {
      label: t('chat.sideChat.title'),
      isAvailable: () => isSideChatCommandSupported(getSessionCapabilities(core, plugin)),
      onAsk: (text) => {
        runtimeRef.requirePublished().session.claimUserOwnership();
        const quote = formatSelectionQuote(text);
        conversationController.cancelBranchDraft();
        sideChatController.expand();
        // Without a side chat the command starts one when sent; a pending command takes further quotes.
        if (sideChatController.destination === 'side' || detectSideChatCommand(dom.inputEl.value)) {
          appendQuoteToComposer(dom.inputEl, quote);
        } else {
          drafts.restore('main', { content: `/side ${quote}\n\n` }, { merge: true, focus: true, notify: true });
        }
      },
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


  const { drafts } = core.session.runtime;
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
    onScrollUp: () => renderer.follow.pause(),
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

  // A visible counterpart to Escape: it stops the same work Escape would.
  const toolbarEl = dom.inputWrapper.querySelector<HTMLElement>(':scope > .claudian-input-toolbar') ?? dom.inputWrapper;
  const stopButton = toolbarEl.createEl('button', {
    cls: 'claudian-composer-stop',
    attr: { type: 'button', 'aria-label': t('chat.busyIndicator.stop') },
  });
  setIcon(stopButton, 'square');
  stopButton.hidden = true;
  stopButton.addEventListener('click', () => {
    const tab = runtimeRef.current();
    if (tab && isRuntimeLive(tab)) cancelSelectedDestinationTurn(tab);
  });
  const refreshStopButton = (): void => {
    const tab = runtimeRef.current();
    stopButton.hidden = !tab || !hasCancellableSelectedWork(tab);
  };
  const unsubscribeStop = core.session.runtime.subscribe(refreshStopButton);
  options.registerCleanup('tab composer stop listener', () => { unsubscribeStop(); });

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
      case 'conversation': options.onConversationIdChanged?.(tab, state.currentConversationId); break;
      case 'identity':
        promptHistoryNavigation.reset();
        ui.promptSuggestion.discard();
        options.onDraftModelChanged?.(tab, tab.draftModel);
        break;
      case 'usage': refreshTabContextUsage(tab); break;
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
        applyProviderUIGating(tab, plugin);
        syncComposerDropdownForProvider(tab, plugin, core.providerCatalogResolver);
        break;
      case 'draftContext':
        ui.projectChip.refresh();
        ui.modelSelector.updateDisplay();
        break;
      case 'tasks': backgroundTasks.refresh(); break;
      case 'agentActivity': backgroundTasks.refreshActivity(); break;
      case 'destination':
        promptHistoryNavigation.reset();
        ui.composerDropdown.setBuiltInsEnabled(sideChatController.destination === 'main');
        refreshTabProviderUI(tab);
        ui.promptSuggestion.refresh();
        break;
    }
  };
  const unbindVisibility = bindToOwnerDocument(dom.messagesEl, doc => {
    const onVisible = () => {
      if (doc.visibilityState === 'hidden') return;
      model.acknowledgeReviewIfVisible();
      model.scheduleReplyRead();
    };
    const view = doc.defaultView;
    const observer = view?.IntersectionObserver && new view.IntersectionObserver(entries => {
      const visible = entries[0]?.isIntersecting ?? true;
      streamController.setViewportVisible(visible);
      if (visible) onVisible();
    });
    observer?.observe(dom.messagesEl);
    doc.addEventListener('visibilitychange', onVisible);
    return () => {
      doc.removeEventListener('visibilitychange', onVisible);
      observer?.disconnect();
    };
  });
  options.registerCleanup('tab render visibility observer', unbindVisibility);
  return {
    renderer,
    controllers: { drafts, composerSelections, inlinePrompts, conversationController, streamController,
      inputController, builtInCommandController, promptHistoryNavigation, sideChatController, backgroundTasks, fullHeight },
    presentation: {
      renderer, messagesEl: dom.messagesEl, queueIndicatorEl: dom.queueIndicatorEl,
      composer: {
        getInput: () => dom.inputEl,
        getImages: () => ui.imageContextManager,
        getDestination: () => sideChatController.destination,
        onShown: () => sideChatController.handleComposerInput(),
      },
      selections: composerSelections, builtInCommands: builtInCommandController,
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
    },
  };
}
