import type { ChatMessage } from '@/core/types';
import { findRewindContext } from '@/features/chat/utils/rewind';

describe('findRewindContext', () => {
  it('finds the nearest previous assistant UUID and detects a following response UUID', () => {
    const messages: ChatMessage[] = [
      { id: 'a0', role: 'assistant', content: 'no uuid', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 2, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 3, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: 'no uuid', timestamp: 4 },
      { id: 'a3', role: 'assistant', content: 'resp', timestamp: 5, assistantMessageId: 'resp-a' },
    ];

    const ctx = findRewindContext(messages, 2);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(true);
  });

  it('does not treat assistants after the next user message as a response', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: 'no uuid', timestamp: 3 },
      { id: 'u2', role: 'user', content: 'next user', timestamp: 4, userMessageId: 'user-u2' },
      { id: 'a3', role: 'assistant', content: 'later resp', timestamp: 5, assistantMessageId: 'resp-a' },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(false);
  });

  it('returns prevAssistantUuid as undefined when no prior assistant UUID exists', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'user', timestamp: 1, userMessageId: 'user-u' },
      { id: 'a1', role: 'assistant', content: 'resp', timestamp: 2, assistantMessageId: 'resp-a' },
    ];

    const ctx = findRewindContext(messages, 0);
    expect(ctx.prevAssistantUuid).toBeUndefined();
    expect(ctx.hasResponse).toBe(true);
  });

  it('returns hasResponse as false when no following assistant UUID exists', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: 'no uuid', timestamp: 3 },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(false);
  });

  it.each<[string, ChatMessage]>([
    ['a reply stopped before any native id', { id: 'a1', role: 'assistant', content: 'partial', timestamp: 2, isInterrupt: true }],
    ['a replayed interrupt record', { id: 'i1', role: 'user', content: '[Request interrupted by user]', timestamp: 2, isInterrupt: true }],
    ['a reply that failed before any native id', { id: 'a1', role: 'assistant', content: 'partial', timestamp: 2, turnId: 'turn-1' }],
  ])('binds an unfinished prompt followed by %s', (_case, stopped) => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'user', timestamp: 1, userMessageId: 'user-u' },
      stopped,
    ];

    expect(findRewindContext(messages, 0).hasResponse).toBe(true);
  });

  it.each<[string, ChatMessage[], string | undefined]>([
    ['the reply before it has a native id', [
      { id: 'u0', role: 'user', content: 'earlier', timestamp: 1, userMessageId: 'user-u0' },
      { id: 'a0', role: 'assistant', content: 'answer', timestamp: 2, assistantMessageId: 'prev-a' },
    ], 'prev-a'],
    ['only a replayed interrupt record follows that reply', [
      { id: 'u0', role: 'user', content: 'earlier', timestamp: 1, userMessageId: 'user-u0' },
      { id: 'a0', role: 'assistant', content: 'partial', timestamp: 2, assistantMessageId: 'prev-a' },
      { id: 'i0', role: 'user', content: '[Request interrupted by user]', timestamp: 3, isInterrupt: true },
    ], 'prev-a'],
    ['the turn before it has no native reply id', [
      { id: 'a', role: 'assistant', content: 'answer', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u0', role: 'user', content: 'earlier', timestamp: 2, userMessageId: 'user-u0' },
      { id: 'a0', role: 'assistant', content: 'partial', timestamp: 3, isInterrupt: true },
    ], undefined],
  ])('takes the previous reply only from the turn right before the prompt when %s', (_case, earlier, previous) => {
    const messages: ChatMessage[] = [...earlier, { id: 'u1', role: 'user', content: 'user', timestamp: 9, userMessageId: 'user-u1' }];

    expect(findRewindContext(messages, earlier.length).prevAssistantUuid).toBe(previous);
  });
});
