import type { ChatMessage } from '@/core/types';

export interface RewindContext {
  prevAssistantUuid: string | undefined;
  hasResponse: boolean;
}

/**
 * Scans around a user message to find the previous assistant UUID (rewind target)
 * and whether its turn settled with a native-backed prompt: a response with a UUID,
 * a stopped turn whose output carries no native id, or a replayed interrupt marker.
 */
export function findRewindContext(messages: ChatMessage[], userIndex: number): RewindContext {
  let prevAssistantUuid: string | undefined;
  for (let i = userIndex - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && messages[i].assistantMessageId) {
      prevAssistantUuid = messages[i].assistantMessageId;
      break;
    }
  }

  let hasResponse = false;
  for (let i = userIndex + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'user') {
      // A replayed interrupt record ends the prompt's turn, so rewinding to the prompt is native-backed.
      if (message.isInterrupt) hasResponse = true;
      break;
    }
    // A response interrupted before any native id still binds the prompt (rewindFiles only needs it).
    if (message.role === 'assistant' && (message.assistantMessageId || message.isInterrupt)) {
      hasResponse = true;
      break;
    }
  }

  return { prevAssistantUuid, hasResponse };
}
