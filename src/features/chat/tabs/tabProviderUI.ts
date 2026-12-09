import { getHiddenCommandSet } from '@/core/providers/commands/hiddenCommands';
import { toProviderRuntimeModelId } from '@/core/providers/modelSelection';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import { toggleServiceTier } from '@/features/chat/composer/toggleServiceTier';
import { getSessionProviderId } from '@/features/chat/sessions/sessionProvider';
import { getSessionCapabilities, getSessionChatUIConfig, getSessionSelectedModel, getSessionSettingsSnapshot, updateSessionProviderSettings } from '@/features/chat/sessions/sessionSettings';
import { projectContextUsageDisplay } from '@/features/chat/state/usageInfo';
import type {
  AssembledTabRuntime,
  ProviderCatalogResolver,
} from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';

export function syncComposerDropdownForProvider(
  tab: AssembledTabRuntime,
  plugin: ChatFeatureHost,
  getProviderCatalogConfig?: ProviderCatalogResolver,
): void {
  const dropdown = tab.ui.composerDropdown;
  if (!dropdown) {
    return;
  }

  const providerId = getSessionProviderId(tab, plugin);
  const catalogInfo = (getProviderCatalogConfig ?? tab.providerCatalogResolver)?.() ?? null;

  dropdown.setProviderId(providerId);

  if (catalogInfo) {
    dropdown.setProviderCatalog?.(catalogInfo.config, catalogInfo.discovery);
  } else {
    dropdown.clearProviderCatalog?.();
  }

  dropdown.setHiddenCommands(getHiddenCommandSet(plugin.settings));
}

export function invalidateTabProviderCommands(
  tab: AssembledTabRuntime,
  getProviderCatalogConfig?: ProviderCatalogResolver,
): void {
  const catalogInfo = (getProviderCatalogConfig ?? tab.providerCatalogResolver)?.() ?? null;
  catalogInfo?.discovery.invalidate();
}

export async function updateTabServiceTier(
  tab: AssembledTabRuntime,
  plugin: ChatFeatureHost,
  serviceTier: string,
): Promise<void> {
  await updateSessionProviderSettings(tab.session.runtime, plugin, (settings) => {
    settings.serviceTier = serviceTier;
  });
  tab.ui.serviceTierToggle.updateDisplay();
}

export async function toggleTabServiceTier(
  tab: AssembledTabRuntime,
  plugin: ChatFeatureHost,
): Promise<boolean> {
  return await toggleServiceTier({
    getUIConfig: () => getSessionChatUIConfig(tab, plugin),
    getSettings: () => getSessionSettingsSnapshot(tab.session.runtime, plugin),
    onServiceTierChange: serviceTier => updateTabServiceTier(tab, plugin, serviceTier),
  });
}

export function refreshTabProviderUI(tab: AssembledTabRuntime): void {
  tab.ui.modelSelector.updateDisplay();
  tab.ui.modelSelector.renderOptions();
  tab.ui.effortSelector.updateDisplay();
  tab.ui.permissionToggle.updateDisplay();
  tab.ui.serviceTierToggle.updateDisplay();
}

export function applyProviderUIGating(
  tab: AssembledTabRuntime,
  plugin: ChatFeatureHost,
): void {
  const capabilities = getSessionCapabilities(tab, plugin);
  const uiConfig = getSessionChatUIConfig(tab, plugin);
  const hasPermissionToggle = Boolean(uiConfig.getPermissionModeOptions?.()?.length);

  tab.ui.permissionToggle.setVisible(hasPermissionToggle);

  tab.ui.imageContextManager.setEnabled(capabilities.supportsImageAttachments);
  refreshTabContextUsage(tab);
  syncTabComposerPlaceholder(tab, plugin);
}

/** Updates the main composer placeholder to name the active Role or multi-CLI relay responder. */
export function syncTabComposerPlaceholder(
  tab: AssembledTabRuntime,
  plugin: ChatFeatureHost,
): void {
  if (tab.controllers.sideChatController.destination === 'side') return;
  if (!tab.ui.isMultiAgentModeEnabled()) {
    tab.dom.inputEl.placeholder = t('chat.composer.placeholder');
    return;
  }
  const roleId = tab.controllers.conversationController.role.roleId;
  const rawRole = roleId ? plugin.roles.get(roleId) : null;
  const role = rawRole && !rawRole.isArchived ? rawRole : null;
  const isMultiSegment = tab.conversationId !== null
    && (plugin.getConversationMetadata(tab.conversationId)?.segments?.length ?? 0) > 0;

  if (!role && !isMultiSegment) {
    tab.dom.inputEl.placeholder = t('chat.composer.placeholder');
    return;
  }

  const providerId = getSessionProviderId(tab, plugin);
  const settings = plugin.getCommittedSettings();
  const baseSnapshot = providerId ? getChatSettingsSnapshot(settings, providerId) : null;
  const modelId = getSessionSelectedModel(tab, plugin) ?? baseSnapshot?.model ?? '';
  let modelLabel = modelId;
  let providerName = '';

  if (providerId && ProviderRegistry.getRegisteredProviderIds().includes(providerId)) {
    providerName = ProviderRegistry.getProviderDisplayName(providerId);
    if (modelId) {
      const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
      const snapshot = getChatSettingsSnapshot(settings, providerId, modelId);
      const envVars = plugin.getActiveEnvironmentVariables(providerId);
      const runtimeModelId = toProviderRuntimeModelId(providerId, modelId);
      const option = uiConfig.getModelOptions({
        ...snapshot,
        ...(envVars ? { environmentVariables: envVars } : {}),
      }).find(item => item.value === modelId || toProviderRuntimeModelId(providerId, item.value) === runtimeModelId);
      modelLabel = option?.label ?? modelId;
    }
  }

  const responder = role
    ? (modelLabel ? `${role.name} · ${modelLabel}` : role.name)
    : [modelLabel, providerName].filter(Boolean).join(' · ');

  tab.dom.inputEl.placeholder = responder
    ? t('chat.composer.placeholderRole', { responder })
    : t('chat.composer.placeholder');
}

/** Renders the tab's raw usage through the shared reported-window projection. */
export function refreshTabContextUsage(tab: AssembledTabRuntime): void {
  tab.ui.contextUsageMeter.update(projectContextUsageDisplay(tab.state.usage));
}

export function refreshTabWorkspaceServices(
  tab: AssembledTabRuntime,
  plugin: ChatFeatureHost,
): void {
  syncComposerDropdownForProvider(tab, plugin);
  applyProviderUIGating(tab, plugin);
}


export async function updateTabPermissionMode(
  tab: AssembledTabRuntime,
  plugin: ChatFeatureHost,
  mode: string,
): Promise<void> {
  try {
    await updateSessionProviderSettings(tab.session.runtime, plugin, (settings) => {
      settings.permissionMode = mode;
    });
  } finally {
    tab.ui.permissionToggle.updateDisplay();
  }
}
