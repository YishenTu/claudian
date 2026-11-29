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
import { t } from '@/i18n/i18n';

/** Assembles a session without any tab, component, document, or window. */
export function createChatSessionRuntime(plugin: ChatFeatureHost, identity: SessionIdentity): ChatSessionRuntime {
  const coordinator = new ChatExecutionCoordinator({
    lifecycleRegistry: plugin.providerHost.executionLifecycleRegistry,
    resolveBackend: providerId => ProviderRegistry.createExecutionBackend(plugin.providerHost, providerId),
    persistence: plugin.executionPersistence,
    bindSessionTools: id => plugin.bindSessionTools?.(id),
    loadConversationBinding: async id => {
      const conversation = await plugin.getConversationById(id);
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
    onSessionEvent: async (event, context) => {
      if (runtime.isDisposed || !coordinator.isEventContextCurrent(context)) return;
      // Display-only: presentation reads the live set from the coordinator, so no model is needed.
      if (event.type === 'background_tasks_changed') {
        runtime.publish('tasks');
        return;
      }
      const current = runtime.peekModel;
      if (current?.hydrationState === 'ready') {
        if (event.type === 'commands_changed') current.publish('commands');
        else await current.events.enqueue(event, context);
        return;
      }
      await runtime.withModel(async model => {
        if (runtime.isDisposed || !coordinator.isEventContextCurrent(context)) return;
        if (event.type === 'commands_changed') model.publish('commands');
        else await model.events.enqueue(event, context);
      });
    },
    onNativeHistoryWriteChanged: writing => {
      runtime.publish('work');
      if (writing) return plugin.sessionRuntimes.awaitNativeHistoryBaseline(runtime);
    },
    onBackgroundWorkChanged: () => runtime.publish('work'),
    // An evicted model took its automatic turns with it; a held one must not keep waiting on them.
    onBindingReleased: bindingId => runtime.peekModel?.events.discardBinding(bindingId),
    onBackgroundTasksChanged: () => runtime.publish('tasks'),
    onError: error => { new Notice(error instanceof Error ? error.message : 'Provider execution failed.'); },
    idleReleaseMs: 30 * 60_000,
    isOwnerIdle: () => runtime.isIdle,
    onIdleRelease: () => runtime.publish('commands'),
  });
  const runtime: ChatSessionRuntime = new ChatSessionRuntime(
    { ...identity }, coordinator, session => new SessionModel(session, plugin),
  );
  runtime.installMailbox(new SessionMailbox({
    runtime,
    isTargetAvailable: () => !!runtime.conversationId && plugin.getConversationList().some(
      record => record.id === runtime.conversationId && !record.isArchived,
    ),
    onDiscard: messages => {
      const senders = [...new Set(messages.flatMap(message => message.from ?? []))].join(', ');
      if (senders) new Notice(t('chat.sessionMessage.undelivered', { senders }));
    },
  }));
  runtime.installSideChat(createSessionSideChat(runtime, plugin));
  return runtime;
}
