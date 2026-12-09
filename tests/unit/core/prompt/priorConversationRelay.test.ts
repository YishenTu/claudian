import { testDate } from '@test/helpers/testClock';

import { formatPriorConversationRelay } from '@/core/prompt/priorConversationRelay';
import {
  appendExecutionContext,
  extractUserDisplayContent,
  extractUserQuery,
} from '@/core/prompt/promptContext';
import { resolveLeadingRoleMention } from '@/core/prompt/rolePrompt';
import type { ChatMessage } from '@/core/types';

describe('formatPriorConversationRelay', () => {
  it('formats chronological multi-CLI turns with role/model attribution and tool summaries', () => {
    const baseTime = testDate().getTime();
    const messages: ChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: 'Draft a cocktail menu for Friday\n\n<linked_content path="menu.md" />',
        displayContent: 'Draft a cocktail menu for Friday',
        linkedContentPath: 'menu.md',
        timestamp: baseTime,
        segmentIndex: 0,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Here is a 5-drink high-margin cocktail list.',
        timestamp: baseTime + 1000,
        segmentIndex: 0,
        responderProviderId: 'claude',
        responderModel: 'sonnet',
        responderRoleId: 'role-ideator',
        toolCalls: [
          {
            id: 'tc1',
            name: 'Read',
            input: { file_path: 'menu.md' },
            status: 'completed',
          },
        ],
      },
      {
        id: 'rebuilt',
        role: 'user',
        content: 'User: internal',
        isRebuiltContext: true,
        timestamp: baseTime + 1500,
      },
    ];

    const digest = formatPriorConversationRelay(messages, {
      resolveRoleName: id => (id === 'role-ideator' ? 'Ideator' : undefined),
      resolveProviderName: pid => (pid === 'claude' ? 'Claude Code' : pid),
    });

    expect(digest).toContain('[Turn 1 · User]');
    expect(digest).toContain('[Linked: menu.md]');
    expect(digest).toContain('Draft a cocktail menu for Friday');
    expect(digest).toContain('[Turn 1 · Assistant (Ideator · sonnet · Claude Code)]');
    expect(digest).toContain('[Tool Read status=completed]');
    expect(digest).toContain('Here is a 5-drink high-margin cocktail list.');
    expect(digest).not.toContain('internal');
  });

  it('retains the newest turns within maxChars and notes omitted earlier turns', () => {
    const baseTime = testDate().getTime();
    const messages: ChatMessage[] = [];
    for (let index = 1; index <= 5; index += 1) {
      messages.push(
        {
          id: `u${index}`,
          role: 'user',
          content: `Question ${index}: ${'alpha '.repeat(25)}`,
          timestamp: baseTime + index * 100,
        },
        {
          id: `a${index}`,
          role: 'assistant',
          content: `Answer ${index}: ${'beta '.repeat(25)}`,
          timestamp: baseTime + index * 100 + 50,
          responderProviderId: 'codex',
          responderModel: 'gpt-5.5',
        },
      );
    }

    const digest = formatPriorConversationRelay(messages, { maxChars: 900 });
    expect(digest.length).toBeLessThanOrEqual(900);
    expect(digest).toContain('[Earlier turns 1..');
    expect(digest).toContain('[Turn 5 · User]');
    expect(digest).toContain('Answer 5:');
    expect(digest).not.toContain('Question 1:');
  });
});

describe('<prior_conversation_context> prompt wrapper', () => {
  it('appends cleanly and strips cleanly from display text and user query', () => {
    const prompt = appendExecutionContext('Calculate gross margin per drink.', {
      linkedContent: { path: 'costs.md' },
      priorConversationContext: '[Turn 1 · User]\nMenu draft',
    });

    expect(prompt).toBe(
      'Calculate gross margin per drink.\n\n<linked_content path="costs.md" />\n\n'
      + '<prior_conversation_context>\n[Turn 1 · User]\nMenu draft\n</prior_conversation_context>',
    );
    expect(extractUserDisplayContent(prompt)).toBe('Calculate gross margin per drink.');
    expect(extractUserQuery(prompt)).toBe('Calculate gross margin per drink.');
    expect(extractUserQuery('<prior_conversation_context>\nOnly relay\n</prior_conversation_context>')).toBe('');
  });
});

describe('resolveLeadingRoleMention', () => {
  const roles = [
    { id: 'r1', name: 'Architect', isArchived: false },
    { id: 'r2', name: 'Backend Architect', isArchived: false },
    { id: 'r3', name: 'Old Reviewer', isArchived: true },
  ];

  it('matches longer role names first, case-insensitively, and returns remaining prompt text', () => {
    expect(resolveLeadingRoleMention('@backend architect Check latency', roles)).toEqual({
      role: roles[1],
      remainingText: 'Check latency',
    });
    expect(resolveLeadingRoleMention('  @Architect： Review schema', roles)).toEqual({
      role: roles[0],
      remainingText: 'Review schema',
    });
  });

  it('ignores archived roles, mid-sentence mentions, and empty prompts', () => {
    expect(resolveLeadingRoleMention('@Old Reviewer review this', roles)).toBeNull();
    expect(resolveLeadingRoleMention('Please ask @Architect about it', roles)).toBeNull();
    expect(resolveLeadingRoleMention('@Architect   ', roles)).toBeNull();
  });
});
