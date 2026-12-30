import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import type { ChatViewHost } from '@/features/chat/ChatFeatureHost';
import { tryPublish } from '@/utils/error';

export interface ChatViewPublisherDeps {
  readonly views: { getAllViews(): readonly ChatViewHost[] };
  readonly zenMode: { reconcile(): void };
  readonly appearance: { reconcile(previous: Readonly<ClaudianSettings>): void };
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
    const layoutChanged = settings.enableDualPane !== previous.enableDualPane || settings.dualPaneSide !== previous.dualPaneSide;
    // Kinds of chat are marked in both the shown chat and the session lists.
    const chatKindsChanged = settings.enableExperimentalChat !== previous.enableExperimentalChat;
    const contextChanged = chatKindsChanged
      || settings.narrowChatContextPlacement !== previous.narrowChatContextPlacement
      || JSON.stringify(settings.excludedTags) !== JSON.stringify(previous.excludedTags);
    const commandsChanged = JSON.stringify(settings.hiddenCommands) !== JSON.stringify(previous.hiddenCommands);
    const sessionsChanged = chatKindsChanged
      || settings.enableAutoTitleGeneration !== previous.enableAutoTitleGeneration
      || settings.experimentalChatOrganization !== previous.experimentalChatOrganization
      || settings.sessionManagerOrganization !== previous.sessionManagerOrganization
      || settings.sessionManagerSort !== previous.sessionManagerSort
      || JSON.stringify(settings.projectOrder) !== JSON.stringify(previous.projectOrder)
      || JSON.stringify(settings.expandedProjectIds) !== JSON.stringify(previous.expandedProjectIds);
    const sendKeyChanged = settings.requireCommandOrControlEnterToSend !== previous.requireCommandOrControlEnterToSend;
    if (layoutChanged || contextChanged || commandsChanged || sessionsChanged || sendKeyChanged) {
      for (const view of this.deps.views.getAllViews()) {
        if (layoutChanged) tryPublish(errors, () => view.refreshDualPaneLayout());
        if (contextChanged) tryPublish(errors, () => view.refreshChatContext());
        if (commandsChanged) tryPublish(errors, () => view.updateHiddenCommands());
        if (sendKeyChanged) tryPublish(errors, () => view.refreshSendKeyHints());
        if (sessionsChanged) tryPublish(errors, () => view.notifyConversationListChanged());
      }
    }
    if (settings.enableZenMode !== previous.enableZenMode) tryPublish(errors, () => this.deps.zenMode.reconcile());
    tryPublish(errors, () => this.deps.appearance.reconcile(previous));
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
    const errors: unknown[] = [];
    for (const view of this.deps.views.getAllViews()) {
      tryPublish(errors, () => view.refreshModelSelector(providerId));
    }
    if (errors.length) throw new AggregateError(errors, 'Model selector refresh failed.');
  }

  invalidateProviderCommandCaches(providerIds: ProviderId[]): unknown[] {
    const errors: unknown[] = [];
    for (const view of this.deps.views.getAllViews()) {
      tryPublish(errors, () => view.invalidateProviderCommandCaches(providerIds));
    }
    return errors;
  }
}
