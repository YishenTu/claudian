import type { EditorView } from '@codemirror/view';

import type { ProviderSelectionSnapshot, ProviderSessionReference } from '@/core/execution/ProviderExecutionRequest';
import type { BrowserSelectionContext } from '@/core/prompt/browserContext';
import type { CanvasSelectionContext } from '@/core/prompt/canvasContext';
import type { EditorSelectionContext } from '@/core/prompt/editorContext';
import type {
  ChatMessage,
  ImageAttachment,
  SubagentInfo,
  ToolCallInfo,
  UsageInfo,
} from '@/core/types';
import type { ThinkingBlockState } from '@/features/chat/rendering/ThinkingBlockRenderer';
import type { WriteEditState } from '@/features/chat/rendering/tools/WriteEditRenderer';

export interface ChatTurnRequest {
  selections?: readonly ProviderSelectionSnapshot[];
  /** Original composer text for recovery before provider acceptance. */
  draftContent?: string;
  sessionReferences?: readonly ProviderSessionReference[];
  text: string;
  images?: ImageAttachment[];
  linkedContentPath?: string;
  editorSelection?: EditorSelectionContext | null;
  browserSelection?: BrowserSelectionContext | null;
  canvasSelection?: CanvasSelectionContext | null;
}

/** Queued message waiting to be sent after current streaming completes. */
export interface QueuedMessage {
  /** Transient delivery observer; queues never persist callbacks. */
  onDelivery?: (accepted: boolean) => void;
  /** Display text; the turn request carries what is sent. */
  content: string;
  /** Provider-neutral turn snapshot captured at enqueue time. */
  turnRequest: ChatTurnRequest;
}

/** Pending tool call waiting to be rendered (buffered until input is complete). */
export interface PendingToolCall {
  toolCall: ToolCallInfo;
  parentEl: HTMLElement | null;
}

export type TabReviewOutcome = 'completed' | 'error';

export type TabAttention =
  | {
      kind: 'review';
      outcome: TabReviewOutcome;
      since: number;
    }
  | {
      kind: 'action-required';
      since: number;
    }
  | null;

/** Open thinking content survives the absence of its rendered block. */
export interface StreamingThinkingBlock {
  content: string;
  readonly startTime: number;
}

/** Stored selection state from editor polling. */
export interface StoredSelection {
  notePath: string;
  selectedText: string;
  lineCount: number;
  startLine?: number;
  from?: number;
  to?: number;
  editorView?: EditorView;
  domRanges?: Range[];
}

/** Centralized chat state data. */
export interface ChatStateData {
  // Message state
  messages: ChatMessage[];

  /** Guards the destructive rewind transaction from overlapping tab actions. */
  isRewinding: boolean;

  // Conversation identity
  currentConversationId: string | null;

  // Queued message
  queuedMessage: QueuedMessage | null;

  // Active streaming DOM state
  currentContentEl: HTMLElement | null;
  currentTextEl: HTMLElement | null;
  currentThinkingState: ThinkingBlockState | null;
  queueIndicatorEl: HTMLElement | null;

  // Tool tracking maps
  toolCallElements: Map<string, HTMLElement>;
  writeEditStates: Map<string, WriteEditState>;
  /** Pending tool calls buffered until input is complete (for non-streaming-style render). */
  pendingTools: Map<string, PendingToolCall>;

  // Context window usage
  usage: UsageInfo | null;
}

/**
 * Runtime-only latest live activity. Streamed text keeps the current block's
 * immutable string, and tool activity references the live tool record, so
 * recording stays O(1) per chunk; consumers project it only when displayed.
 */
export type ChatActivity =
  | { kind: 'user'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'thinking' }
  | { kind: 'tool'; tool: ToolCallInfo }
  | { kind: 'error'; message: string };

/** Read side of one foreground turn owner, for presentation state that derives from it. */
export interface TurnActivity {
  /** A response is admitted and has not reached settlement; it can still be cancelled. */
  readonly isInFlight: boolean;
  /** Recorded for the rest of the admitted turn, through settlement; provider events cannot clear it. */
  readonly cancelRequested: boolean;
  /** Identifies the response that owns streaming presentation; invalidation supersedes it. */
  readonly streamGeneration: number;
  subscribe(listener: () => void): () => void;
}

/**
 * One streamed block as received, for session observers. Text and thinking carry everything so far
 * in their block, located by the response message and the block's position in it; tools by id.
 */
export type ResponseProgress =
  | { readonly kind: 'text' | 'thinking'; readonly messageId: string; readonly blockIndex: number; readonly text: string }
  | { readonly kind: 'tool'; readonly messageId: string; readonly toolId: string; readonly toolName: string; readonly status: ToolCallInfo['status'] };

/** Callbacks for ChatState changes. */
export interface ChatStateCallbacks {
  onStreamingStateChanged?: (isStreaming: boolean) => void;
  onRewindingStateChanged?: (isRewinding: boolean) => void;
  onConversationChanged?: (id: string | null) => void;
  onUsageChanged?: (usage: UsageInfo | null) => void;
  /** The transcript was replaced, cleared or truncated, rather than appended to. */
  onMessagesReplaced?: () => void;
  onAttentionChanged?: (attention: TabAttention) => void;
}

// Re-export types that are used across the chat feature
export type {
  ChatMessage,
  EditorSelectionContext,
  ImageAttachment,
  SubagentInfo,
  ThinkingBlockState,
  ToolCallInfo,
  UsageInfo,
  WriteEditState,
};
