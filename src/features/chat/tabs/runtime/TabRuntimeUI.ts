import { Notice } from 'obsidian';

import { findRoleMentionTokens } from '@/core/prompt/rolePrompt';
import { getHiddenCommandSet } from '@/core/providers/commands/hiddenCommands';
import {
  getProviderSettingsSnapshotWithModel,
  normalizeProviderModelSelection,
} from '@/core/providers/conversationModel';
import { getEnabledProviderForModel } from '@/core/providers/modelRouting';
import { toProviderRuntimeModelId } from '@/core/providers/modelSelection';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type {
  ProviderChatUIConfig,
  ProviderId,
} from '@/core/providers/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { ComposerInfoRow } from '@/features/chat/composer/ComposerInfoRow';
import { ComposerPromptSuggestion } from '@/features/chat/composer/ComposerPromptSuggestion';
import { FileContextManager } from '@/features/chat/composer/FileContextManager';
import { ImageContextManager } from '@/features/chat/composer/ImageContextManager';
import { MainChatComposerDropdown } from '@/features/chat/composer/MainChatComposerDropdown';
import { installTextareaSizing } from '@/features/chat/composer/textareaSizing';
import { createInputToolbar } from '@/features/chat/composer/toolbar/InputToolbar';
import { NavigationSidebar } from '@/features/chat/navigation/NavigationSidebar';
import { ProjectChip } from '@/features/chat/projects/ProjectChip';
import { projectColorClasses } from '@/features/chat/projects/projectColor';
import { DEFAULT_ROLE_ICON, RoleChip } from '@/features/chat/roles/RoleChip';
import { createConversationExecutionBinding } from '@/features/chat/sessions/sessionExecution';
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
import { applyProviderUIGating, refreshTabProviderUI, syncComposerDropdownForProvider, syncTabComposerPlaceholder, updateTabPermissionMode, updateTabServiceTier } from '@/features/chat/tabs/tabProviderUI';
import type {
  ProviderCatalogInfo,
  TabUIComponents,
  UnifiedTabSelection,
  UnifiedTabSelectionOptions,
} from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';

function buildRelayTargetLabel(
  plugin: ChatFeatureHost,
  providerId: ProviderId,
  model: string,
  roleId?: string | null,
): string {
  const parts: string[] = [];
  const role = roleId ? plugin.roles.get(roleId) : null;
  if (role && !role.isArchived) parts.push(role.name);
  if (model) {
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const snapshot = getChatSettingsSnapshot(plugin.getCommittedSettings(), providerId);
    const envVars = plugin.getActiveEnvironmentVariables(providerId);
    const runtimeModel = toProviderRuntimeModelId(providerId, model);
    const option = uiConfig.getModelOptions({
      ...snapshot,
      ...(envVars ? { environmentVariables: envVars } : {}),
    }).find(item => item.value === model || toProviderRuntimeModelId(providerId, item.value) === runtimeModel);
    parts.push(option?.label ?? model);
  }
  const providerName = ProviderRegistry.getRegisteredProviderIds().includes(providerId)
    ? ProviderRegistry.getProviderDisplayName(providerId)
    : providerId;
  parts.push(providerName);
  return parts.join(' · ');
}

function buildContextManagers(
  options: TabRuntimeConstructionContext,
  core: TabRuntimeCore,
  contextTray: ComposerContextTray,
  infoRow: ComposerInfoRow,
  onUserModified: () => void,
  runtimeRef: PublishedTabRuntimeRef,
): Pick<
  TabUIComponents,
  'fileContextManager' | 'imageContextManager' | 'linkedContentController'
