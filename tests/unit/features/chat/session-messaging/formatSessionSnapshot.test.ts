import { testDate } from '@test/helpers/testClock';

import type { ChatMessage } from '@/core/types';
import { formatLastReply, formatSessionSnapshot } from '@/features/chat/session-messaging/formatSessionSnapshot';

const time = testDate().getTime();
const metadata = { id: 'conv-1-abc', title: 'Review', providerId: 'codex' as const, createdAt: time, lastActivityAt: time };
const header = `# Review\n\nID: conv-1-abc\nProvider: codex\nCreated: ${new Date(time).toISOString()}\nUpdated: ${new Date(time).toISOString()}`;
const user = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: 'u', role: 'user', content, timestamp: time, ...extra });
const assistant = (extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: 'a', role: 'assistant', content: '', timestamp: time, ...extra });

it.each([
  ['tool only', [user('go'), assistant({ contentBlocks: [{ type: 'tool_use', toolId: 't' }] })], false, '## T1 user\ngo\n\n## T1 assistant\n(no reply)'],
  ['interrupt', [user('go'), assistant({ isInterrupt: true })], false, '## T1 user\ngo\n\n## T1 assistant\n(interrupted)'],
  ['error', [user('go'), assistant({ toolCalls: [{ id: 't', name: 'Read', input: {}, status: 'error' }] })], false, '## T1 user\ngo\n\n## T1 assistant\n(error)'],
  ['automatic response', [user('go'), assistant({ content: 'first' }), assistant({ content: 'later', isAutomaticResponse: true })], false, '## T1 user\ngo\n\n## T1 assistant\nfirst\n\nlater'],
  ['linked answer segments', [
    user('go'),
    assistant({ id: 'a1', contentBlocks: [{ type: 'tool_use', toolId: 't' }, { type: 'text', content: 'Part one.' }] }),
    assistant({ id: 'a2', responseContinuationOf: 'a1', contentBlocks: [{ type: 'text', content: 'Part two.' }] }),
  ], false, '## T1 user\ngo\n\n## T1 assistant\nPart one.\n\nPart two.'],
  ['interleaved independent answer', [
    user('go'),
    assistant({ id: 'a1', contentBlocks: [{ type: 'tool_use', toolId: 't' }, { type: 'text', content: 'Part one.' }] }),
    assistant({ id: 'auto', content: 'Independent answer.', isAutomaticResponse: true }),
    assistant({ id: 'a2', responseContinuationOf: 'a1', contentBlocks: [{ type: 'text', content: 'Part two.' }] }),
  ], false, '## T1 user\ngo\n\n## T1 assistant\nPart one.\n\nPart two.\n\nIndependent answer.'],
  ['compacted context', [user('go'), assistant({ contentBlocks: [{ type: 'context_compacted' }, { type: 'text', content: 'final' }] })], false, '## T1 user\ngo\n\n## T1 assistant\nfinal'],
  ['verbatim nested prompt', [user('transport', { displayContent: '  ref @"Nested"\n```x```  ' }), assistant({ content: 'done' })], false, '## T1 user\n  ref @"Nested"\n```x```  \n\n## T1 assistant\ndone'],
  ['preparing after completed turn', [user('go'), assistant({ content: 'done', completedAt: time })], true, '## T1 user\ngo\n\n## T1 assistant\ndone'],
  ['running tail', [user('go'), assistant({ content: 'done' }), user('pending'), assistant({ content: 'partial' })], true, '## T1 user\ngo\n\n## T1 assistant\ndone'],
] as const)('formats %s', (_label, messages, running, expected) => {
  const result = formatSessionSnapshot(metadata, [...messages], running);
  expect(result).toEqual({ content: `${header}\n\n${expected}\n`, fromTurn: 1, toTurn: 1, totalTurns: 1 });
});

describe('paging', () => {
  // Each Chinese character and escaped quote takes five bytes. Two 16,346-byte replies
  // plus 76 bytes of headings, prompts, separators and JSON quotes fill exactly 32 KiB.
  const replies = ['前', '中"'.repeat(3269) + '.', '文"'.repeat(3269) + '.'];
  const turn = (n: number) => `## T${n} user\nq${n}\n\n## T${n} assistant\n${replies[n - 1]}`;
  const messages = replies.flatMap((content, index) => [user(`q${index + 1}`), assistant({ content })]);

  it('fits the newest turns within 32 KiB of JSON-encoded UTF-8, keeping their session numbers', () => {
    const page = formatSessionSnapshot(metadata, messages, false);
    expect([page.fromTurn, page.toTurn, page.totalTurns]).toEqual([2, 3, 3]);
    expect(page.content).toBe(`${header}\n\n${turn(2)}\n\n${turn(3)}\n`);
  });

  it('pages back before a turn', () => {
    expect(formatSessionSnapshot(metadata, messages, false, { beforeTurn: 2 })).toEqual({
      content: `${header}\n\n${turn(1)}\n`, fromTurn: 1, toTurn: 1, totalTurns: 3,
    });
  });

  it('returns a whole oversized turn and leaves earlier turns for the next read', () => {
    const text = 'x'.repeat(40_000) + '😀tail';
    const result = formatSessionSnapshot(metadata, [...messages, user(text), assistant({ content: text })], false);
    expect(result).toEqual({
      content: `${header}\n\n## T4 user\n${text}\n\n## T4 assistant\n${text}\n`, fromTurn: 4, toTurn: 4, totalTurns: 4,
    });
  });

  it.each([
    ['an empty session', [] as ChatMessage[], undefined],
    ['nothing before the first turn', messages, 1],
  ])('returns only the header for %s', (_label, source, beforeTurn) => {
    expect(formatSessionSnapshot(metadata, source, false, { beforeTurn })).toEqual({
      content: `${header}\n`, fromTurn: 0, toTurn: 0, totalTurns: source.length / 2,
    });
  });
});

describe('formatLastReply', () => {
  const text = (content: string) => ({ type: 'text' as const, content });
  const tool = { type: 'tool_use' as const, toolId: 't' };

  it.each<[string, ChatMessage[], string]>([
    ['no finished turn', [], ''],
    ['progress commentary before the answer', [
      user('go'), assistant({ id: 'a1', contentBlocks: [text('I will inspect the note.')] }),
      assistant({ id: 'a2', contentBlocks: [tool, text('The answer is 42.')] }),
    ], 'The answer is 42.'],
    ['an answer split across continuation segments', [
      user('go'), assistant({ id: 'a1', contentBlocks: [tool, text('Part one.')] }),
      assistant({ id: 'a2', responseContinuationOf: 'a1', contentBlocks: [text('Part two.')] }),
    ], 'Part one.\n\nPart two.'],
    ['work after a segment\'s text', [
      user('go'), assistant({ id: 'a1', contentBlocks: [text('Looking.')] }),
      assistant({ id: 'a2', responseContinuationOf: 'a1', contentBlocks: [tool, text('Done.')] }),
    ], 'Done.'],
    ['a turn without text', [user('go'), assistant({ isInterrupt: true })], '(interrupted)'],
    ['the latest turn only', [user('one'), assistant({ content: 'first' }), user('two'), assistant({ content: 'second' })], 'second'],
  ])('returns %s', (_case, messages, expected) => {
    expect(formatLastReply(messages, false)).toBe(expected);
  });
});
