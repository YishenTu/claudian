import type { ProviderProfileReference, ProviderSelectionSnapshot, ProviderSessionReference } from '../execution/ProviderExecutionRequest';
import type { ImageAttachment } from './ImageAttachment';
import type { ProviderId } from './provider';
import type { SubagentMode, ToolCallInfo, ToolProviderPayload, ToolResultDetails } from './tools';

export type { ImageAttachment, ImageMediaType } from './ImageAttachment';

/** Fork origin reference: identifies the source session and checkpoint. */
export interface ForkSource {
  sessionId: string;
  resumeAt: string;
}

/** How a conversation came to exist when another conversation started it. */
export type ConversationOriginKind = 'fork' | 'session-tool';

/** Explicit at creation. Ordinary conversations can also have an origin. */
export type ChatRole = 'orchestrator' | 'worker';

export interface ChatParticipant {
  readonly sessionId: string;
  readonly title: string;
  readonly role: ChatRole;
  readonly provider: ProviderId;
  readonly parentSessionId?: string;
  readonly self?: true;
  readonly archived?: true;
}

export interface RelatedChat {
  readonly sessionId: string;
  readonly title: string;
  readonly provider: ProviderId;
  /** Latest activity of the orchestrator or any of its workers, in ISO 8601. */
  readonly lastActivityAt: string;
  /** Work in progress anywhere in this group on this device. */
  readonly running: boolean;
  readonly archived?: true;
}

export interface ChatParticipants {
  /** The exact folder checked, or null when no path was supplied or registered. */
  readonly folderPath: string | null;
  readonly participants: readonly ChatParticipant[];
  readonly relatedChats: readonly RelatedChat[];
  readonly incomplete?: true;
}

/** Only the orchestrator can change these fields through the chat context tool. */
export type ChatContextUpdate =
  | { readonly title: string }
  | {
    readonly taskFolderPath: string;
    /** Create the folder and note only after the owner and project memory checks, before publishing the registration. */
    readonly createTask?: (folderPath: string) => Promise<void>;
  };

/**
 * The conversation that started this one, written once at creation: a fork records its source, and a session
 * delegated by a session tool records its caller. Independent chats have no parent.
 */
export interface ConversationOrigin {
  readonly kind: ConversationOriginKind;
  readonly conversationId: string;
}

/** View type identifier for Obsidian. */
export const VIEW_TYPE_CLAUDIAN = 'claudian-view';

export interface ExecutionInputLinkedContentSnapshot {
  path: string;
}

export interface ExecutionInputContextSnapshot {
  selections?: readonly ProviderSelectionSnapshot[];
  profileReferences?: readonly ProviderProfileReference[];
  sessionReferences?: readonly ProviderSessionReference[];
  linkedContent?: ExecutionInputLinkedContentSnapshot;
}

/** Canonical feature-owned input, before provider-native prompt formatting. */
export interface ExecutionInputSnapshot {
  schemaVersion: 1;
  canonicalText: string;
  context?: ExecutionInputContextSnapshot;
}

export interface CitationEntry {
  path: string;
  lineStart: number;
  lineEnd: number;
  note: string;
}

export interface CitationGroup {
  kind: 'memory';
  entries: CitationEntry[];
}

/** Content block for preserving streaming order in messages. */
export type ContentBlock =
  | { type: 'text'; content: string }
  | { type: 'tool_use'; toolId: string }
  | { type: 'thinking'; content: string; durationSeconds?: number }
  | { type: 'subagent'; subagentId: string; mode?: SubagentMode }
  | { type: 'citations'; citations: CitationGroup }
  | { type: 'task_notification'; content: string }
  /** What the provider or Claudian reported beside the reply, as Markdown without a label. */
  | { type: 'notice'; level: 'info' | 'warning'; content: string }
  | { type: 'error'; content: string }
  /**
   * A Stop hook blocked the turn's end: the reply before it had ended the turn,
   * and the same turn continues after it. `elapsedSeconds` is the turn time at
   * the hook, when known, so the work on each side keeps its own duration.
   */
  | { type: 'stop_hook'; content: string; elapsedSeconds?: number }
  | { type: 'context_compacted' };

/** Authoritative main-agent output across a completed turn, including reasoning. */
export interface TurnStats {
  outputTokens: number;
  /** Reported subset of output spent on reasoning. */
  reasoningTokens?: number;
  /** Time from the user prompt to the first model output, including thinking or tool calls. */
  firstOutputMs?: number;
  /** Total elapsed turn time, including tools and waits. */
  durationMs: number;
}

