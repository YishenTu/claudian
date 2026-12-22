import type { Scope, WorkspaceLeaf } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { ChatMessage } from '@/core/types';
import type { TranscriptScrollSnapshot } from '@/features/chat/rendering/TranscriptFollow';
import type { ChatActivity } from '@/features/chat/state/types';

/** Containers owned by the zen surface that receive a source's live nodes. */
export interface ZenModeSlots {
  readonly historyEl: HTMLElement;
  readonly composerEl: HTMLElement;
  /** Receives the collapsed side-chat chip below the composer. */
  readonly sideChatChipEl: HTMLElement;
  /** Receives the view's session history control, shown at the composer's leading corner. */
  readonly sessionsEl: HTMLElement;
}

/**
 * A chat view whose existing presentation can move into the zen surface. The
 * view stays the placement authority; zen mode never owns chat state.
 */
export interface ZenModeSource {
  readonly leaf: WorkspaceLeaf;
  /** The view's key scope; zen focus inherits its hotkeys, such as Escape closing composer menus. */
  readonly scope: Scope | null;
  /** The committed active runtime, or null while the view is not ready. */
  getZenPresentation(): ZenPresentationPort | null;
  /** The provider whose brand color the view currently shows. */
  getZenProviderId(): ProviderId | null;
  /** Notifies readiness, active-runtime, and brand-provider changes. */
  onZenPresentationChanged(listener: () => void): () => void;
  /**
   * Moves the active runtime's transcript and composer, and lends the view's session history control; the
   * release restores them and is idempotent.
   */
  attachZenPresentation(slots: ZenModeSlots): () => void;
  /** Replaces the shown conversation with a new one and focuses its composer; the old one stays in history. */
  startZenConversation(): void;
}

/** Reading intent captured before the transcript is relocated. */
export type ZenScrollSnapshot = TranscriptScrollSnapshot;

/** Activity reads and tab-owned scroll behavior available to the zen presentation. */
export interface ZenPresentationPort {
  readonly state: {
    readonly activity: ChatActivity | null;
    readonly isStreaming: boolean;
    readonly lastMessage: ChatMessage | null;
    readonly requiresAction: boolean;
    readonly waitingStatus: string | null;
    readonly messages: readonly ChatMessage[];
  };
  /** False while a prompt replaces the composer's input row. */
  readonly hasInputRow: boolean;
  readonly window: Window | null;
  subscribeActivity(listener: () => void): () => void;
  captureScroll(): ZenScrollSnapshot;
  restoreScroll(snapshot?: ZenScrollSnapshot): void;
}
