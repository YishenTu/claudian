// Must stay the first import: starts the startup profiler and patches Electron's events realm.
import './startupPrelude';
import './providers';

import { type EventRef, Notice, Plugin } from 'obsidian';

import type { NativeSessionArchiveSync } from './app/conversations/NativeSessionArchiveSync';
import type { SessionMetadataLoader } from './app/conversations/SessionMetadataLoader';
import type { ProfileService } from './app/profiles/ProfileService';
import type { ProjectService } from './app/projects/ProjectService';
import { createDefaultClaudianSettings } from './app/settings/defaultSettings';
import { EnvironmentSettingsService } from './app/settings/EnvironmentSettingsService';
import { ProviderChatOptionsReconciler } from './app/settings/ProviderChatOptionsReconciler';
import { migrateSelectedModelMetadata } from './app/settings/SelectedModelMetadataMigration';
import type { SettingsCoordinator } from './app/settings/SettingsCoordinator';
import { startApplication } from './app/startup/ApplicationStartup';
import type { SharedStorageService } from './app/storage/SharedStorageService';
import { AccountUsageService } from './app/usage/AccountUsageService';
import { AgentSkillResources } from './composition/AgentSkillResources';
import { ClaudianChatFeatureHost, ClaudianFeatureHost } from './composition/ClaudianFeatureHosts';
import { ClaudianProviderHost } from './composition/ClaudianProviderHost';
import { ClaudianViews } from './composition/ClaudianViews';
import { ProviderExecutionLifecycleRegistry } from './core/execution';
import { StartupProfiler } from './core/performance/StartupProfiler';
import { terminateAppProcesses } from './core/process/appLifetimeProcesses';
import { resolveLoginShellPath } from './core/process/loginShellPath';
import { ProviderRegistry } from './core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from './core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from './core/providers/ProviderWorkspaceRegistry';
import type { ProviderId } from './core/providers/types';
import { LoopbackSessionToolServer } from './core/session-tools/LoopbackSessionToolServer';
import type { ClaudianSettings } from './core/types';
import { VIEW_TYPE_CLAUDIAN } from './core/types';
import { ClaudianView } from './features/chat/ClaudianView';
import { ConversationLifecycle } from './features/chat/conversation/ConversationLifecycle';
import { InactiveSessionArchiver } from './features/chat/conversation/InactiveSessionArchiver';
import { WIDGET_SETTING_CHANGE } from './features/chat/rendering/widgets/WidgetFrameHost';
import { createNoteWidgetProcessor, WIDGET_FENCE_LANGUAGE } from './features/chat/rendering/widgets/WidgetRenderer';
import {
  CLAUDIAN_TURN_ENDED_EVENT,
  type ClaudianAPI,
  type ClaudianTurnEndedEvent,
  createClaudianAPI,
  isPluginAPIAllowed,
  toClaudianWorkspaceEvent,
} from './features/chat/session-messaging/ClaudianAPI';
import { SessionMessagingService } from './features/chat/session-messaging/SessionMessagingService';
import { createChatSessionRuntime } from './features/chat/sessions/createChatSessionRuntime';
import { SessionRuntimePool } from './features/chat/sessions/SessionRuntimePool';
import { WindowAppearance } from './features/chat/view/WindowAppearance';
import { createChatFocusCommand } from './features/chat/workspace/ChatFocusCommand';
import { createChatTabCommands } from './features/chat/workspace/ChatTabCommands';
import { ChatViewPublisher } from './features/chat/workspace/ChatViewPublisher';
import { registerFileMenu } from './features/chat/workspace/fileMenu';
import { VaultContentEvents } from './features/chat/workspace/VaultContentEvents';
import { ZenModeController } from './features/chat/zen/ZenModeController';
import { createInlineEditCommand } from './features/inline-edit/inlineEditCommand';
import { InlineEditSessionOwner } from './features/inline-edit/InlineEditSessionOwner';
import { ClaudianSettingTab } from './features/settings/ClaudianSettings';
import { t } from './i18n/i18n';
import { getBuiltInProviderDefaultConfigs } from './providers/defaultProviderConfigs';
import { settleFailures } from './utils/error';

// Runs after every import above has evaluated.
StartupProfiler.finishModuleEvaluation();