/** Chat message with content, tool calls, and attachments. */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Display-only content; an empty string suppresses a user bubble while retaining its native turn. */
  displayContent?: string;
  timestamp: number;
  /** Assistant completion time; absent until the response finishes. */
  completedAt?: number;
  /** Provider-triggered response without a new user request. */
  isAutomaticResponse?: boolean;
  /** Previous transcript segment of this response, retained across history copies. */
  responseContinuationOf?: string;
  /**
   * Native turn this message belongs to: the provider's turn ID in history, the event
   * scope's turn in live output. Its value is opaque, compared only for equality; its presence on
   * a reply shows that the turn ran, which keeps its prompt rewindable. A turn may display
   * as several messages (notifications, compaction); a user message still bounds it.
   */
  turnId?: string;
  toolCalls?: ToolCallInfo[];
  contentBlocks?: ContentBlock[];
  linkedContentPath?: string;
  images?: ImageAttachment[];
  /** Canonical submitted input correlated from Claudian-owned persistence. */
  executionInput?: ExecutionInputSnapshot;
  /** True if this message represents a user interrupt (from SDK storage). */
  isInterrupt?: boolean;
  /** Duration in seconds from user send to response completion. */
  durationSeconds?: number;
  turnStats?: TurnStats;
  /** Flavor word used for duration display (e.g., "Baked", "Cooked"). */
  durationFlavorWord?: string;
  /** Provider-native user message identifier used for rewind. */
  userMessageId?: string;
  /** Provider-projected sibling prompt IDs, including this prompt, in branch order. */
  treeBranches?: readonly string[];
  /** Provider-native assistant message identifier used for rewind/fork checkpoints. */
  assistantMessageId?: string;
  /** Sender of a user message delivered from another Claudian session; set live and on history replay. */
  sessionMessage?: SessionMessageSender;
}

export interface SessionMessageSender {
  /** Sender session title at delivery time. */
  readonly from: string;
  /** Sender conversation id. */
  readonly sessionId: string;
}

export function isCanonicalUserMessage(message: ChatMessage): boolean {
  return message.role === 'user'
    && !message.isInterrupt;
}

/**
 * Messages a history loader displayed one interrupted native turn as: all carry the
 * turn's provenance (by default its first message's), and none keeps the completion
 * a split gave it.
 */
export function settleInterruptedTurn(
  segments: readonly ChatMessage[],
  automatic = segments[0]?.isAutomaticResponse === true,
): void {
  segments.forEach(segment => {
    segment.isAutomaticResponse = automatic ? true : undefined;
    segment.durationSeconds = undefined;
    segment.completedAt = undefined;
    segment.turnStats = undefined;
  });
}

/** Per-conversation choices. Missing values follow current defaults until the next turn uses them. */
export interface ConversationSelections {
  /** Only the current model's effort. Absent for models without a reasoning control. */
  selectedReasoning?: string;
  selectedPermissionMode?: string;
  /** Raw preference, before a model restricts the available tiers. */
  selectedServiceTier?: string;
}

/** Local ids are always allocated by the repository. Native ids arrive through the execution binding. */
export interface ConversationCreateInput extends Readonly<ConversationSelections> {
  /** Synchronous reservation before the new id becomes visible, even to in-memory readers. */
  readonly onIdAllocated?: (id: string) => void;
  /** A supplied title replaces first-turn naming. */
  readonly title?: string;
  readonly providerId?: ProviderId;
  readonly selectedModel?: string;
  readonly linkedContentPath?: string;
  /** A tool start without an explicit destination inherits the caller's live project at creation. */
  readonly projectId?: string;
  readonly profileId?: string;
  readonly chatRole?: ChatRole;
  /** Explicit selection when starting a new conversation from a task folder. */
  readonly taskFolderPath?: string;
  /** An independent start needs the caller for project inheritance only. It creates no stored parent. */
  readonly origin?: ConversationOrigin | { readonly kind: 'independent'; readonly conversationId: string };
}

