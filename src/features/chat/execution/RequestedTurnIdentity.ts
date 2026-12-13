import type { ProviderExecutionEvent } from '@/core/execution';
import type { ChatTurnMessageBinding, ChatTurnSubmission } from '@/features/chat/execution/ChatExecutionCoordinator';

/** Native identity a requested turn learns from its provider events. */
export interface RequestedTurnIdentity {
  /** Only the first user echo belongs to the original submission. */
  readonly phase: 'pending' | 'accepted' | 'echoed' | 'steered';
  readonly nativeUserMessageId?: string;
  readonly nativeAssistantMessageId?: string;
  readonly nativeCheckpointId?: string;
}

export const INITIAL_REQUESTED_TURN_IDENTITY: RequestedTurnIdentity = { phase: 'pending' };

/** Returns the identity after an event; events that carry no identity return the same object. */
export function reduceRequestedTurnIdentity(
  identity: RequestedTurnIdentity,
  event: ProviderExecutionEvent,
): RequestedTurnIdentity {
  switch (event.type) {
    case 'turn_started':
      if (!event.accepted) return identity;
      return {
        ...identity,
        phase: identity.phase === 'pending' ? 'accepted' : identity.phase,
        nativeUserMessageId: event.nativeUserMessageId ?? identity.nativeUserMessageId,
      };
    case 'user_message_started':
      if (identity.phase === 'pending' || identity.phase === 'steered') return identity;
      if (identity.phase === 'echoed') return { ...identity, phase: 'steered' };
      return {
        ...identity,
        phase: 'echoed',
        nativeUserMessageId: event.nativeUserMessageId ?? identity.nativeUserMessageId,
      };
    case 'assistant_message_started':
      return {
        ...identity,
        nativeAssistantMessageId: event.nativeAssistantId ?? identity.nativeAssistantMessageId,
      };
    case 'turn_completed':
      return {
        ...identity,
        ...(identity.phase !== 'steered'
          ? { nativeUserMessageId: event.nativeUserMessageId ?? identity.nativeUserMessageId }
          : {}),
        nativeAssistantMessageId: event.nativeAssistantId ?? identity.nativeAssistantMessageId,
        nativeCheckpointId: event.nativeCheckpointId ?? identity.nativeCheckpointId,
      };
    default:
      return identity;
  }
}

/** Writes the identity learned so far onto the submitted pair while the turn still owns it. */
export function attachRequestedTurnIdentity(
  messages: ChatTurnMessageBinding | undefined,
  identity: RequestedTurnIdentity,
): void {
  if (!messages || identity.phase === 'steered') return;
  if (identity.nativeUserMessageId) messages.user.userMessageId = identity.nativeUserMessageId;
  // A provider without assistant message ids anchors the response at its checkpoint.
  const assistantId = identity.nativeAssistantMessageId ?? identity.nativeCheckpointId;
  if (assistantId) messages.assistant.assistantMessageId = assistantId;
}

/** Records what an accepted submission sent on its user message, with its native id once known. */
export function attachAcceptedSubmission(
  submission: ChatTurnSubmission,
  nativeUserMessageId: string | undefined,
): void {
  const user = submission.messages?.user;
  if (!user) return;
  user.displayContent = submission.rawDisplayText;
  user.images = [...submission.images];
  user.executionInput = {
    schemaVersion: 1,
    canonicalText: submission.canonicalText,
    ...(submission.context ? { context: submission.context } : {}),
  };
  if (nativeUserMessageId) user.userMessageId = nativeUserMessageId;
}