export default class ClaudianPlugin extends Plugin {
  readonly executionLifecycleRegistry = new ProviderExecutionLifecycleRegistry();
  providerHost!: ClaudianProviderHost;
  private featureHost!: ClaudianFeatureHost;
  private chatHost!: ClaudianChatFeatureHost;
  private sessionRuntimes!: SessionRuntimePool;
  private sessionMessaging!: SessionMessagingService;
  /** Experimental API for other plugins; see `ClaudianAPI`. */
  api!: ClaudianAPI;
  /** Live committed settings, following Obsidian's plugin convention. */
  settings!: Readonly<ClaudianSettings>;
  private settingsCoordinator!: SettingsCoordinator<ClaudianSettings>;
  private storage!: SharedStorageService;
  private sessionMetadata!: SessionMetadataLoader;
  private nativeSessionArchives!: NativeSessionArchiveSync;
  private profiles!: ProfileService;
  private projects!: ProjectService;
  private accountUsage!: AccountUsageService;
  private providerChatOptions!: ProviderChatOptionsReconciler;
  private inactiveSessionArchiver!: InactiveSessionArchiver;
  private conversationLifecycle!: ConversationLifecycle;
  private vaultContentEvents!: VaultContentEvents;
  private settingsTab: ClaudianSettingTab | null = null;
  private readonly views = new ClaudianViews(
    this.app.workspace,
    () => this.settings.chatViewPlacement,
  );
  private readonly agentSkills = new AgentSkillResources(() => this.views.getAllViews());
  private readonly sessionToolEndpoint = new LoopbackSessionToolServer();
  private readonly inlineEditSessions = new InlineEditSessionOwner();
  private readonly zenMode = new ZenModeController({
    app: this.app,
    isEnabled: () => this.settings.enableZenMode,
    getPosition: () => this.settings.zenModePosition,
    savePosition: (position) => {
      // A failed write restores the committed position; the panel stays where it was dropped.
      void this.settingsCoordinator.mutate((draft) => { draft.zenModePosition = position; }).catch(() => undefined);
    },
    getHistoryHeight: () => this.settings.zenModeHistoryHeight,
    saveHistoryHeight: (height) => {
      // A failed write restores the committed height; the panel stays as resized.
      void this.settingsCoordinator.mutate((draft) => { draft.zenModeHistoryHeight = height; }).catch(() => undefined);
    },
  });
  private readonly appearance = new WindowAppearance({
    workspace: this.app.workspace,
    getSettings: () => this.settings,
  });
  private readonly chatViews = new ChatViewPublisher({
    views: this.views,
    zenMode: this.zenMode,
    appearance: this.appearance,
    inactiveSessions: { request: () => this.inactiveSessionArchiver.request() },
    hasLoadedAllSessionMetadata: () => this.sessionMetadata.hasLoadedAll,
  });
  /** Aborted once by `onunload`; the single record that the plugin is unloading. */
  private readonly lifetime = new AbortController();
  /** Set only while `onload` awaits the application domains. */
  private applicationLoad: Promise<void> | null = null;
  private applicationShutdownPromise: Promise<void> | null = null;
  private modelMetadataMigration: Promise<void> | null = null;
  /** Startup's reconciliation waiting for the default WSL distro; the model metadata migration starts after it. */
  private deferredReconciliation: Promise<void> | null = null;
  private sessionInputCleanup:
    | { phase: 'scheduled'; timer: number }
    | { phase: 'started'; promise: Promise<void> }
    | null = null;
  private appProcessQuitRef: EventRef | null = null;

  private readonly onAppExit = () => {
    // Stop handing messages over synchronously; waiting ones stay saved. Obsidian skips plugin unload on reload and quit.
    try {
      this.sessionMessaging?.beginShutdown();
      this.sessionRuntimes?.beginShutdown();
    } finally {
      terminateAppProcesses();
    }
  };

