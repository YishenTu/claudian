import type { Conversation } from '@/core/types';
import { OpencodeConversationHistoryService } from '@/providers/opencode/history/OpencodeConversationHistoryService';
import { getOpencodeState } from '@/providers/opencode/types';

describe('OpenCode provider state', () => {
  it.each([
    { malformed: true },
    42,
    '',
    '   ',
    null,
    ['not-a-path'],
  ])('ignores a malformed database path without losing unknown state: %o', async (databasePath) => {
    const conversation = createConversation({
      databasePath,
      futureResumeCursor: { token: 'cursor-1' },
      ignoredFutureValue: undefined,
    });
    const service = new OpencodeConversationHistoryService();

    Object.assign(conversation, await service.hydrateConversationHistory(
      conversation,
      null,
      { config: {}, environment: { HOME: '/missing-home', XDG_DATA_HOME: '/missing-data' }, environmentText: '' },
    ));
    expect(service.buildPersistedProviderState(conversation)).toEqual({
      futureResumeCursor: { token: 'cursor-1' },
    });
  });

  it('trims a valid database path and preserves unknown defined keys', () => {
    expect(getOpencodeState({
      databasePath: '  /tmp/opencode.db  ',
      futureResumeCursor: { token: 'cursor-1' },
      ignoredFutureValue: undefined,
    })).toEqual({
      databasePath: '/tmp/opencode.db',
      futureResumeCursor: { token: 'cursor-1' },
    });
  });

  it.each([true, false, 'true'])(
    'drops the retired native-context marker written by earlier versions: %o',
    (nativeConversationContextEstablished) => {
      const conversation = createConversation({
        databasePath: '/tmp/opencode.db',
        futureResumeCursor: { token: 'cursor-1' },
        nativeConversationContextEstablished,
      });
      expect(new OpencodeConversationHistoryService().buildPersistedProviderState(conversation)).toEqual({
        databasePath: '/tmp/opencode.db',
        futureResumeCursor: { token: 'cursor-1' },
      });
    },
  );

  it.each([null, 'source', {}, { sessionId: 'source', resumeAt: '' }, { sessionId: 1, resumeAt: 'reply' }])('drops an invalid deferred fork: %o', forkSource => {
    expect(getOpencodeState({ forkSource })).toEqual({});
  });

  it('retains the typed source checkpoint for a deferred fork', () => {
    expect(getOpencodeState({ forkSource: { sessionId: 'source', resumeAt: 'reply' } })).toEqual({ forkSource: { sessionId: 'source', resumeAt: 'reply' } });
  });

  it('normalizes history-only previous sessions and drops malformed entries', () => {
    expect(getOpencodeState({
      previousSessions: [
        { sessionId: ' first ', databasePath: ' /tmp/opencode.db ', nativeVersion: 2 },
        { sessionId: 'second', databasePath: 42, nativeVersion: 1 },
        { sessionId: '  ' },
        'third',
        null,
      ],
    })).toEqual({
      previousSessions: [
        { sessionId: 'first', databasePath: '/tmp/opencode.db' },
        { sessionId: 'second' },
      ],
    });
    expect(getOpencodeState({ previousSessions: 'invalid' })).toEqual({});
  });

  it.each([undefined, null, [], 'invalid', 42])(
    'treats a non-record provider state as empty: %o',
    (providerState) => {
      expect(getOpencodeState(providerState)).toEqual({});
    },
  );
});

function createConversation(providerState: Record<string, unknown>): Conversation {
  return {
    createdAt: 1,
    id: 'conv-opencode-malformed-state',
    messages: [],
    providerId: 'opencode',
    providerState,
    sessionId: null,
    title: 'OpenCode malformed state',
    lastActivityAt: 1,
  };
}
