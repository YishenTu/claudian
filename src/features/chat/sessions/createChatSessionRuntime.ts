import { Notice } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getChatWorkingDirectory } from '@/features/chat/execution/chatExecutionConfiguration';
import { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import { createInteractionPromptPort } from '@/features/chat/interactions/interactionPromptPort';
import { ChatSessionRuntime, type SessionIdentity } from '@/features/chat/sessions/ChatSessionRuntime';
import { createConversationExecutionBinding } from '@/features/chat/sessions/sessionExecution';
import { SessionMailbox } from '@/features/chat/sessions/SessionMailbox';
import { createSessionMessageId, createSessionSideChat, SessionModel } from '@/features/chat/sessions/SessionModel';
import { getSessionSettingsSnapshot } from '@/features/chat/sessions/sessionSettings';
import { recordUndeliveredMessages } from '@/features/chat/sessions/undeliveredMessages';
import { t } from '@/i18n/i18n';

/** Assembles a session without any tab, component, document, or window. */
export function createChatSessionRuntime(
  plugin: ChatFeatureHost,
  identity: SessionIdentity,
  claimConversation: (id: string) => void,
  readRevision?: (id: string) => Promise<string | null>,
): ChatSessionRuntime {
  const coordinator = new ChatExecutionCoordinator({
    lifecycleRegistry: plugin.providerHost.executionLifecycleRegistry,
    resolveBackend: providerId => ProviderRegistry.createExecutionBackend(plugin.providerHost, providerId),
    persistence: plugin.executionPersistence,
    bindSessionTools: id => plugin.bindSessionTools?.(id),
    loadConversationBinding: async id => {
      const conversation = await plugin.getReconciledConversation(id);
      return conversation && createConversationExecutionBinding(conversation);
    },
    interactionPort: createInteractionPromptPort(() => runtime.model.inlinePrompts),
    workingDirectory: getChatWorkingDirectory(plugin),
    createId: createSessionMessageId,
    onRequestedEvent: (event, context) => {
      const model = runtime.model;
      if (event.type === 'permission_mode_changed') return model.updatePermissionMode(event.permissionMode);
      if (event.type === 'turn_started') model.bindSuggestion(event.scope.turnId, () => coordinator.isEventContextCurrent(context));
      return model.inputController.handleExecutionEvent(event);
    },
    onSessionEvent: (event, context): Promise<void> | void => {
      if (runtime.isDisposed || !coordinator.isEventContextCurrent(context)) return;
      const current = runtime.peekModel;
      if (current?.hydrationState === 'ready') {
        if (event.type === 'commands_changed') return current.publish('commands');
        return current.events.enqueue(event, context);
      }
      return runtime.withModel(async model => {
        if (runtime.isDisposed || !coordinator.isEventContextCurrent(context)) return;
        if (event.type === 'commands_changed') model.publish('commands');
        else await model.events.enqueue(event, context);
      });
    },
    onNativeHistoryWriteChanged: () => runtime.publish('work'),
    get history() { return runtime.history; },
    getPermissionMode: () => getSessionSettingsSnapshot(runtime, plugin).permissionMode,
    onBackgroundWorkChanged: () => runtime.publish('work'),
    onBackgroundTurnSettled: () => runtime.mailbox?.wake(),
    // An evicted model took its automatic turns with it; a held one must not keep waiting on them.
    onBindingReleased: bindingId => runtime.peekModel?.events.discardBinding(bindingId),
    onBackgroundTasksChanged: () => runtime.publish('tasks'),
    onError: error => { new Notice(error instanceof Error ? error.message : 'Provider execution failed.'); },
    idleReleaseMs: 30 * 60_000,
    isOwnerIdle: () => runtime.isIdle,
    onIdleRelease: () => runtime.publish('commands'),
  });
  const runtime: ChatSessionRuntime = new ChatSessionRuntime(
    identity, coordinator, session => new SessionModel(session, plugin), claimConversation, readRevision,
  );
  runtime.installMailbox(new SessionMailbox({
    runtime,
    storage: plugin.storage.mailbox,
    isTargetAvailable: () => {
      const target = runtime.conversationId && plugin.getConversationSummary(runtime.conversationId);
      return !!target && !target.isArchived;
    },
    onDiscard: messages => {
      if (runtime.conversationId) recordUndeliveredMessages(plugin.app, runtime.conversationId, messages);
      const senders = [...new Set(messages.flatMap(({ sender }) => sender.kind === 'session' ? sender.session.from : []))].join(', ');
      if (senders) new Notice(t('chat.sessionMessage.undelivered', { senders }));
      if (messages.some(({ sender }) => sender.kind === 'user')) new Notice(t('chat.sessionMessage.undeliveredPlugin'));
    },
  }));
  runtime.installSideChat(createSessionSideChat(runtime, plugin));
  return runtime;
}
