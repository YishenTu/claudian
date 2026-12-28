import { renderCollaborationInstructions } from '@/core/prompt/collaborationPrompt';
import type { SystemPromptSettings } from '@/core/prompt/mainAgent';
import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import { type Conversation, type ConversationSummary, hasUnresolvedOrchestrator } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import { t } from '@/i18n/i18n';

import { ChatHistoryUnavailableError } from './ChatExecutionCoordinator';

export type SessionInstructions = Pick<SystemPromptSettings, 'profilePrompt' | 'sessionInstructions'>;

/** Retry only a pending worker. User input stays unsent and the mailbox backs off on a failed read. */
export async function resolveSessionForExecution(host: ChatSessionHost, id: string): Promise<ConversationSummary | null> {
  const current = host.getConversationSummary(id);
  if (!hasUnresolvedOrchestrator(current)) return current;
  await host.ensureConversationMetadataLoaded([id]);
  const resolved = host.getConversationSummary(id);
  if (!resolved || hasUnresolvedOrchestrator(resolved)) {
    const reason = t('chat.executionNotices.orchestratorUnavailable');
    throw new ChatHistoryUnavailableError(reason, reason);
  }
  return resolved;
}

/** Main turns resolve live records each turn. A side chat captures its parent's sections once. */
export function resolveSessionInstructions(
  host: Pick<ChatSessionHost, 'projects' | 'profiles' | 'settings'>,
  conversation: Pick<Conversation, 'projectId' | 'profileId' | 'collaborationRole' | 'taskFolderPath'> | null | undefined,
): SessionInstructions {
  const profilePrompt = conversation?.profileId ? host.profiles.get(conversation.profileId)?.prompt : undefined;
  const project = host.projects.get(conversation?.projectId);
  const role = conversation?.collaborationRole;
  const sections: string[] = [];
  if (role) {
    sections.push(renderCollaborationInstructions(role, host.settings.enableWidgets !== false, conversation.taskFolderPath));
  }
  if (project) sections.push(renderProjectMemberInstructions(project, role ? 'collaboration' : 'chat'));
  return { profilePrompt, sessionInstructions: sections.join('\n\n') || undefined };
}