  async onload() {
    StartupProfiler.startOnload();
    // Obsidian unloads no plugin on quit or reload, so launched processes end from hooks that still run.
    // `pagehide` runs at both, unlike `beforeunload`, which also fires for a link navigation Obsidian cancels;
    // workspace `quit` covers a quit whose save task never settles, where the page is never hidden.
    window.addEventListener('pagehide', this.onAppExit);
    this.appProcessQuitRef = this.app.workspace.on('quit', this.onAppExit);
    try {
      this.applicationLoad = StartupProfiler.runAsync('settings-load', () => this.loadApplication());
      try {
        await this.applicationLoad;
      } finally {
        this.applicationLoad = null;
      }
      // Unloaded while loading: shutdown owns the domains just built, and nothing may register after cleanup ran.
      if (this.isUnloading) return;
      this.zenMode.start();
      this.appearance.start();
      // Provider workspace services are initialized lazily on first use.

      this.registerView(
        VIEW_TYPE_CLAUDIAN,
        (leaf) => new ClaudianView(leaf, this.chatHost)
      );
      this.registerMarkdownCodeBlockProcessor(
        WIDGET_FENCE_LANGUAGE,
        createNoteWidgetProcessor(this.app, () => this.settings.enableWidgets, this.lifetime.signal),
      );
      registerFileMenu({
        app: this.app,
        activateView: () => this.views.activateView(),
        getView: () => this.views.getView(),
        registerEvent: eventRef => this.registerEvent(eventRef),
      });
      this.vaultContentEvents.register(eventRef => this.registerEvent(eventRef));

      this.addRibbonIcon('bot', 'Open Claudian', () => {
        void this.views.activateView();
      });

      this.addCommand({
        id: 'open-view',
        name: 'Toggle chat view',
        callback: () => {
          void this.views.toggleView(this.zenMode);
        },
      });

      this.addCommand(createInlineEditCommand({
        host: this.featureHost,
        component: this,
        sessions: this.inlineEditSessions,
      }));

      for (const command of createChatTabCommands({ workspace: this.app.workspace, views: this.views })) {
        this.addCommand(command);
      }
      this.addCommand(createChatFocusCommand({
        getComposer: () => this.views.getInputFocusView(this.zenMode.getActiveLeaf())?.getActiveTab()?.composer ?? null,
        getBackgroundChat: () => this.views.getBackgroundSidebarLeaf(),
        revealChat: (leaf, focus) => this.views.activateView(leaf, focus),
      }));
      this.addCommand(this.zenMode.createToggleHistoryCommand());

      this.addCommand({
        id: 'copy-startup-diagnostics',
        name: 'Copy startup diagnostics',
        callback: async () => {
          const copied = await StartupProfiler.copyToClipboard();
          new Notice(copied ? 'Startup diagnostics copied to clipboard.' : 'Failed to copy startup diagnostics.');
        },
      });

      this.settingsTab = new ClaudianSettingTab(this.app, this, this.featureHost);
      this.addSettingTab(this.settingsTab);
      this.sessionMetadata.scheduleRemainingLoad();
      this.app.workspace.onLayoutReady(() => {
        if (this.isUnloading || this.sessionInputCleanup) return;
        const timer = window.setTimeout(() => {
          if (this.isUnloading) return;
          this.sessionInputCleanup = {
            phase: 'started',
            promise: this.storage.cleanupObsoleteSessionInputs(this.lifetime.signal),
          };
        }, 0);
        this.sessionInputCleanup = { phase: 'scheduled', timer };
      });
      this.app.workspace.onLayoutReady(() => {
        if (!this.isUnloading && this.settings.enableWidgets) this.ensureWidgetGuide();
      });
      this.app.workspace.onLayoutReady(() => {
        if (!this.isUnloading) void this.sessionMessaging.resumeDelivery().catch(() => undefined);
      });
      // Started early so the first provider launch rarely waits for the shell.
      this.app.workspace.onLayoutReady(() => { void resolveLoginShellPath(); });
      this.app.workspace.onLayoutReady(() => {
        if (this.isUnloading || this.modelMetadataMigration) return;
        this.modelMetadataMigration = migrateSelectedModelMetadata(
          this.providerHost, this.lifetime.signal, this.deferredReconciliation,
        );
      });
    } finally {
      StartupProfiler.finishOnload();
    }
  }

  /**
   * Writes the widget guide the system prompt points agents to. A failed write is not reported: an agent
   * that cannot read the guide still has the prompt's own widget rules.
   */
  private ensureWidgetGuide(): void {
    void this.storage.widgetGuide.ensure().catch(() => undefined);
  }

  private get isUnloading(): boolean {
    return this.lifetime.signal.aborted;
  }

  onunload(): void {
    this.lifetime.abort();
    window.removeEventListener('pagehide', this.onAppExit);
    if (this.appProcessQuitRef) this.app.workspace.offref(this.appProcessQuitRef);
    this.appProcessQuitRef = null;
    this.fenceLoadedDomains();
    // Return any zen presentation to its view before asynchronous shutdown.
    this.zenMode.dispose();
    this.appearance.dispose();
    if (this.sessionInputCleanup?.phase === 'scheduled') {
      window.clearTimeout(this.sessionInputCleanup.timer);
      this.sessionInputCleanup = null;
    }
    this.inlineEditSessions.dispose();
    StartupProfiler.freeze();
    this.applicationShutdownPromise ??= this.shutdownApplication();
    void this.applicationShutdownPromise.catch(() => undefined);
  }

