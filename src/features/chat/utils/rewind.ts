import type { ChatMessage } from '@/core/types';

export interface RewindContext {
  /**
   * The native id of the reply ending the turn right before the prompt; undefined when that turn has
   * none (or there is no earlier turn), so a provider cutting after it cannot drop a turn chat keeps.
   */
  prevAssistantUuid: string | undefined;
  hasResponse: boolean;
}

/**
 * Scans around a user message to find the previous assistant UUID (rewind target)
 * and whether its turn settled with a native-backed prompt: a response with a UUID,
 * a stopped or failed turn whose output carries no native id, or a replayed interrupt marker.
 */
export function findRewindContext(messages: ChatMessage[], userIndex: number): RewindContext {
  let prevAssistantUuid: string | undefined;
  for (let i = userIndex - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant' && message.assistantMessageId) {
      prevAssistantUuid = message.assistantMessageId;
      break;
    }
    // A replayed interrupt record belongs to the turn it ends; any other user message starts an earlier turn.
    if (message.role === 'user' && !message.isInterrupt) break;
  }

  let hasResponse = false;
  for (let i = userIndex + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'user') {
      // A replayed interrupt record ends the prompt's turn, so rewinding to the prompt is native-backed.
      if (message.isInterrupt) hasResponse = true;
      break;
    }
    // A response that ended before any native id still binds the prompt (rewindFiles only needs it).
    if (message.role === 'assistant' && (message.assistantMessageId || message.isInterrupt || message.turnId)) {
      hasResponse = true;
      break;
    }
  }

  return { prevAssistantUuid, hasResponse };
}