> & { syncRoleMentionResolver: () => void } {
  const { dom } = core;
  const { plugin } = options;
  const isMultiAgentModeEnabled = (): boolean => options.isMultiAgentModeEnabled?.() ?? false;
  const resolveEligibleRoles = () => {
    const settings = plugin.getCommittedSettings() as unknown as Record<string, unknown>;
    return plugin.roles.list()
      .filter(role => !role.isArchived && ProviderRegistry.isEnabled(role.providerId, settings));
  };
  const resolveRoleMenuItems = () => {
    if (!isMultiAgentModeEnabled()) return [];
    return resolveEligibleRoles()
      .map((role) => {
        const providerName = ProviderRegistry.getProviderDisplayName(role.providerId);
        const uiConfig = ProviderRegistry.getChatUIConfig(role.providerId);
        const snapshot = getChatSettingsSnapshot(plugin.getCommittedSettings(), role.providerId);
        const envVars = plugin.getActiveEnvironmentVariables(role.providerId);
        const option = uiConfig.getModelOptions({
          ...snapshot,
          ...(envVars ? { environmentVariables: envVars } : {}),
        }).find(item => item.value === role.model);
        const modelLabel = option?.label ?? role.model;
        return {
          id: `role:${role.id}`,
          kind: 'value' as const,
          className: ['is-role-mention', ...projectColorClasses(role.color)].join(' '),
          icon: role.icon ?? DEFAULT_ROLE_ICON,
          label: role.name,
          detail: `${modelLabel} · ${providerName}`,
          replacement: `@${role.name} `,
          roleId: role.id,
          searchText: `${role.name} ${modelLabel} ${providerName} ${role.description}`,
        };
      });
  };
  const syncRoleMentionResolver = (): void => {
    if (!isMultiAgentModeEnabled()) {
      dom.inputEl.setRoleMentionResolver?.(null);
      return;
    }
    dom.inputEl.setRoleMentionResolver?.((text, wasChip) =>
      findRoleMentionTokens(text, resolveEligibleRoles(), {
        isExistingChip: (index, length) => wasChip(index, index + length),
      }).map(match => ({
        index: match.index,
        fullMatch: match.fullMatch,
        label: match.role.name,
        icon: match.role.icon ?? DEFAULT_ROLE_ICON,
        iconClassName: projectColorClasses(match.role.color).join(' '),
      })),
    );
  };
  syncRoleMentionResolver();

  const fileContextManager = new FileContextManager(
    options.mentionDataProvider,
    {
      getConversationList: () => plugin.getConversationList(),
      getCurrentConversationId: () => runtimeRef.current()?.conversationId,
    },
    {
      getRoleItems: resolveRoleMenuItems,
    },
  );
  const unsubscribeRoles = plugin.roles.onChanged(() => {
    fileContextManager.getMentionSource().invalidate();
    syncRoleMentionResolver();
    const tab = runtimeRef.current();
    if (tab) {
      tab.ui.roleChip.refresh();
      syncTabComposerPlaceholder(tab, plugin);
      tab.controllers.inputController.updateDraftRelayPreview();
    }
  });
  options.registerCleanup('tab role mention listener', unsubscribeRoles);
  options.registerCleanup('tab file context manager', () => fileContextManager.destroy());
  const linkedContentController = core.session.runtime.model.linkedContentController;
  options.registerCleanup('tab Linked content presentation', () => {
    linkedContentController.unmountWelcome();
    linkedContentController.unmountInfoRow();
  });
  linkedContentController.mountInfoRow(infoRow);
  if (dom.welcomeEl) linkedContentController.mountWelcome(dom.welcomeEl);
  const imageContextManager = new ImageContextManager(
    plugin.app.keymap,
    dom.inputContainerEl,
    dom.inputEl,
    { onUserImagesChanged: onUserModified },
    dom.contextRowEl,
    contextTray,
  );
  options.registerCleanup('tab image context manager', () => imageContextManager.destroy());
  return { fileContextManager, imageContextManager, linkedContentController, syncRoleMentionResolver };
}

