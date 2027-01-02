import { Notice, type Plugin } from 'obsidian';

import { StartupProfiler } from '@/core/performance/StartupProfiler';
import type { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderId, ProviderSessionArchive } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import { setLocale, t } from '@/i18n/i18n';
import type { Locale } from '@/i18n/types';
import { getVaultPath } from '@/utils/path';

import { ConversationRepository } from '../conversations/ConversationRepository';
import { ConversationService } from '../conversations/ConversationService';
import { NativeSessionArchiveSync } from '../conversations/NativeSessionArchiveSync';
import { SessionMetadataLoader } from '../conversations/SessionMetadataLoader';
import { ProfileService } from '../profiles/ProfileService';
import { ProjectService } from '../projects/ProjectService';
import { PinnedLinkedContentPathCoordinator } from '../settings/PinnedLinkedContentPathCoordinator';
import { RuntimeSettingsCoordinator } from '../settings/RuntimeSettingsCoordinator';
import { SettingsCoordinator } from '../settings/SettingsCoordinator';
import { SharedStorageService } from '../storage/SharedStorageService';

export type StartupProviderCatalog = Pick<
  typeof ProviderRegistry,
  | 'getConversationHistoryService'
  | 'getEnabledProviderIds'
  | 'getProviderDisplayName'
  | 'getRegisteredProviderIds'
  | 'getSettingsStorageAdapter'
>;

export type StartupProviderSettings = Pick<
  typeof ProviderSettingsCoordinator,
  | 'getProviderSettingsSnapshot'
  | 'normalizeAllModelVariants'
  | 'normalizeProviderSelection'
  | 'persistProjectedProviderState'
  | 'projectActiveProviderState'
>;

export interface ApplicationStartupOptions {
  /** Plugin owner of the settings files and session storage. */
  readonly plugin: Plugin;
  readonly defaultSettings: Readonly<ClaudianSettings>;
  readonly providers: StartupProviderCatalog;
  readonly providerSettings: StartupProviderSettings;
  isUnloading(): boolean;
  readonly onProfileRemoved?: (id: string) => void;
  publishCommittedSettings(
    settings: Readonly<ClaudianSettings>,
    previous: Readonly<ClaudianSettings>,
  ): Promise<void>;
  onConversationDeleted(conversationId: string): Promise<void>;
  onConversationListChanged(): void;
  onAllMetadataLoaded(): void;
  /** Initializes provider-owned workspace resources when native history needs them. */
  ensureProviderWorkspace(providerId: ProviderId): Promise<void>;
  /** Null when the provider has no native archive; may initialize provider services. */
  getSessionArchive(providerId: ProviderId): Promise<ProviderSessionArchive | null>;
}

/** Application domains loaded at startup; the composition root owns their wiring and teardown. */
export interface ApplicationDomains {
  readonly storage: SharedStorageService;
  readonly settings: SettingsCoordinator<ClaudianSettings>;
  readonly conversationRepository: ConversationRepository;
  readonly conversations: ConversationService;
  readonly nativeSessionArchives: NativeSessionArchiveSync;
  readonly runtimeSettings: RuntimeSettingsCoordinator;
  readonly sessionMetadata: SessionMetadataLoader;
  readonly profiles: ProfileService;
  readonly projects: ProjectService;
  /**
   * The runtime reconciliation startup deferred until the default WSL distro is known; null when nothing was
   * deferred. Rejects when its settings save fails.
   */
  readonly deferredReconciliation: Promise<void> | null;
}

/**
 * Loads persisted settings and session metadata into complete application domains:
 * settings normalization, metadata adoption and model recovery, and runtime
 * reconciliation.
 */
