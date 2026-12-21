import type { SystemPromptSettings } from '@/core/prompt/mainAgent';
import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import type { Conversation } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';

export type SessionInstructions = Pick<SystemPromptSettings, 'profilePrompt' | 'sessionInstructions'>;

/** Main turns resolve live records each turn. A side chat captures its parent's sections once. */
export function resolveSessionInstructions(
  host: Pick<ChatSessionHost, 'projects' | 'profiles'>,
  conversation: Pick<Conversation, 'projectId' | 'profileId'> | null | undefined,
): SessionInstructions {
  const project = host.projects.get(conversation?.projectId);
  return {
    profilePrompt: conversation?.profileId ? host.profiles.get(conversation.profileId)?.prompt : undefined,
    sessionInstructions: project ? renderProjectMemberInstructions(project) : undefined,
  };
}
