import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import type { ChatViewHost } from '@/features/chat/ChatFeatureHost';

export interface ChatViewPublisherDeps {
  readonly views: { getAllViews(): readonly ChatViewHost[] };
  readonly zenMode: { reconcile(): void };
  readonly fontScale: { reconcile(): void };
  readonly inactiveSessions: { request(): void };
  hasLoadedAllSessionMetadata(): boolean;
}

/** Fans committed application changes out to every mounted chat view. */
export class ChatViewPublisher {
  constructor(private readonly deps: ChatViewPublisherDeps) {}

  /**
   * Refreshes chat presentation after a settings commit. Every refresh is attempted; failures
   * are reported together and never roll the committed settings back.
   */
  publishSettings(settings: Readonly<ClaudianSettings>, previous: Readonly<ClaudianSettings>): void {
    const errors: unknown[] = [];
    const publish = (refresh: () => void): void => {
      try { refresh(); } catch (error) { errors.push(error); }
    };
    const layoutChanged = settings.enableDualPane !== previous.enableDualPane || settings.dualPaneSide !== previous.dualPaneSide;
    const commandsChanged = JSON.stringify(settings.hiddenCommands) !== JSON.stringify(previous.hiddenCommands);
    const sessionsChanged = settings.enableAutoTitleGeneration !== previous.enableAutoTitleGeneration
      || settings.sessionManagerOrganization !== previous.sessionManagerOrganization
      || settings.sessionManagerSort !== previous.sessionManagerSort
      || JSON.stringify(settings.projectOrder) !== JSON.stringify(previous.projectOrder)
      || JSON.stringify(settings.expandedProjectIds) !== JSON.stringify(previous.expandedProjectIds);
    const sendKeyChanged = settings.requireCommandOrControlEnterToSend !== previous.requireCommandOrControlEnterToSend;
    if (layoutChanged || commandsChanged || sessionsChanged || sendKeyChanged) {
      for (const view of this.deps.views.getAllViews()) {
        if (layoutChanged) publish(() => view.refreshDualPaneLayout());
        if (commandsChanged) publish(() => view.updateHiddenCommands());
        if (sendKeyChanged) publish(() => view.refreshSendKeyHints());
        if (sessionsChanged) publish(() => view.notifyConversationListChanged());
      }
    }
    if (settings.enableZenMode !== previous.enableZenMode) publish(() => this.deps.zenMode.reconcile());
    if (settings.chatFontScale !== previous.chatFontScale) publish(() => this.deps.fontScale.reconcile());
    if (
      (
        settings.sessionAutoArchiveAfter !== previous.sessionAutoArchiveAfter
        || settings.sessionAutoArchiveProjectSessions !== previous.sessionAutoArchiveProjectSessions
      )
      && this.deps.hasLoadedAllSessionMetadata()
    ) {
      this.deps.inactiveSessions.request();
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Settings view publication failed.');
  }

  /** Projects a committed conversation-list change; a failing view never affects the others. */
  notifyConversationListChanged(): void {
    for (const view of this.deps.views.getAllViews()) {
      try {
        view.notifyConversationListChanged();
      } catch {
        // UI projection failures must not roll back a committed repository mutation.
      }
    }
  }

  /** Projects a session status change (work, attention) onto every view without re-listing sessions. */
  notifySessionStatusChanged(): void {
    for (const view of this.deps.views.getAllViews()) {
      try {
        view.notifySessionStatusChanged();
      } catch {
        // Status projection failures must not interrupt the session that changed.
      }
    }
  }

  refreshModelSelector(providerId: ProviderId): void {
    for (const view of this.deps.views.getAllViews()) {
      view.refreshModelSelector(providerId);
    }
  }

  invalidateProviderCommandCaches(providerIds: ProviderId[]): void {
    for (const view of this.deps.views.getAllViews()) {
      view.invalidateProviderCommandCaches(providerIds);
    }
  }
}
