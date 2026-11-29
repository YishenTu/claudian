import type { ChatMessage } from '@/core/types';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

/**
 * Brings a task's launching tool card into view: the card itself, or, for a call a subagent made,
 * that subagent's card when its own steps are not rendered. False when this transcript has neither.
 */
export function locateBackgroundTask(renderer: MessageRenderer, messages: readonly ChatMessage[], toolCallId: string): boolean {
  return candidateCards(messages, toolCallId).some(id => renderer.revealToolCall(id));
}

function candidateCards(messages: readonly ChatMessage[], toolCallId: string): string[] {
  for (const message of messages) {
    for (const tool of message.toolCalls ?? []) {
      if (tool.subagent?.toolCalls.some(inner => inner.id === toolCallId)) return [toolCallId, tool.id];
    }
  }
  return [toolCallId];
}