/** Persisted conversation with messages and session state. */
export interface Conversation extends ConversationSelections, ConversationContext {
  id: string;
  providerId: ProviderId;
  title: string;
  createdAt: number;
  /** Timestamp of the most recent user or agent conversation activity. */
  lastActivityAt: number;
  sessionId: string | null;
  /** Conversation-owned model selection. Missing values are migrated lazily. */
  selectedModel?: string;
  /** Opaque provider-owned state bag (session tracking, fork metadata, etc.). */
  providerState?: Record<string, unknown>;
  /** Read-only native locator retained solely for historical model recovery. */
  modelRecoverySource?: ConversationModelRecoverySource;
  messages: ChatMessage[];
  readonly linkedContentPath?: string;
  readonly profileId?: string;
  /** Creation-only lineage; the named conversation may since have been deleted. */
  readonly origin?: ConversationOrigin;
  /** Whether the session is pinned in the dual-pane session manager. */
  isPinned?: boolean;
  /** Whether the session is archived and hidden from active session lists. */
  isArchived?: boolean;
  /** Context window usage information. */
  usage?: UsageInfo;
  /** Only the user can replace a manual title. The orchestrator may revise its own choice. */
  titleGenerationStatus?: 'manual' | 'agent' | 'pending' | 'success' | 'failed';
  /** Native entry the next turn resumes at after a checkpoint-resume rewind. */
  resumeAtMessageId?: string;
}

/** Both explicit choices take precedence over first-turn fallback and generated titles. */
export function hasChosenTitle(status: Conversation['titleGenerationStatus']): boolean {
  return status === 'manual' || status === 'agent';
}

/** Workers keep a durable owner ID. Their project and task folder come from the owner's current record. */
export type ChatMembership =
  | { readonly phase: 'pending'; readonly role: 'worker'; readonly orchestratorId?: never; readonly taskFolderPath?: never }
  | { readonly phase: 'ready'; readonly role: ChatRole; readonly orchestratorId: string; readonly taskFolderPath?: string };

export interface ConversationContext {
  readonly projectId?: string;
  readonly chatMembership?: ChatMembership;
}

/** A detached copy of a conversation without its message history, for readers that need no transcript. */
export type ConversationMetadataSnapshot = Omit<Conversation, 'messages'>;

/** Detached metadata without history. Workers inherit their orchestrator's project and task folder. */
export type ConversationSummary = Readonly<ConversationSelections & Pick<Conversation,
  'id' | 'providerId' | 'title' | 'titleGenerationStatus' | 'selectedModel' | 'isPinned' | 'isArchived' | 'profileId'
> & ConversationContext & {
  parentSessionId?: string;
  usage?: Readonly<Pick<UsageInfo, 'model'>>;
}>;

/** What a session lookup may match on. */
export type ConversationMatchFields = Readonly<Pick<Conversation, 'id' | 'origin' | 'isArchived'>>;

export type ConversationMutablePatch = Partial<Omit<
  Conversation,
  'id' | 'providerId' | 'createdAt' | 'linkedContentPath' | 'profileId' | 'projectId'
  | 'chatMembership' | 'origin' | 'isPinned' | 'isArchived'
>>;

/**
 * Where a conversation sits in the session list. `projectId: null` leaves any project; a string joins that live
 * project (an unknown id throws at the write). Omitted fields stay unchanged.
 */
export interface ConversationPlacement {
  readonly projectId?: string | null;
  readonly isPinned?: boolean;
}

/** Native session locator that must never make an invalidated session resumable. */
export interface ConversationModelRecoverySource {
  sessionId: string | null;
  providerState?: Record<string, unknown>;
  resumeAtMessageId?: string;
}

/** Lightweight conversation metadata for the history dropdown. */
export interface ConversationMeta extends ConversationContext {
  id: string;
  providerId: ProviderId;
  /** Conversation-owned model selection, projected without hydrating history. */
  selectedModel?: string;
  title: string;
  createdAt: number;
  /** Timestamp of the most recent user or agent conversation activity. */
  lastActivityAt: number;
  /** Vault-relative path of the file or directory linked to this session. */
  linkedContentPath?: string;
  profileId?: string;
  /** Creation-only lineage; the named conversation may since have been deleted. */
  origin?: ConversationOrigin;
  /** Whether the session is pinned in the dual-pane session manager. */
  isPinned?: boolean;
  /** Whether the session is archived and hidden from active session lists. */
  isArchived?: boolean;
  /** Status of AI title generation. */
  titleGenerationStatus?: Conversation['titleGenerationStatus'];
  /** Cheap availability hint; native history may still be missing at hydration. */
  hasSessionReference?: boolean;
  /** Whether metadata still uses a writable legacy namespace. */
  isLegacySession?: boolean;
}

