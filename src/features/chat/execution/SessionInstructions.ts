import type { ExperimentalChatPromptContext } from '@/core/prompt/experimentalChatPrompt';
import type { SystemPromptSettings } from '@/core/prompt/mainAgent';
import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import type { Conversation, ConversationContext, ConversationSummary } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import { t } from '@/i18n/i18n';

import { ChatHistoryUnavailableError } from './ChatExecutionCoordinator';

export type SessionInstructions = Pick<SystemPromptSettings, 'profilePrompt' | 'experimentalChat' | 'sessionInstructions'>;

/** Only a pending worker needs I/O. Turns and forks each decide how to report a failed retry. */
export async function reloadWorkerContext<T extends ConversationContext>(
  host: ChatSessionHost, id: string, read: (id: string) => T | null,
): Promise<T | null> {
  await host.ensureConversationMetadataLoaded([id]);
  const resolved = read(id);
  return resolved?.chatMembership?.phase === 'pending' ? null : resolved;
}

/** User input stays unsent and the mailbox backs off on a failed read. */
export async function resolveSessionForExecution(host: ChatSessionHost, id: string): Promise<ConversationSummary | null> {
  const current = host.getConversationSummary(id);
  if (current?.chatMembership?.phase !== 'pending') return current;
  const resolved = await reloadWorkerContext(host, id, key => host.getConversationSummary(key));
  if (!resolved) {
    const reason = t('chat.executionNotices.orchestratorUnavailable');
    throw new ChatHistoryUnavailableError(reason, reason);
  }
  return resolved;
}

/** Main turns resolve live records each turn. A side chat captures its parent's sections once. */
export function resolveSessionInstructions(
  host: Pick<ChatSessionHost, 'projects' | 'profiles'>,
  conversation: Pick<Conversation, 'projectId' | 'profileId' | 'chatMembership'> | null | undefined,
  scope: ExperimentalChatPromptContext['scope'] = 'main',
): SessionInstructions {
  const profilePrompt = conversation?.profileId ? host.profiles.get(conversation.profileId)?.prompt : undefined;
  const project = host.projects.get(conversation?.projectId);
  const membership = conversation?.chatMembership;
  const experimentalChat = membership?.phase === 'ready'
    ? { role: membership.role, taskFolderPath: membership.taskFolderPath, scope } : undefined;
  return {
    profilePrompt,
    experimentalChat,
    sessionInstructions: project
      ? renderProjectMemberInstructions(project, experimentalChat ? 'experimental-chat' : 'chat') : undefined,
  };
}
