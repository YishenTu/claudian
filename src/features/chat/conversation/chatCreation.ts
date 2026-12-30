import type { SessionToolCreateSessionArgs } from '@/core/session-tools/sessionToolSpecs';
import type { ClaudianSettings, ConversationCreateInput, ConversationSummary } from '@/core/types';

type ChatSettings = Pick<ClaudianSettings, 'enableExperimentalChat'>;

/** New uses the same default for a human draft and an independent agent start. */
export function defaultChatSeed(settings: ChatSettings): { chatRole?: 'orchestrator' } {
  return settings.enableExperimentalChat ? { chatRole: 'orchestrator' } : {};
}

export function sessionToolSeed(
  settings: ChatSettings,
  caller: ConversationSummary,
  intent: NonNullable<SessionToolCreateSessionArgs['intent']>,
): Pick<ConversationCreateInput, 'origin' | 'chatRole'> {
  const conversationId = caller.id;
  if (intent === 'delegate') {
    return {
      origin: { kind: 'session-tool', conversationId },
      ...(caller.chatMembership && { chatRole: 'worker' }),
    };
  }
  return {
    origin: { kind: 'independent', conversationId },
    ...(intent === 'new_chat' && defaultChatSeed(settings)),
  };
}