function buildComposerDropdown(
  core: TabRuntimeCore,
  providerId: ProviderId | null,
  fileContextManager: FileContextManager,
  options: TabRuntimeConstructionContext,
  getHiddenCommands?: () => Set<string>,
  catalogInfo?: ProviderCatalogInfo,
  onVisibilityChange?: () => void,
  onReplacementApplied?: () => void,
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
      onReplacementApplied,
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
): ReturnType<typeof createInputToolbar> & {
  applyUnifiedSelection: (
    selection: UnifiedTabSelection,
    selectionOptions?: UnifiedTabSelectionOptions,
  ) => Promise<boolean>;
} {
  const { dom } = core;
  const { plugin } = options;

  const inputToolbar = dom.inputWrapper.createDiv({ cls: 'claudian-input-toolbar' });

  const multiProviderUIConfigProxy = (): ProviderChatUIConfig => {
    const baseConfig = getSessionChatUIConfig(core, plugin);
    return {
      ...baseConfig,
      getModelOptions: () => getProviderPickerModelOptions((providerId) => {
        const snapshot = getChatSettingsSnapshot(plugin.getCommittedSettings(), providerId);
        const envVars = plugin.getActiveEnvironmentVariables(providerId);
        return {
          ...snapshot,
          ...(envVars ? { environmentVariables: envVars } : {}),
        };
      }),
    };
  };

  const modelSelection = new TabModelSelectionCoordinator({
    isOwnerLive: () => {
      const tab = runtimeRef.current();
      return tab !== null && options.isRuntimeLive(tab);
    },
    readDraft: () => ({
      providerId: core.providerId,
      model: core.draftModel,
    }),
    applyModel: (model) => {
      core.session.selectDraft(core.providerId, model);
    },
    applyProviderTarget: ({ providerId, model }) => {
      core.session.selectDraft(providerId, model);
      syncTabProviderServices(core, core.services);
      runtimeRef.requirePublished().ui.composerDropdown.clearProviderCatalog();
    },
    restoreDraft: ({ providerId, model }) => {
      const tab = runtimeRef.requirePublished();
      core.session.selectDraft(providerId, model);
      syncTabProviderServices(core, core.services);
      syncComposerDropdownForProvider(tab, plugin, core.providerCatalogResolver);
      refreshTabProviderUI(tab);
      applyProviderUIGating(tab, plugin);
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
    tab.ui.effortSelector.updateDisplay();
    tab.ui.permissionToggle.updateDisplay();
    tab.ui.serviceTierToggle.updateDisplay();
    return true;
  };

  const selectModelWithProvider = async (
    targetProviderId: ProviderId,
    model: string,
    roleOverride?: string | null,
    selectionOptions?: UnifiedTabSelectionOptions,
  ): Promise<boolean> => {
    const tab = runtimeRef.requirePublished();
    if (!options.isRuntimeLive(tab)) return false;

    const sideChat = getSelectedSideChat();
    if (sideChat) {
      if (targetProviderId !== sideChat.runtime?.providerId) {
        new Notice('Cannot switch provider inside a side chat.');
        tab.ui.modelSelector.updateDisplay();
        return false;
      }
      const next = getChatSettingsSnapshot(plugin.settings, sideChat.runtime.providerId, model);
      applySideSetting({ model: next.model, reasoning: next.reasoning });
      return true;
    }

    if (!selectionOptions?.temporaryDelegation) {
      tab.controllers.inputController.clearDelegatedBaseline();
    }

    if (tab.conversationId === null) {
      if (!ProviderRegistry.isEnabled(targetProviderId, plugin.settings)) {
        new Notice('Select an available model in Claudian settings.');
        tab.ui.modelSelector.updateDisplay();
        return false;
      }
      const selectionIntent = selectionOptions?.temporaryDelegation
        ? null
        : plugin.chatModelSelection.beginIntent();
      const request = modelSelection.beginRequest();
      const result = await modelSelection.selectBlank(request, {
        providerId: targetProviderId,
        model,
      });
      if (result.status === 'superseded') return false;

      const isSelectionTargetCurrent = (): boolean => (
        result.isCurrent()
        && options.isRuntimeLive(tab)
        && tab.conversationId === null
        && tab.providerId === targetProviderId
        && tab.draftModel === model
      );
      if (!isSelectionTargetCurrent()) return false;

      const uiConfig = ProviderRegistry.getChatUIConfig(targetProviderId);
      const didCommit = selectionIntent
        ? await plugin.chatModelSelection.commitIntent(
          selectionIntent,
          { providerId: targetProviderId, model },
          isSelectionTargetCurrent,
        )
        : true;
      if (!didCommit || !isSelectionTargetCurrent()) return false;

      syncComposerDropdownForProvider(tab, plugin, core.providerCatalogResolver);
      onUserModified();
      options.onDraftModelChanged?.(tab, tab.draftModel);
      await uiConfig.prepareModelMetadata?.(
        model,
        getProviderSettingsSnapshotWithModel(plugin.settings, targetProviderId, model),
        { plugin: plugin.providerHost },
      );
      if (roleOverride !== undefined) {
        tab.controllers.conversationController.selectRole(roleOverride);
      }
      if (!isSelectionTargetCurrent()) return false;
      tab.ui.effortSelector.updateDisplay();
      tab.ui.serviceTierToggle.updateDisplay();
      tab.ui.modelSelector.updateDisplay();
      tab.ui.modelSelector.renderOptions();
      tab.ui.roleChip.refresh();
      applyProviderUIGating(tab, plugin);
      syncTabComposerPlaceholder(tab, plugin);
      options.onControlsChanged?.(tab);
      return true;
    }

    const boundProvider = tab.providerId;
    if (!boundProvider) {
      new Notice('Select an available model in Claudian settings.');
      tab.ui.modelSelector.updateDisplay();
      return false;
    }

    if (targetProviderId !== boundProvider) {
      if (tab.session.runtime.hasActiveTurn || tab.state.isStreaming) {
        new Notice(t('chat.relay.cannotSwitchStreaming'));
        tab.ui.modelSelector.updateDisplay();
        return false;
      }
      if (!ProviderRegistry.isEnabled(targetProviderId, plugin.settings)) {
        new Notice('Select an available model in Claudian settings.');
        tab.ui.modelSelector.updateDisplay();
        return false;
      }

      const selectionIntent = selectionOptions?.temporaryDelegation
        ? null
        : plugin.chatModelSelection.beginIntent();
      const request = modelSelection.beginRequest();
      const conversationId = tab.conversationId;
      const targetUiConfig = ProviderRegistry.getChatUIConfig(targetProviderId);
      const normalizedModel = normalizeProviderModelSelection(
        targetProviderId,
        plugin.settings,
        model,
      ) ?? model;
      const targetSettings = getChatSettingsSnapshot(
        plugin.settings,
        targetProviderId,
        normalizedModel,
      ) as SessionSettingsSnapshot;

      const prevMeta = plugin.getConversationMetadata(conversationId);
      const outgoingSegmentIndex = prevMeta?.segments?.length ?? 0;
      for (const message of tab.state.messages) {
        message.segmentIndex ??= outgoingSegmentIndex;
        message.responderProviderId ??= boundProvider;
        if (prevMeta?.selectedModel && !message.responderModel) {
          message.responderModel = prevMeta.selectedModel;
        }
        if (prevMeta?.roleId && !message.responderRoleId) {
          message.responderRoleId = prevMeta.roleId;
        }
        delete message.userMessageId;
        delete message.assistantMessageId;
        delete message.treeBranches;
      }

      tab.ui.promptSuggestion.discard();
      const switched = await plugin.switchConversationProvider(conversationId, {
        providerId: targetProviderId,
        selectedModel: normalizedModel,
        ...(roleOverride !== undefined ? { roleId: roleOverride } : {}),
      });
      if (
        !switched
        || !options.isRuntimeLive(tab)
        || tab.conversationId !== conversationId
        || !modelSelection.isCurrent(request)
      ) {
        return false;
      }

      tab.session.runtime.switchBoundProvider(targetProviderId);
      tab.session.runtime.model.syncProvider();
      await tab.session.runtime.executionCoordinator.bindConversation(
        createConversationExecutionBinding(switched),
      );

      const isSwitchedTargetCurrent = (): boolean => (
        options.isRuntimeLive(tab)
        && tab.conversationId === conversationId
        && tab.providerId === targetProviderId
        && modelSelection.isCurrent(request)
      );
      if (!isSwitchedTargetCurrent()) return false;

      syncTabProviderServices(core, core.services);
      syncComposerDropdownForProvider(tab, plugin, core.providerCatalogResolver);
      await options.onProviderChanged?.(tab, targetProviderId);
      if (!isSwitchedTargetCurrent()) return false;

      onUserModified();
      const didCommit = selectionIntent
        ? await plugin.chatModelSelection.commitIntent(
          selectionIntent,
          { providerId: targetProviderId, model: normalizedModel },
          isSwitchedTargetCurrent,
        )
        : true;
      if (!didCommit || !isSwitchedTargetCurrent()) return false;

      await targetUiConfig.prepareModelMetadata?.(
        normalizedModel,
        targetSettings,
        { plugin: plugin.providerHost },
      );
      if (!isSwitchedTargetCurrent()) return false;

      refreshTabProviderUI(tab);
      tab.ui.roleChip.refresh();
      applyProviderUIGating(tab, plugin);
      if (tab.state.messages.length > 0) {
        if (selectionOptions?.silentBanner) {
          tab.renderer.clearPendingRelayBanner();
        } else {
          tab.renderer.showPendingRelayBanner(
            buildRelayTargetLabel(plugin, targetProviderId, normalizedModel, switched.roleId),
          );
        }
      }
      return true;
    }

    const selectionIntent = selectionOptions?.temporaryDelegation
      ? null
      : plugin.chatModelSelection.beginIntent();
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
    if (!isSelectionTargetCurrent()) return false;

    // A bound conversation's model is its persisted selectedModel (also switched by session messages); blank-tab models change through session identity.
    if (normalizedModel !== getSessionSelectedModel(tab, plugin)) tab.ui.promptSuggestion.discard();
    await plugin.updateConversation(conversationId, {
      selectedModel: normalizedModel,
    });
    if (!isSelectionTargetCurrent()) return false;

    if (roleOverride !== undefined) {
      const currentRoleId = tab.controllers.conversationController.role.roleId ?? null;
      if (roleOverride !== currentRoleId) {
        await plugin.setConversationRole(conversationId, roleOverride);
        if (!isSelectionTargetCurrent()) return false;
      }
    }

    onUserModified();
    const didCommit = selectionIntent
      ? await plugin.chatModelSelection.commitIntent(
        selectionIntent,
        { providerId: boundProvider, model: normalizedModel },
        isSelectionTargetCurrent,
      )
      : true;
    if (!didCommit || !isSelectionTargetCurrent()) return false;

    await uiConfig.prepareModelMetadata?.(
      normalizedModel,
      providerSettings,
      { plugin: plugin.providerHost },
    );
    if (!isSelectionTargetCurrent()) return false;
    tab.ui.effortSelector.updateDisplay();
    tab.ui.serviceTierToggle.updateDisplay();
    tab.ui.modelSelector.updateDisplay();
    tab.ui.modelSelector.renderOptions();
    tab.ui.roleChip.refresh();
    syncTabComposerPlaceholder(tab, plugin);
    options.onControlsChanged?.(tab);
    return true;
  };

  const applyUnifiedSelection = async (
    selection: UnifiedTabSelection,
    selectionOptions?: UnifiedTabSelectionOptions,
  ): Promise<boolean> => {
    const initialTab = runtimeRef.current();
    if (!selectionOptions?.temporaryDelegation) {
      initialTab?.controllers.inputController.clearDelegatedBaseline();
    }
    const previousProviderId = initialTab?.providerId ?? null;
    const previousRoleId = initialTab?.controllers.conversationController.role.roleId ?? null;
    const modelApplied = await selectModelWithProvider(
      selection.providerId,
      selection.model,
      selection.roleId,
      selectionOptions,
    );
    if (!modelApplied) return false;
    const tab = runtimeRef.current();
    if (!tab || !options.isRuntimeLive(tab)) return false;

    const isSideChat = getSelectedSideChat() !== null;
    if (selection.reasoning) {
      if (isSideChat) applySideSetting({ reasoning: selection.reasoning });
      else await updateSessionReasoning(tab.session.runtime, plugin, selection.reasoning);
    }
    if (!options.isRuntimeLive(tab)) return false;

    if (selection.permissionMode) {
      if (isSideChat) applySideSetting({ permissionMode: selection.permissionMode });
      else await updateTabPermissionMode(tab, plugin, selection.permissionMode);
    }
    if (!options.isRuntimeLive(tab)) return false;

    if (selection.serviceTier) {
      if (isSideChat) applySideSetting({ serviceTier: selection.serviceTier });
      else await updateTabServiceTier(tab, plugin, selection.serviceTier);
    }
    if (!options.isRuntimeLive(tab)) return false;

    if (selection.roleId !== undefined && !isSideChat) {
      if (tab.conversationId !== null) {
        if (
          previousProviderId === selection.providerId
          && selection.roleId !== previousRoleId
          && tab.state.messages.length > 0
        ) {
          if (selectionOptions?.silentBanner) {
            tab.renderer.clearPendingRelayBanner();
          } else {
            const currentModel = getSessionSelectedModel(tab, plugin) ?? selection.model;
            tab.renderer.showPendingRelayBanner(
              buildRelayTargetLabel(plugin, selection.providerId, currentModel, selection.roleId),
            );
          }
        }
      }
      tab.ui.roleChip.refresh();
    }

    refreshTabProviderUI(tab);
    applyProviderUIGating(tab, plugin);
    options.onControlsChanged?.(tab);
    return true;
  };

  const handleModelSelection = async (model: string, modelProviderId?: ProviderId): Promise<void> => {
    const tab = runtimeRef.requirePublished();
    if (!options.isRuntimeLive(tab)) return;
    const sideChat = getSelectedSideChat();
    if (sideChat) {
      const resolvedSideProvider = modelProviderId ?? getEnabledProviderForModel(model, plugin.settings);
      // Enabled-model checks still apply; a side selection never substitutes one.
      if (resolvedSideProvider !== sideChat.runtime?.providerId) {
        new Notice('Cannot switch provider inside a side chat.');
        tab.ui.modelSelector.updateDisplay();
        return;
      }
      await selectModelWithProvider(sideChat.runtime.providerId, model);
      return;
    }
    if (tab.conversationId === null) {
      const newProvider = modelProviderId && ProviderRegistry.isEnabled(modelProviderId, plugin.settings)
        ? modelProviderId
        : getEnabledProviderForModel(model, plugin.settings);
      if (!newProvider) {
        new Notice('Select an available model in Claudian settings.');
        tab.ui.modelSelector.updateDisplay();
        return;
      }
      await selectModelWithProvider(newProvider, model, null);
      return;
    }

    const boundProvider = tab.providerId;
    const targetProvider = (modelProviderId && ProviderRegistry.isEnabled(modelProviderId, plugin.settings)
      ? modelProviderId
      : undefined)
      ?? getEnabledProviderForModel(model, plugin.settings)
      ?? boundProvider;
    if (!targetProvider) {
      new Notice('Select an available model in Claudian settings.');
      tab.ui.modelSelector.updateDisplay();
      return;
    }
    await selectModelWithProvider(targetProvider, model, null);
  };

  const resolveModelLabel = (providerId: ProviderId, modelId: string): string => {
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const snapshot = getChatSettingsSnapshot(plugin.getCommittedSettings(), providerId);
    const envVars = plugin.getActiveEnvironmentVariables(providerId);
    const option = uiConfig.getModelOptions({
      ...snapshot,
      ...(envVars ? { environmentVariables: envVars } : {}),
    }).find(item => item.value === modelId);
    return option?.label ?? modelId;
  };

  const toolbarComponents = createInputToolbar(inputToolbar, {
    getUIConfig: () => {
      if (getSelectedSideChat() === null && !core.session.runtime.hasActiveTurn && !core.state.isStreaming) {
        return multiProviderUIConfigProxy();
      }
      return getSessionChatUIConfig(core, plugin);
    },
    getCapabilities: () => getSessionCapabilities(core, plugin),
    getSettings: () => {
      const base = getSessionSettingsSnapshot(core.session.runtime, plugin);
      const sideRuntime = getSelectedSideChat()?.runtime;
      const sideSettings = sideRuntime?.settings;
      const merged = sideSettings ? { ...base, ...sideSettings } : base;
      const activeProviderId = sideRuntime?.providerId ?? core.providerId;
      return activeProviderId ? { ...merged, providerId: activeProviderId } : merged;
    },
    getEnvironmentVariables: () => plugin.getActiveEnvironmentVariables(),
    getActiveRoleBadge: () => {
      if (getSelectedSideChat() !== null || !(options.isMultiAgentModeEnabled?.() ?? false)) {
        return null;
      }
      const roleId = core.session.runtime.model.conversationController.role.roleId;
      const role = roleId ? plugin.roles.get(roleId) : null;
      if (!role || role.isArchived) return null;
      return {
        id: role.id,
        name: role.name,
        icon: role.icon ?? DEFAULT_ROLE_ICON,
        iconClassName: projectColorClasses(role.color).join(' '),
      };
    },
    getRoleOptions: () => {
      if (getSelectedSideChat() !== null || !(options.isMultiAgentModeEnabled?.() ?? false)) {
        return [];
      }
      const activeRoleId = core.session.runtime.model.conversationController.role.roleId ?? null;
      const committed = plugin.getCommittedSettings();
      const rawSettings = committed as unknown as Record<string, unknown>;
      return plugin.roles.list()
        .filter(role => !role.isArchived && ProviderRegistry.isEnabled(role.providerId, rawSettings))
        .map((role) => {
          const providerName = ProviderRegistry.getProviderDisplayName(role.providerId);
          const modelLabel = resolveModelLabel(role.providerId, role.model);
          return {
            id: role.id,
            name: role.name,
            icon: role.icon ?? DEFAULT_ROLE_ICON,
            iconClassName: projectColorClasses(role.color).join(' '),
            providerId: role.providerId,
            detail: `${modelLabel} · ${providerName}`,
            selected: role.id === activeRoleId,
          };
        });
    },
    onSelectRole: async (roleId) => {
      const tab = runtimeRef.current();
      if (!tab || !options.isRuntimeLive(tab)) return;
      tab.controllers.inputController.clearDelegatedBaseline();
      if (!roleId) {
        if (tab.conversationId !== null) {
          await plugin.setConversationRole(tab.conversationId, null);
        } else {
          core.session.runtime.model.conversationController.selectRole(null);
        }
        tab.ui.roleChip.refresh();
        syncTabComposerPlaceholder(tab, plugin);
        onUserModified();
        options.onControlsChanged?.(tab);
        return;
      }
      const role = plugin.roles.get(roleId);
      if (!role || role.isArchived) return;
      const canApplyModel = !tab.state.isStreaming
        && ProviderRegistry.isEnabled(role.providerId, plugin.settings);
      if (canApplyModel) {
        const snapshot = getChatSettingsSnapshot(plugin.getCommittedSettings(), role.providerId);
        await applyUnifiedSelection({
          providerId: role.providerId,
          model: role.model || snapshot.model,
          ...(role.reasoning ? { reasoning: role.reasoning } : {}),
          ...(role.permissionMode ? { permissionMode: role.permissionMode } : {}),
          roleId: role.id,
        });
        return;
      }
      if (tab.conversationId !== null) {
        await plugin.setConversationRole(tab.conversationId, role.id);
      } else {
        core.session.runtime.model.conversationController.selectRole(role.id);
      }
      tab.ui.roleChip.refresh();
      syncTabComposerPlaceholder(tab, plugin);
      onUserModified();
      options.onControlsChanged?.(tab);
    },
    onOpenUnifiedPicker: options.openUnifiedPicker
      ? () => {
        const tab = runtimeRef.current();
        if (tab && options.isRuntimeLive(tab)) options.openUnifiedPicker?.(tab);
      }
      : undefined,
    onModelChange: model => handleModelSelection(model),
    onProviderModelChange: (providerId, model) => handleModelSelection(model, providerId),
    onEffortLevelChange: async (effort: string) => {
      if (applySideSetting({ reasoning: effort })) {
        options.onControlsChanged?.(runtimeRef.requirePublished());
        return;
      }
      const tab = runtimeRef.requirePublished();
      tab.controllers.inputController.clearDelegatedBaseline();
      await updateSessionReasoning(tab.session.runtime, plugin, effort);
      onUserModified();
      options.onControlsChanged?.(tab);
    },
    onServiceTierChange: async (serviceTier: string) => {
      if (applySideSetting({ serviceTier })) {
        options.onControlsChanged?.(runtimeRef.requirePublished());
        return;
      }
      const tab = runtimeRef.requirePublished();
      tab.controllers.inputController.clearDelegatedBaseline();
      await updateTabServiceTier(tab, plugin, serviceTier);
      onUserModified();
      options.onControlsChanged?.(tab);
    },
    onPermissionModeChange: async (mode: string) => {
      if (applySideSetting({ permissionMode: mode })) {
        options.onControlsChanged?.(runtimeRef.requirePublished());
        return;
      }
      const tab = runtimeRef.requirePublished();
      tab.controllers.inputController.clearDelegatedBaseline();
      await updateTabPermissionMode(tab, plugin, mode);
      onUserModified();
      options.onControlsChanged?.(tab);
    },
  });
  options.registerCleanup(
    'tab input toolbar menus',
    () => toolbarComponents.menus.destroy(),
  );
  return { ...toolbarComponents, applyUnifiedSelection };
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
  const infoRow = new ComposerInfoRow(dom.infoRowEl);
  options.registerCleanup('tab composer info row', () => infoRow.destroy());
  // The session's own conversation owner, so the chip is right before the runtime is published (draft handoff).
  const projectChip = new ProjectChip(infoRow, {
    projects: plugin.projects,
    conversation: core.session.runtime.model.conversationController,
  });
  options.registerCleanup('tab project chip', () => projectChip.destroy());
  projectChip.refresh();

  const isMultiAgentModeEnabled = (): boolean => options.isMultiAgentModeEnabled?.() ?? false;
  const toolbar = buildInputToolbar(core, options, runtimeRef, onUserModified);
  const roleChip = new RoleChip(() => {
    toolbar.modelSelector.updateDisplay();
    toolbar.modelSelector.renderOptions();
  });
  options.registerCleanup('tab role chip', () => roleChip.destroy());
  roleChip.refresh();
  const { syncRoleMentionResolver, ...contextManagers } = buildContextManagers(
    options,
    core,
    contextTray,
    infoRow,
    onUserModified,
    runtimeRef,
  );
  const catalogInfo = core.providerCatalogResolver();
  const composerDropdown = buildComposerDropdown(
    core,
    getSessionProviderId(core, plugin),
    contextManagers.fileContextManager,
    options,
    () => getHiddenCommandSet(plugin.settings),
    catalogInfo,
    () => runtimeRef.current()?.ui.promptSuggestion.refresh(),
    () => runtimeRef.current()?.controllers.inputController.updateDraftRelayPreview(),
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
    contextTray,
    ...contextManagers,
    modelSelector: toolbar.modelSelector,
    effortSelector: toolbar.effortSelector,
    permissionToggle: toolbar.permissionToggle,
    serviceTierToggle: toolbar.serviceTierToggle,
    composerDropdown,
    contextUsageMeter: toolbar.contextUsageMeter,
    toolbarMenus: toolbar.menus,
    navigationSidebar,
    projectChip,
    roleChip,
    applyUnifiedSelection: toolbar.applyUnifiedSelection,
    isMultiAgentModeEnabled,
    refreshMultiAgentMode: () => {
      roleChip.refresh();
      contextManagers.fileContextManager.getMentionSource().invalidate();
      if (composerDropdown.isVisible()) composerDropdown.handleInputChange();
      syncRoleMentionResolver();
      const tab = runtimeRef.current();
      if (tab) {
        syncTabComposerPlaceholder(tab, plugin);
        tab.controllers.inputController.updateDraftRelayPreview();
      }
    },
  };
  options.registerCleanup('tab prompt suggestion', () => ui.promptSuggestion.destroy());

  const resizeObserver = new ResizeObserver(() => {
    navigationSidebar.updateVisibility();
  });
  options.registerCleanup('tab navigation resize observer', () => resizeObserver.disconnect());
  resizeObserver.observe(dom.messagesEl);
  return ui;
}