export async function startApplication(options: ApplicationStartupOptions): Promise<ApplicationDomains> {
  const { plugin, providers, providerSettings } = options;
  const workspace = plugin.app.workspace;
  const storage = new SharedStorageService(plugin, options.defaultSettings);
  // Projects load before any chat turn can resolve a member's project.
  const [{ claudian }, loadedProjects, loadedProfiles] = await Promise.all([
    storage.initialize(),
    storage.projects.load(),
    storage.profiles.load(),
  ]);
  StartupProfiler.recordCount('project-count', loadedProjects.records.length);
  StartupProfiler.recordCount('invalid-project-count', loadedProjects.invalidCount);
  const settings: ClaudianSettings = {
    ...structuredClone(options.defaultSettings),
    ...claudian,
  };
  const canInitializeProfiles = !loadedProfiles.invalidCount || loadedProfiles.records.length > 0;
  const settingsCoordinator = new SettingsCoordinator(
    settings,
    async (next) => {
      providerSettings.normalizeProviderSelection(next);
      providerSettings.persistProjectedProviderState(next);
      // First install may have no usable model until the provider publishes its catalog.
      if (canInitializeProfiles && !settings.newChatProfileId && !next.newChatProfileId) await profiles.initialize(next);
      await storage.saveClaudianSettings(next);
    },
    (next, previous) => options.publishCommittedSettings(next, previous),
  );
  const profiles: ProfileService = new ProfileService(loadedProfiles.records, storage.profiles, settingsCoordinator, options.onProfileRemoved);
  const pinnedLinkedContentPaths = new PinnedLinkedContentPathCoordinator(settingsCoordinator);
  const projects = new ProjectService(loadedProjects.records, {
    store: storage.projects,
    memory: storage.getAdapter(),
    isTaskFolder: async (folder): Promise<boolean> => {
      await sessionMetadata.ensureAllLoaded('chat-ownership');
      return conversationRepository.hasTaskFolder(folder);
    },
  });
  const conversationRepository = new ConversationRepository({
    providers,
    providerSettings,
    ensureProviderWorkspace: providerId => options.ensureProviderWorkspace(providerId),
    getSettings: () => settings,
    getVaultPath: () => getVaultPath(plugin.app),
    taskVault: plugin.app.vault,
    persistence: storage.conversationPersistence,
    onConversationDeleted: conversationId => options.onConversationDeleted(conversationId),
    onTaskFolderConflict: path => { new Notice(t('chat.projects.errors.taskFolderUnregistered', { path })); },
    projects,
  });
  const runtimeSettings = new RuntimeSettingsCoordinator({
    settings: settingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => getVaultPath(plugin.app),
  });
  const sessionMetadata = new SessionMetadataLoader({
    sessions: storage.sessions,
    conversations: conversationRepository,
    isUnloading: () => options.isUnloading(),
    whenLayoutReady: callback => workspace.onLayoutReady(callback),
    onConversationListChanged: () => options.onConversationListChanged(),
    onAllMetadataLoaded: () => options.onAllMetadataLoaded(),
  });
  const nativeSessionArchives = new NativeSessionArchiveSync({
    getConversation: id => conversationRepository.getMetadataSync(id),
    getSessionArchive: providerId => options.getSessionArchive(providerId),
    onFailure: (providerId, error) => {
      const reason = error instanceof Error ? error.message : String(error);
      new Notice(t('chat.lifecycleFeedback.nativeFailure', {
        provider: providers.getProviderDisplayName(providerId),
        reason,
      }));
    },
  });
  const conversations = new ConversationService({
    repository: conversationRepository,
    projects,
    sessionMetadata,
    pinnedLinkedContentPaths,
    nativeSessionArchives,
    onConversationListChanged: () => options.onConversationListChanged(),
  });

  const didNormalizeProviderSelection = providerSettings.normalizeProviderSelection(settings);
  const didNormalizeModelVariants = providerSettings.normalizeAllModelVariants(settings, { vaultPath: getVaultPath(plugin.app) });

  setLocale(settings.locale as Locale);

  // A disabled provider's fingerprint is reconciled by its next runtime-settings commit or startup.
  const reconciliation = runtimeSettings.reconcile(providers.getEnabledProviderIds(settings));

  providerSettings.projectActiveProviderState(settings);

  const initializedProfiles = canInitializeProfiles && await profiles.initialize(settings);
  if (
    initializedProfiles
    || reconciliation.changed
    || didNormalizeModelVariants
    || didNormalizeProviderSelection
  ) {
    await settingsCoordinator.persistCurrent();
  }

  // Settles after load, off the load path; a failed save keeps the stored fingerprints for the next startup.
  const deferredReconciliation = reconciliation.deferredProviderIds.length > 0
    ? runtimeSettings.reconcileDeferred(reconciliation.deferredProviderIds, () => options.isUnloading())
    : null;
  void deferredReconciliation?.catch(() => undefined);

  return {
    storage,
    settings: settingsCoordinator,
    conversationRepository,
    conversations,
    nativeSessionArchives,
    runtimeSettings,
    sessionMetadata,
    profiles,
    projects,
    deferredReconciliation,
  };
}
