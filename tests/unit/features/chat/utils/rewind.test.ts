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

  it('treats a live stopped response without a native id as a response', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: '', timestamp: 3, isInterrupt: true },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(true);
  });

  it('treats a replayed interrupt marker after the prompt as a response', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'm1', role: 'user', content: '[Request interrupted by user]', timestamp: 3, isInterrupt: true },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(true);
  });

  it('bounds the interrupted response at the next prompt', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: '', timestamp: 3, isInterrupt: true },
      { id: 'u2', role: 'user', content: 'next user', timestamp: 4, userMessageId: 'user-u2' },
      { id: 'a3', role: 'assistant', content: '', timestamp: 5, isInterrupt: true },
    ];

    const ctx = findRewindContext(messages, 3);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(true);
  });

  it('keeps a prompt followed by an unflagged user message ineligible', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'u2', role: 'user', content: 'steer or next prompt', timestamp: 3, userMessageId: 'user-u2' },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.hasResponse).toBe(false);
  });
});

