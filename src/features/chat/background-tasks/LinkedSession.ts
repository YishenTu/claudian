import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getSessionProviderName } from '@/features/chat/rendering/sessionLinks';
import { type SessionStatusKind, sessionStatusKind } from '@/features/chat/state/sessionStatus';
import { getConversationModelLabel } from '@/features/chat/utils/conversationModelLabel';

/** A session on the other end of a session tool's creation: the one that started this session, or one it started. */
export interface LinkedSession {
  readonly sessionId: string;
  readonly relation: 'parent' | 'child';
  readonly title: string;
  /** Its provider and model, worded for display. */
  readonly facts: readonly string[];
  /** Null while idle with nothing to review. */
  readonly status: SessionStatusKind | null;
  /** Stop would cancel something; a side chat's work alone is not its to stop. */
  readonly canStop: boolean;
  readonly lastActivityAt: number;
}

type LinkedSessionHost = Pick<ChatFeatureHost, 'findConversations' | 'settings'> & {
  readonly sessionRuntimes: Pick<ChatFeatureHost['sessionRuntimes'], 'get'>;
};

/**
 * The session that created this one and the unarchived sessions it created, most recently active first.
 * Forks are the user's own branches, not delegated work, so they link neither way.
 */
export function collectLinkedSessions(host: LinkedSessionHost, conversationId: string | null): LinkedSession[] {
  if (!conversationId) return [];
  // Pills refresh on every session status change, so this must not copy the whole session list.
  const [own] = host.findConversations(({ id }) => id === conversationId);
  const parentId = own && creatorOf(own);
  return host.findConversations(candidate => candidate.id !== conversationId
    && (candidate.id === parentId || (creatorOf(candidate) === conversationId && !candidate.isArchived)))
    .map(session => describe(host, session, session.id === parentId ? 'parent' : 'child'))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

/** The user's Stop for a linked session's main work; rejects when it has none left to stop. */
export async function stopLinkedSession(host: LinkedSessionHost, sessionId: string): Promise<void> {
  if (!host.sessionRuntimes.get(sessionId)?.mailbox?.stopForUser()) throw new Error('The session has no work to stop.');
}

function creatorOf(conversation: Pick<ConversationMeta, 'origin'>): string | undefined {
  return conversation.origin?.kind === 'session-tool' ? conversation.origin.conversationId : undefined;
}

function describe(host: LinkedSessionHost, conversation: ConversationMeta, relation: LinkedSession['relation']): LinkedSession {
  const runtime = host.sessionRuntimes.get(conversation.id);
  return {
    sessionId: conversation.id,
    relation,
    title: conversation.title,
    facts: [getSessionProviderName(conversation.providerId), getConversationModelLabel(conversation, host.settings)].filter(Boolean),
    status: sessionStatusKind(runtime?.isWorking ?? false, runtime?.statusAttention ?? undefined),
    canStop: runtime?.hasStoppableMainWork ?? false,
    lastActivityAt: conversation.lastActivityAt,
  };
}
