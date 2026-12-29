import type { ProviderId } from '@/core/providers/types';
import type { ChatMessage, CollaborationRole, CollaborationView, ConversationSelections } from '@/core/types';

export interface ForkContext {
  messages: ChatMessage[];
  providerId?: ProviderId;
  sourceConversationId: string | null;
  sourceSessionId: string;
  sourceProviderState?: Record<string, unknown>;
  sourceSelectedModel?: string;
  sourceSelections?: ConversationSelections;
  resumeAt: string;
  sourceTitle?: string;
  /** 1-based index used for fork title suffix (counts only canonical user messages). */
  forkAtUserMessage?: number;
  linkedContentPath?: string;
  /** The source's raw project id; a fork or side chat resolves it through the live project reader. */
  projectId?: string;
  profileId?: string;
  collaborationRole?: CollaborationRole;
}

export type ForkSourceUnavailableReason =
  | 'unsupported-provider'
  | 'streaming'
  | 'rewinding'
  | 'no-messages'
  | 'no-checkpoint'
  | 'no-session'
  | 'orchestrator-unavailable'
  | 'stale-binding';

/** A side chat's native fork coordinates; it forks natively, so it needs no copy of the transcript. */
export type ForkPointCapture = Omit<ForkContext, 'messages' | 'collaborationRole'> & { collaboration?: CollaborationView };

export type ForkSourceCapture =
  | { readonly ok: true; readonly context: ForkPointCapture }
  | { readonly ok: false; readonly reason: ForkSourceUnavailableReason };
