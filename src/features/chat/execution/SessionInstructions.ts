import type { SystemPromptSettings } from '@/core/prompt/mainAgent';
import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import { resolveProfile } from '@/core/providers/ProfileResolution';
import type { Conversation, ConversationContext, ConversationSummary } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import { t } from '@/i18n/i18n';
import { readAttachmentFolder } from '@/utils/AttachmentFolder';

import { ChatHistoryUnavailableError } from './ChatExecutionCoordinator';

export type SessionInstructions = Pick<SystemPromptSettings, 'attachmentFolder' | 'profilePrompt' | 'delegationProfiles' | 'chatRole' | 'sessionInstructions'>;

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
  host: Pick<ChatSessionHost, 'app' | 'projects' | 'profiles' | 'settings'>,
  conversation: Pick<Conversation, 'projectId' | 'profileId' | 'chatMembership'> | null | undefined,
): SessionInstructions {
  const profilePrompt = conversation?.profileId ? host.profiles.get(conversation.profileId)?.prompt : undefined;
  const project = host.projects.get(conversation?.projectId);
  const membership = conversation?.chatMembership;
  const chatRole = membership?.phase === 'ready' ? membership.role : undefined;
  return {
    attachmentFolder: readAttachmentFolder(host.app.vault),
    profilePrompt,
    delegationProfiles: host.profiles.list()
      .filter(profile => profile.description.trim() && host.profiles.lookupByName(profile.name).status === 'found'
        && resolveProfile(host.settings, profile).status === 'available')
      .map(({ name, description }) => ({ name, description })),
    chatRole,
    sessionInstructions: project
      ? renderProjectMemberInstructions(project, chatRole ? 'experimental-chat' : 'chat') : undefined,
  };
}
