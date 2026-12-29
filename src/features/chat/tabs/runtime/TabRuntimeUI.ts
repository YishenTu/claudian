import { Notice } from 'obsidian';

import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { getHiddenCommandSet } from '@/core/providers/commands/hiddenCommands';
import {
  getProviderSettingsSnapshotWithModel,
  normalizeProviderModelSelection,
} from '@/core/providers/conversationModel';
import {
  getEnabledProviderForModel,
  getProviderForModel,
} from '@/core/providers/modelRouting';
import { profileSetupFromChat, resolveProfile } from '@/core/providers/ProfileResolution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type {
  ProviderChatUIConfig,
  ProviderId,
} from '@/core/providers/types';
import type { ProfileSelection } from '@/core/types/Profile';
import { ChatContextPresenter } from '@/features/chat/chat-context/ChatContextPresenter';
import { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { ComposerNoteShortcut } from '@/features/chat/composer/ComposerNoteShortcut';
import { ComposerPromptSuggestion } from '@/features/chat/composer/ComposerPromptSuggestion';
import { FileContextManager } from '@/features/chat/composer/FileContextManager';
import { ImageContextManager } from '@/features/chat/composer/ImageContextManager';
import { MainChatComposerDropdown } from '@/features/chat/composer/MainChatComposerDropdown';
import { installTextareaSizing } from '@/features/chat/composer/textareaSizing';
import { createInputToolbar } from '@/features/chat/composer/toolbar/InputToolbar';
import { readEligibleActiveNote } from '@/features/chat/linked-content/activeNote';
import { LinkedContentPickerSource } from '@/features/chat/linked-content/LinkedContentPickerSource';
import { NavigationSidebar } from '@/features/chat/navigation/NavigationSidebar';
import { getSessionProviderId } from '@/features/chat/sessions/sessionProvider';
import { getSessionCapabilities, getSessionChatUIConfig, getSessionSelectedModel, getSessionSettingsSnapshot, type SessionSettingsSnapshot, updateSessionReasoning } from '@/features/chat/sessions/sessionSettings';
import type { SideChatController } from '@/features/chat/side-chat/SideChatController';
import type {
  PublishedTabRuntimeRef,
  TabRuntimeConstructionContext,
  TabRuntimeCore,
} from '@/features/chat/tabs/runtime/TabRuntimeConstruction';
import { TabModelSelectionCoordinator } from '@/features/chat/tabs/TabModelSelectionCoordinator';
import { syncTabProviderServices } from '@/features/chat/tabs/tabProviderLifecycle';
import { applyProviderUIGating, refreshTabProviderUI, syncComposerDropdownForProvider, updateTabPermissionMode, updateTabServiceTier } from '@/features/chat/tabs/tabProviderUI';
import type {
  ProviderCatalogInfo,
  TabUIComponents,
} from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';
import { ProfileEditor } from '@/shared/profiles/ProfileEditor';
import { describeProfile, profileModels } from '@/shared/profiles/profileOptions';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';

function buildContextManagers(
  options: TabRuntimeConstructionContext,
  core: TabRuntimeCore,
  contextTray: ComposerContextTray,
  onUserModified: () => void,
  runtimeRef: PublishedTabRuntimeRef,
): Pick<
  TabUIComponents,
  'fileContextManager' | 'imageContextManager' | 'linkedContentController'
> {
  const { dom } = core;
  const { plugin } = options;
  const fileContextManager = new FileContextManager(options.mentionDataProvider, {
    profiles: plugin.profiles,
    getConversationList: () => plugin.getConversationList(),
    getCurrentConversationId: () => runtimeRef.current()?.conversationId,
  });
  options.registerCleanup('tab file context manager', () => fileContextManager.destroy());
  const linkedContentController = core.session.runtime.model.linkedContentController;
  const imageContextManager = new ImageContextManager(
    plugin.app.keymap,
    dom.inputContainerEl,
    dom.inputEl,
    { onUserImagesChanged: () => {
      onUserModified();
      runtimeRef.current()?.controllers.drafts.handleUserEdit();
    } },
    dom.contextRowEl,
    contextTray,
  );
  options.registerCleanup('tab image context manager', () => imageContextManager.destroy());
  return { fileContextManager, imageContextManager, linkedContentController };
}

function buildComposerDropdown(
  core: TabRuntimeCore,
  providerId: ProviderId | null,
  fileContextManager: FileContextManager,
  options: TabRuntimeConstructionContext,
  getHiddenCommands?: () => Set<string>,
  catalogInfo?: ProviderCatalogInfo,
  onVisibilityChange?: () => void,
): MainChatComposerDropdown {
  const { dom } = core;
  const dropdown = new MainChatComposerDropdown(
    dom.inputContainerEl,
    dom.inputEl,
    fileContextManager,
    {
      providerId,
      hiddenCommands: getHiddenCommands?.() ?? new Set(),
      providerConfig: catalogInfo?.config,
      providerDiscovery: catalogInfo?.discovery,
      onVisibilityChange,
    },
  );
  options.registerCleanup('tab composer dropdown', () => dropdown.destroy());
  return dropdown;
}

function buildInputToolbar(
  core: TabRuntimeCore,
  options: TabRuntimeConstructionContext,
  runtimeRef: PublishedTabRuntimeRef,
  onUserModified: () => void,
): ReturnType<typeof createInputToolbar> {
  const { dom } = core;
  const { plugin } = options;

  const inputToolbar = dom.inputWrapper.createDiv({ cls: 'claudian-input-toolbar' });

  const blankTabUIConfigProxy = (): ProviderChatUIConfig => {
    const baseConfig = getSessionChatUIConfig(core, plugin);
    return {
      ...baseConfig,
      getModelOptions: (settings: Record<string, unknown>) =>
        getProviderPickerModelOptions(() => settings),
    };
  };

  const { runtime } = core.session;
  const conversation = runtime.model.conversationController;
  const modelSelection = new TabModelSelectionCoordinator({
    isOwnerLive: () => {
      const tab = runtimeRef.current();
      return tab !== null && options.isRuntimeLive(tab);
    },
    canSelectDraft: () => conversation.context.phase === 'editable',
    getProviderId: () => core.providerId,
    applyTarget: target => {
      const { providerId, model } = target;
      const switching = providerId !== core.providerId;
      if ('id' in target) {
        runtime.selectDraftProfile(target);
        runtimeRef.requirePublished().ui.permissionToggle.updateDisplay();
      } else {
        runtime.selectDraft(providerId, model);
      }
      if (switching) {
        syncTabProviderServices(core, core.services);
        runtimeRef.requirePublished().ui.composerDropdown.clearProviderCatalog();
      }
    },
    captureRollback: targetProvider => {
      const { providerId, draftModel } = core;
      const { profileId } = conversation.context;
      // Only the destination's choices can be overwritten during this transition.
      const choices = runtime.draftSelections?.get(targetProvider);
      return () => {
        const tab = runtimeRef.requirePublished();
        if (choices) runtime.draftSelections?.set(targetProvider, choices);
        else runtime.draftSelections?.delete(targetProvider);
        runtime.selectDraft(providerId, draftModel, profileId ?? null);
        syncTabProviderServices(core, core.services);
        syncComposerDropdownForProvider(tab, plugin, core.providerCatalogResolver);
        refreshTabProviderUI(tab);
        applyProviderUIGating(tab, plugin);
      };
    },
    initializeProvider: async (providerId) => {
      await options.onProviderChanged?.(runtimeRef.requirePublished(), providerId);
    },
  });

  /** Side chat owns an in-memory settings projection while it is selected. */
  const getSelectedSideChat = (): SideChatController | null => {
    const tab = runtimeRef.current();
    if (!tab) return null;
    const sideChat = tab.controllers.sideChatController;
    return sideChat.destination === 'side' ? sideChat : null;
  };

  const applySideSetting = (
    patch: Parameters<SideChatController['updateSideSettings']>[0],
  ): boolean => {
    const sideChat = getSelectedSideChat();
    if (!sideChat) return false;
    sideChat.updateSideSettings(patch);
    const tab = runtimeRef.requirePublished();
    tab.ui.modelSelector.updateDisplay();
    tab.ui.permissionToggle.updateDisplay();
    return true;
  };

  const selectBlank = async (choice: string | ProfileSelection): Promise<void> => {
    const tab = runtimeRef.requirePublished();
    const target = typeof choice === 'string'
      ? { model: choice, providerId: getEnabledProviderForModel(choice, plugin.settings), intent: plugin.chatModelSelection.beginIntent() }
      : choice;
    const { model, providerId: newProvider } = target;
    const request = modelSelection.beginRequest();
    if (!newProvider) {
      new Notice(t('chat.modelPicker.unavailable'));
      tab.ui.modelSelector.updateDisplay();
      return;
    }
    const result = await modelSelection.selectBlank(
      request, 'intent' in target ? { providerId: newProvider, model } : target,
    );
    if (result.status === 'superseded') return;

    const isSelectionTargetCurrent = (): boolean => (
      result.isCurrent()
      && options.isRuntimeLive(tab)
      && tab.conversationId === null
      && tab.providerId === newProvider
      && tab.draftModel === model
    );
    if (!isSelectionTargetCurrent()) return;

    if ('intent' in target) {
      const didCommit = await plugin.chatModelSelection.commitIntent(
        target.intent, { providerId: newProvider, model }, isSelectionTargetCurrent,
      );
      if (!didCommit || !isSelectionTargetCurrent()) return;
    }

    const uiConfig = ProviderRegistry.getChatUIConfig(newProvider);
    syncComposerDropdownForProvider(tab, plugin, core.providerCatalogResolver);
    onUserModified();
    options.onDraftModelChanged?.(tab, tab.draftModel);
    await uiConfig.prepareModelMetadata?.(
      model,
      getProviderSettingsSnapshotWithModel(plugin.settings, newProvider, model),
      { plugin: plugin.providerHost },
    );
    if (!isSelectionTargetCurrent()) return;
    refreshTabProviderUI(tab);
    applyProviderUIGating(tab, plugin);
  };

  const toolbarComponents = createInputToolbar(inputToolbar, {
    accountUsageHost: plugin,
    getProviderId: () => getSessionProviderId(core, plugin),
    getProfileRow: () => {
      if (getSelectedSideChat()) return null;
      const { profileId, phase } = conversation.context;
      const current = plugin.profiles.get(profileId);
      if (phase !== 'editable') return current && { current };
      const profiles = plugin.profiles.list();
      if (!profiles.length) return null;
      return {
        current,
        options: () => {
          const models = profileModels(plugin.settings);
          return profiles.map(profile => {
            const { icon, detail, setup } = describeProfile(plugin.settings, profile, models);
            return { id: profile.id, name: profile.name, providerId: profile.providerId, icon, detail, disabled: !setup };
          });
        },
        select: async id => {
          const tab = runtimeRef.requirePublished();
          if (!options.isRuntimeLive(tab) || getSelectedSideChat() || conversation.context.phase !== 'editable') return;
          if (!id) {
            conversation.selectProfile(undefined);
            onUserModified();
            return;
          }
          const profile = plugin.profiles.get(id);
          if (!profile) return;
          const result = resolveProfile(plugin.settings, profile);
          if (result.status === 'available') await selectBlank({ ...result.setup, id });
        },
        add: () => {
          const snapshot = getSessionSettingsSnapshot(core.session.runtime, plugin);
          const providerId = core.providerId;
          new ProfileEditor(plugin, providerId && snapshot.model ? profileSetupFromChat(providerId, snapshot) : undefined).open();
        },
        manage: () => plugin.openSettings('profiles'),
      };
    },
    getUIConfig: () => {
      if (core.conversationId === null) {
        return blankTabUIConfigProxy();
      }
      return getSessionChatUIConfig(core, plugin);
    },
    getCapabilities: () => getSessionCapabilities(core, plugin),
    getEffortReturnPoints: () => (getSelectedSideChat()?.runtime ?? core.session.runtime).effortReturnPoints,
    getSettings: () => {
      const base = getSessionSettingsSnapshot(core.session.runtime, plugin);
      const sideSettings = getSelectedSideChat()?.runtime?.settings;
      if (!sideSettings) return base;
      return { ...base, ...sideSettings };
    },
    getEnvironmentVariables: () => plugin.getActiveEnvironmentVariables(),
    onModelChange: async (model: string) => {
      const tab = runtimeRef.requirePublished();
      if (!options.isRuntimeLive(tab)) return;
      const sideChat = getSelectedSideChat();
      if (sideChat) {
        // Enabled-model checks still apply; a side selection never substitutes one.
        if (getEnabledProviderForModel(model, plugin.settings) !== sideChat.runtime?.providerId) {
          new Notice('Cannot switch provider inside a side chat.');
          tab.ui.modelSelector.updateDisplay();
          return;
        }
        const next = getChatSettingsSnapshot(plugin.settings, sideChat.runtime.providerId, model);
        applySideSetting({ model: next.model, reasoning: next.reasoning });
        return;
      }
      if (tab.conversationId === null) {
        await selectBlank(model);
        return;
      }

      const boundProvider = tab.providerId;
      const modelProvider = getProviderForModel(model, plugin.settings);
      if (!boundProvider || modelProvider !== boundProvider) {
        new Notice('Cannot switch provider on a bound session. Start a new conversation instead.');
        tab.ui.modelSelector.updateDisplay();
        return;
      }
      const selectionIntent = plugin.chatModelSelection.beginIntent();
      const request = modelSelection.beginRequest();
      const conversationId = tab.conversationId;

      const uiConfig: ProviderChatUIConfig = getSessionChatUIConfig(tab, plugin);
      const normalizedModel = normalizeProviderModelSelection(
        boundProvider,
        plugin.settings,
        model,
      ) ?? model;
      const providerSettings = getChatSettingsSnapshot(
        plugin.settings,
        boundProvider,
        normalizedModel,
      ) as SessionSettingsSnapshot;

      const isSelectionTargetCurrent = (): boolean => (
        options.isRuntimeLive(tab)
        && tab.conversationId === conversationId
        && tab.providerId === boundProvider
        && modelSelection.isCurrent(request)
      );
      if (!isSelectionTargetCurrent()) return;

      // A bound conversation's model is its persisted selectedModel (also switched by session messages); blank-tab models change through session identity.
      if (normalizedModel !== getSessionSelectedModel(tab, plugin)) tab.ui.promptSuggestion.discard();
      await plugin.updateConversation(conversationId, {
        selectedModel: normalizedModel,
      });
      if (!isSelectionTargetCurrent()) return;

      onUserModified();
      const didCommit = await plugin.chatModelSelection.commitIntent(
        selectionIntent,
        { providerId: boundProvider, model: normalizedModel },
        isSelectionTargetCurrent,
      );
      if (!didCommit || !isSelectionTargetCurrent()) return;

      await uiConfig.prepareModelMetadata?.(
        normalizedModel,
        providerSettings,
        { plugin: plugin.providerHost },
      );
      if (!isSelectionTargetCurrent()) return;
      tab.ui.modelSelector.updateDisplay();
    },
    onEffortLevelChange: async (effort: string) => {
      if (applySideSetting({ reasoning: effort })) return;
      const tab = runtimeRef.requirePublished();
      await updateSessionReasoning(tab.session.runtime, plugin, effort);
      onUserModified();
    },
    onServiceTierChange: async (serviceTier: string) => {
      if (applySideSetting({ serviceTier })) return;
      const tab = runtimeRef.requirePublished();
      await updateTabServiceTier(tab, plugin, serviceTier);
      onUserModified();
    },
    onPermissionModeChange: async (mode: string) => {
      if (applySideSetting({ permissionMode: mode })) return;
      const tab = runtimeRef.requirePublished();
      await updateTabPermissionMode(tab, plugin, mode);
      onUserModified();
    },
  });
  options.registerCleanup(
    'tab input toolbar menus',
    () => toolbarComponents.menus.destroy(),
  );
  return toolbarComponents;
}

export function buildTabRuntimeUI(
  core: TabRuntimeCore,
  options: TabRuntimeConstructionContext,
  runtimeRef: PublishedTabRuntimeRef,
): TabUIComponents {
  const { dom } = core;
  const { plugin } = options;
  const onUserModified = (): void => {
    runtimeRef.requirePublished().session.claimUserOwnership();
  };
  options.registerCleanup(
    'tab textarea sizing',
    installTextareaSizing(dom.inputEl),
  );
  const contextTray = new ComposerContextTray(dom.contextRowEl, {
    onDidChange: () => {
      runtimeRef.current()?.ui.promptSuggestion.refresh();
    },
  });
  options.registerCleanup('tab composer context tray', () => contextTray.destroy());
  const contextManagers = buildContextManagers(
    options,
    core,
    contextTray,
    onUserModified,
    runtimeRef,
  );
  // The session's own conversation owner, so the context is right before the runtime is published (draft handoff).
  const { model } = core.session.runtime;
  options.registerCleanup('tab Linked content presentation', () => model.linkedContentController.detachPresentation());
  const chatContext = new ChatContextPresenter({
    plugin,
    conversation: model.conversationController,
    linkedContent: model.linkedContentController,
    pickerSource: new LinkedContentPickerSource(contextManagers.fileContextManager),
    getConversationId: () => model.state.currentConversationId,
    rowEl: dom.chatContextEl,
    footerEl: dom.inputContainerEl,
    onChanged: () => {
      const tab = runtimeRef.current();
      if (tab) options.onContextChanged?.(tab);
    },
  });
  options.registerCleanup('tab chat context', () => chatContext.destroy());
  const contextObserver = new ResizeObserver(() => chatContext.fit());
  options.registerCleanup('tab chat context resize observer', () => contextObserver.disconnect());
  contextObserver.observe(dom.chatContextEl);

  const toolbar = buildInputToolbar(core, options, runtimeRef, onUserModified);
  const catalogInfo = core.providerCatalogResolver();
  const composerDropdown = buildComposerDropdown(
    core,
    getSessionProviderId(core, plugin),
    contextManagers.fileContextManager,
    options,
    () => getHiddenCommandSet(plugin.settings),
    catalogInfo,
    () => {
      const tab = runtimeRef.current();
      tab?.ui.promptSuggestion.refresh();
      // A chosen suggestion changes the text without an input event, then closes the dropdown.
      tab?.controllers.sideChatController.handleComposerInput();
    },
  );
  const navigationSidebar = new NavigationSidebar(
    dom.messagesWrapperEl,
    dom.messagesEl,
    () => runtimeRef.current()?.renderer.getDirectoryEntries() ?? [],
  );
  options.registerCleanup('tab navigation sidebar', () => navigationSidebar.destroy());

  const ui: TabUIComponents = {
    promptSuggestion: new ComposerPromptSuggestion(dom.inputEl, () => {
      const tab = runtimeRef.current();
      return !!tab && tab.controllers.sideChatController.destination === 'main'
        && !contextTray.hasContent
        && !composerDropdown.isVisible()
        && !tab.controllers.builtInCommandController.isResumeDropdownVisible();
    }, dom.inputContainerEl),
    noteShortcut: new ComposerNoteShortcut(dom.inputEl, dom.inputContainerEl, {
      readNotePath: () => readEligibleActiveNote(plugin.app, plugin.settings.excludedTags)?.path ?? null,
      isSideChat: () => core.session.runtime.sideChat.destination === 'side',
    }),
    contextTray,
    ...contextManagers,
    modelSelector: toolbar.modelSelector,
    permissionToggle: toolbar.permissionToggle,
    composerDropdown,
    contextUsageMeter: toolbar.contextUsageMeter,
    toolbarMenus: toolbar.menus,
    navigationSidebar,
    chatContext,
  };
  ui.noteShortcut.refresh();
  options.registerCleanup('tab prompt suggestion', () => ui.promptSuggestion.destroy());

  const resizeObserver = new ResizeObserver(() => {
    navigationSidebar.updateVisibility();
  });
  options.registerCleanup('tab navigation resize observer', () => resizeObserver.disconnect());
  resizeObserver.observe(dom.messagesEl);
  return ui;
}
