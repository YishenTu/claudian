import type { ProviderId } from '@/core/providers/types';
import type { ChatMessage } from '@/core/types';

export interface ForkContext {
  messages: ChatMessage[];
  providerId?: ProviderId;
  sourceConversationId: string | null;
  sourceSessionId: string;
  sourceProviderState?: Record<string, unknown>;
  sourceSelectedModel?: string;
  resumeAt: string;
  sourceTitle?: string;
  /** 1-based index used for fork title suffix (counts only canonical user messages). */
  forkAtUserMessage?: number;
  linkedContentPath?: string;
  /** The source's raw project id; a fork or side chat resolves it through the live project reader. */
  projectId?: string;
  /** The source's raw role id; a fork or side chat resolves it through the live role reader. */
  roleId?: string;
}

export type ForkSourceUnavailableReason =
  | 'unsupported-provider'
  | 'streaming'
  | 'rewinding'
  | 'no-messages'
  | 'no-checkpoint'
  | 'no-session'
  | 'stale-binding';

/** A side chat's native fork coordinates; it forks natively, so it needs no copy of the transcript. */
export interface ForkPointCapture extends Omit<ForkContext, 'messages'> {
  /** The source's last message at capture, which must still be its fork point when the side chat forks. */
  forkPointMessageId: string;
}

export type ForkSourceCapture =
  | { readonly ok: true; readonly context: ForkPointCapture }
  | { readonly ok: false; readonly reason: ForkSourceUnavailableReason };