/**
 * Session metadata overlay for provider-native storage.
 * The provider handles message storage; this stores UI-only state.
 */
export interface SessionMetadata extends ConversationSelections {
  id: string;
  providerId?: ProviderId;
  title: string;
  titleGenerationStatus?: Conversation['titleGenerationStatus'];
  createdAt: number;
  lastActivityAt: number;
  /** Session ID used for provider resume (may be cleared when invalidated). */
  sessionId?: string | null;
  /** Conversation-owned model selection. */
  selectedModel?: string;
  /** Opaque provider-owned state bag. */
  providerState?: Record<string, unknown>;
  /** Read-only native locator retained solely for historical model recovery. */
  modelRecoverySource?: ConversationModelRecoverySource;
  linkedContentPath?: string;
  projectId?: string;
  profileId?: string;
  /** Persisted role key retained for existing Experimental Chat sessions. */
  collaborationRole?: ChatRole;
  /** Only workers store an owner ID. The immediate parent may have been deleted. */
  orchestratorId?: string;
  taskFolderPath?: string;
  origin?: ConversationOrigin;
  isPinned?: boolean;
  isArchived?: boolean;
  usage?: UsageInfo;
  /** Native entry the next turn resumes at after a checkpoint-resume rewind. */
  resumeAtMessageId?: string;
}

/**
 * Normalized stream chunk emitted by the active provider runtime.
 *
 * All providers must emit: text, tool_use, tool_result, error, done, usage.
 * Provider-specific behavior must be normalized before reaching this contract.
 * Providers may keep provider-native turn metadata internally and expose it via
 * runtime methods instead of encoding it as stream-control chunks.
 */
export type StreamChunk =
  | { type: 'user_message_start'; content: string; itemId?: string }
  | { type: 'assistant_message_start'; itemId?: string }
  | { type: 'text'; content: string }
  | { type: 'thinking'; content: string }
  | { type: 'citations'; citations: CitationGroup }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: Record<string, unknown>;
      providerPayload?: ToolProviderPayload;
    }
  | {
      type: 'tool_result';
      id: string;
      content: string;
      isError?: boolean;
      isBlocked?: boolean;
      resultDetails?: ToolResultDetails;
      providerPayload?: ToolProviderPayload;
    }
  | {
      type: 'tool_output';
      id: string;
      /** Text to append to the tool's result. */
      content: string;
      /** Latest structured snapshot of a running tool, replacing earlier ones. */
      resultDetails?: ToolResultDetails;
    }
  | {
      type: 'error';
      content: string;
      code?: 'provider_session_missing';
      providerSessionId?: string;
    }
  | { type: 'notice'; content: string; level?: 'info' | 'warning' }
  | { type: 'done' }
  | { type: 'usage'; usage: UsageInfo; sessionId?: string | null }
  | { type: 'context_compacted' }
  | { type: 'task_notification'; content: string }
  | { type: 'stop_hook'; content: string }
  | { type: 'subagent_tool_use'; subagentId: string; id: string; name: string; input: Record<string, unknown>; providerPayload?: ToolProviderPayload }
  | { type: 'subagent_tool_output'; subagentId: string; id: string; content: string }
  | {
      type: 'subagent_tool_result';
      subagentId: string;
      id: string;
      content: string;
      isError?: boolean;
      isBlocked?: boolean;
      resultDetails?: ToolResultDetails;
      providerPayload?: ToolProviderPayload;
    };

/**
 * Context window usage information.
 *
 * `contextTokens` is the provider-computed total token count in the context window.
 * Claude sets it to `inputTokens + cacheCreationInputTokens + cacheReadInputTokens`;
 * other providers should set it to their equivalent total.
 *
 * Cache token fields are optional — only providers with prompt caching (Claude)
 * populate them. Feature code should use `contextTokens` for display, not recompute
 * from the cache breakdown.
 */
export interface UsageInfo {
  model?: string;
  inputTokens: number;
  /** Prompt caching: tokens used to create cache entries. Claude-specific; 0 if omitted. */
  cacheCreationInputTokens?: number;
  /** Prompt caching: tokens read from cache. Claude-specific; 0 if omitted. */
  cacheReadInputTokens?: number;
  /** Provider-reported window size, or 0 when the provider has not reported one. */
  contextWindow: number;
  contextTokens: number;
  percentage: number;
}