  /** Loads the application domains, then assembles the provider, feature, and chat hosts from them. */
  private async loadApplication(): Promise<void> {
    const domains = await startApplication({
      plugin: this,
      defaultSettings: createDefaultClaudianSettings(getBuiltInProviderDefaultConfigs()),
      providers: ProviderRegistry,
      providerSettings: ProviderSettingsCoordinator,
      isUnloading: () => this.isUnloading,
      publishCommittedSettings: async (settings, previous) => {
        if (settings.enableWidgets !== previous.enableWidgets) {
          if (settings.enableWidgets) this.ensureWidgetGuide();
          this.app.workspace.trigger(WIDGET_SETTING_CHANGE);
        }
        return this.chatViews.publishSettings(settings, previous);
      },
      // No chat view can hold tabs before loading completes and assigns the lifecycle.
      onConversationDeleted: conversationId => this.conversationLifecycle.resetDeletedConversationTabs(conversationId),
      onConversationListChanged: () => this.chatViews.notifyConversationListChanged(),
      onAllMetadataLoaded: () => this.inactiveSessionArchiver.request(),
      ensureProviderWorkspace: async providerId => {
        await ProviderWorkspaceRegistry.ensureInitialized(this.providerHost, providerId);
      },
      getSessionArchive: providerId => this.providerHost.getSessionArchive(providerId),
    });
    const settings = domains.settings;
    this.settings = settings.getCommittedSettings();
    this.settingsCoordinator = settings;
    this.storage = domains.storage;
    this.sessionMetadata = domains.sessionMetadata;
    this.nativeSessionArchives = domains.nativeSessionArchives;
    this.profiles = domains.profiles;
    this.projects = domains.projects;
    this.deferredReconciliation = domains.deferredReconciliation;
    // Project sections and chips render from live records, so record changes refresh session lists.
    domains.projects.onChanged(() => this.chatViews.notifyConversationListChanged());

    this.providerChatOptions = new ProviderChatOptionsReconciler({
      settings,
      providerSettings: ProviderSettingsCoordinator,
      reconcileConversationModels: providerId => domains.conversationRepository.reconcileSelectedModels(providerId),
      onSettingsReconciled: () => this.settingsTab?.refreshModelOptions(),
      onConversationsChanged: () => this.chatViews.notifyConversationListChanged(),
      onReconciled: providerId => this.chatViews.refreshModelSelector(providerId),
    });
    const notifyProviderChatOptionsChanged = (providerId: ProviderId): Promise<void> => (
      this.providerChatOptions.notifyChanged(providerId).catch(() => {
        new Notice(t('settings.modelPicker.reconcileFailed', { provider: ProviderRegistry.getProviderDisplayName(providerId) }));
      })
    );
    const environment = new EnvironmentSettingsService({
      getSettings: () => settings.getCommittedSettings(),
      runtimeSettings: domains.runtimeSettings,
      executionLifecycle: this.executionLifecycleRegistry,
      providers: ProviderRegistry,
      providerSettings: ProviderSettingsCoordinator,
      onEnvironmentApplied: async (providerIds) => {
        const errors = this.chatViews.invalidateProviderCommandCaches(providerIds);
        errors.push(...await settleFailures(providerIds.map(id => this.providerChatOptions.notifyChanged(id))));
        if (errors.length) throw new AggregateError(errors, 'Environment refresh failed.');
      },
    });
    this.providerHost = new ClaudianProviderHost({
      app: this.app,
      manifest: this.manifest,
      executionLifecycleRegistry: this.executionLifecycleRegistry,
      sessionToolEndpoint: this.sessionToolEndpoint,
      storage: domains.storage,
      settings,
      environment,
      notifyProviderChatOptionsChanged,
    });
    const featureDomains = {
      app: this.app,
      providerHost: this.providerHost,
      storage: domains.storage,
      settings,
      environment,
      agentSkills: this.agentSkills,
      profiles: domains.profiles,
      conversations: domains.conversations,
      views: this.views,
      notifyProviderChatOptionsChanged,
    };
    this.featureHost = new ClaudianFeatureHost(featureDomains);
    this.sessionRuntimes = new SessionRuntimePool({
      createRuntime: (identity, claim) => createChatSessionRuntime(
        this.chatHost, identity, claim, id => domains.conversationRepository.readNativeHistoryRevision(id),
      ),
      releaseHistory: (id, canRelease) => domains.conversationRepository.releaseHistory(id, canRelease),
      // Returning to a recent session skips reloading and parsing its transcript.
      retainedDetachedSessions: 3,
      onChanged: () => this.chatViews.notifyConversationListChanged(),
      onStatusChanged: () => this.chatViews.notifySessionStatusChanged(),
      onTurnEnded: sessionId => {
        if (!isPluginAPIAllowed(this.settings)) return;
        this.app.workspace.trigger(CLAUDIAN_TURN_ENDED_EVENT, { sessionId } satisfies ClaudianTurnEndedEvent);
      },
      onSessionSignal: (sessionId, signal) => {
        if (!isPluginAPIAllowed(this.settings)) return;
        const event = toClaudianWorkspaceEvent(sessionId, signal);
        this.app.workspace.trigger(event.name, event.payload);
      },
      onError: () => { new Notice(t('chat.sessionRuntime.stateNotSaved')); },
    });
    this.sessionMessaging = new SessionMessagingService({
      getHost: () => this.chatHost,
      getActiveConversationId: () => this.views.getInputFocusView(this.zenMode.getActiveLeaf())?.getActiveTab()?.conversationId ?? null,
      refreshModelControls: providerId => this.chatViews.refreshModelSelector(providerId),
      onScheduledChanged: () => this.chatViews.notifyConversationListChanged(),
    });
    this.api = createClaudianAPI(
      this.sessionMessaging,
      this.views,
      () => this.settings,
    );
    this.conversationLifecycle = new ConversationLifecycle({
      conversations: domains.conversations,
      projects: domains.projects,
      views: this.views,
      sessions: this.sessionRuntimes,
    });
    this.vaultContentEvents = new VaultContentEvents({
      sessions: this.sessionRuntimes,
      vault: this.app.vault,
      conversations: domains.conversations,
      notifyConversationListChanged: () => this.chatViews.notifyConversationListChanged(),
    });
    this.accountUsage = new AccountUsageService({
      getProviderIds: () => ProviderRegistry.getBlankTabProviderIds(this.settings)
        .filter(id => ProviderWorkspaceRegistry.providesAccountUsage(id)),
      getReader: async id => (await ProviderWorkspaceRegistry.ensureInitialized(this.providerHost, id)).accountUsage ?? null,
      executionLifecycle: this.executionLifecycleRegistry,
    });
    this.chatHost = new ClaudianChatFeatureHost({
      ...featureDomains,
      openSettings: tab => this.settingsTab?.openSettings(this.manifest.id, tab),
      sessionRuntimes: this.sessionRuntimes,
      sessionMessaging: this.sessionMessaging,
      conversationLifecycle: this.conversationLifecycle,
      executionPersistence: domains.conversationRepository,
      chatModelSelection: domains.chatModelSelection,
      zenMode: this.zenMode,
      projects: domains.projects,
      accountUsage: this.accountUsage,
      refreshModelControls: providerId => this.chatViews.refreshModelSelector(providerId),
    });
    this.inactiveSessionArchiver = new InactiveSessionArchiver(this.chatHost);
  }

