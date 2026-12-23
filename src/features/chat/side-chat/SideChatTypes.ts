import type { ProviderId } from '@/core/providers/types';
import type { ForkSourceCapture } from '@/features/chat/conversation/forkSourceTypes';
import type { SessionInstructions } from '@/features/chat/execution/SessionInstructions';

/** Composer destination derived from side panel expansion; never separately mutable. */
export type SideChatDestination = 'main' | 'side';

export type SideChatStatus =
  | 'idle'
  | 'working'
  | 'error'
  | 'action-required';

/**
 * Frozen source captured when the side chat is opened, by a nonempty side command or
 * for the user to write in. It is never refreshed from a later main checkpoint.
 */
export interface SideChatSource {
  readonly providerId: ProviderId;
  readonly conversationId: string | null;
  readonly sessionId: string;
  readonly resumeAt: string;
  readonly providerState?: Record<string, unknown>;
  /** Side-chat instructions resolved from the parent at start; never re-resolved. */
  readonly sessionInstructions?: SessionInstructions;
}

/** In-memory provider settings projection owned by one side chat. */
export interface SideChatSettingsProjection {
  model?: string;
  permissionMode?: string;
  reasoning?: string | null;
  serviceTier?: string;
}

/** Read-only parent binding and tab-owned fork capture; no runtime internals escape. */
export interface SideChatParent {
  readonly conversationId: string | null;
  readonly providerId: ProviderId | null;
  readonly isLive: boolean;
  /** Current selections from the parent's settings owner, copied once when its child starts. */
  getSettings(): Readonly<SideChatSettingsProjection>;
  captureForkSource(): Promise<ForkSourceCapture>;
}