  /** Synchronously stops admission into domains that loading has built so far; idempotent. */
  private fenceLoadedDomains(): void {
    this.sessionMessaging?.beginShutdown();
    this.sessionRuntimes?.beginShutdown();
    this.vaultContentEvents?.dispose();
    this.inactiveSessionArchiver?.dispose();
  }

  private async shutdownApplication(): Promise<void> {
    if (this.applicationLoad) {
      // Domains finished by a load still in flight at unload are fenced and torn down like loaded ones.
      await this.applicationLoad.catch(() => undefined);
      this.fenceLoadedDomains();
    }
    try {
      await Promise.allSettled([
        this.sessionMetadata?.dispose(),
        this.sessionInputCleanup?.phase === 'started' ? this.sessionInputCleanup.promise : undefined,
        ...this.views.getAllViews().map(view => view.prepareForPluginUnload()),
      ]);
      // Admitted native archive work needs provider services that are disposed below.
      await this.sessionMessaging?.dispose();
      await this.sessionRuntimes?.dispose().catch(() => undefined);
      await this.nativeSessionArchives?.dispose();
      await this.profiles?.dispose();
      await this.projects?.dispose();
      await this.accountUsage?.dispose();
    } finally {
      try {
        await this.executionLifecycleRegistry.dispose();
      } catch {
        // Continue releasing provider workspaces even if execution cleanup fails.
      }
      try {
        await ProviderWorkspaceRegistry.disposeInitialized();
      } catch {
        // Obsidian teardown has no error channel; workspace cleanup is best effort.
      } finally {
        await this.sessionToolEndpoint.close();
      }
    }
    await this.modelMetadataMigration;
  }
}
