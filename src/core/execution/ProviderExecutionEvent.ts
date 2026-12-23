import type {
  CitationGroup,
  SubagentInfo,
  SubagentProgress,
  ToolProviderPayload,
  ToolResultDetails,
  TurnStats,
  UsageInfo,
} from '../types';
import type { ProviderSessionSnapshot } from './ProviderSessionSnapshot';

export type ProviderExecutionEventScope =
  | {
      readonly kind: 'requested';
      readonly sessionInstanceId: string;
      readonly executionId: string;
      readonly turnId: string;
      readonly sequence: number;
    }
  | {
      readonly kind: 'background';
      readonly sessionInstanceId: string;
      readonly turnId: string;
      readonly sequence: number;
    }
  | {
      readonly kind: 'session';
      readonly sessionInstanceId: string;
      readonly sequence: number;
    };

/**
 * Correlation envelopes are immutable. Sequence is monotonic within one
 * requested/background turn or the out-of-turn session channel.
 */
export type ProviderRequestedEventScope = Extract<
  ProviderExecutionEventScope,
  { kind: 'requested' }
>;
export type ProviderBackgroundEventScope = Extract<
  ProviderExecutionEventScope,
  { kind: 'background' }
>;
export type ProviderSessionEventScope = Extract<
  ProviderExecutionEventScope,
  { kind: 'session' }
>;
export type ProviderTurnEventScope =
  | ProviderRequestedEventScope
  | ProviderBackgroundEventScope;

export type ToolExecutionScope =
  | {
      readonly kind: 'main';
    }
  | {
      readonly kind: 'subagent';
      readonly subagentId: string;
    };

interface ProviderEventBase<TType extends string, TScope extends ProviderExecutionEventScope> {
  readonly type: TType;
  readonly scope: TScope;
}

interface ProviderOpaqueEventPayload {
  /** Forward-compatible provider data that feature code must not interpret. */
  readonly providerPayload?: unknown;
}

export type ProviderTurnStartedEvent = ProviderEventBase<
  'turn_started',
  ProviderRequestedEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly accepted: boolean;
    readonly nativeUserMessageId?: string;
    readonly nativeTurnId?: string;
    readonly nativeCheckpointId?: string;
  };

export type ProviderUserMessageStartedEvent = ProviderEventBase<
  'user_message_started',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload & {
    /** The caller's inputId when the provider can correlate this echo to submitted input. */
    readonly inputId?: string;
    readonly content?: string;
    readonly nativeUserMessageId?: string;
  };

export type ProviderAssistantMessageStartedEvent = ProviderEventBase<
  'assistant_message_started',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly nativeAssistantId?: string;
  };

export type ProviderTextDeltaEvent = ProviderEventBase<
  'text_delta',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly text: string;
  };

export type ProviderThinkingDeltaEvent = ProviderEventBase<
  'thinking_delta',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly text: string;
  };

export type ProviderCitationsEvent = ProviderEventBase<
  'citations',
  ProviderTurnEventScope
> & {
  readonly citations: CitationGroup;
};

interface ProviderToolIdentity {
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
  readonly toolScope: ToolExecutionScope;
}

export type ProviderToolStartedEvent = ProviderEventBase<
  'tool_started',
  ProviderTurnEventScope
> &
  ProviderToolIdentity & {
    readonly name: string;
    readonly input: Readonly<Record<string, unknown>>;
    readonly providerPayload?: ToolProviderPayload;
  };

export type ProviderToolOutputEvent = ProviderEventBase<
  'tool_output',
  ProviderTurnEventScope
> &
  ProviderToolIdentity & {
    readonly content: string;
    readonly isError?: boolean;
    /** Latest structured snapshot of the running tool, replacing earlier ones. */
    readonly resultDetails?: ToolResultDetails;
    readonly providerPayload?: ToolProviderPayload;
  };

export type ProviderToolCompletedEvent = ProviderEventBase<
  'tool_completed',
  ProviderTurnEventScope
> &
  ProviderToolIdentity & {
    readonly content?: string;
    readonly isError?: boolean;
    /** Authoritative provider outcome; never infer this from result content. */
    readonly isBlocked?: boolean;
    /** Structured result data the provider decoded from its native payload. */
    readonly resultDetails?: ToolResultDetails;
    readonly providerPayload?: ToolProviderPayload;
  };

export type ProviderUsageUpdatedEvent = ProviderEventBase<
  'usage_updated',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly usage: UsageInfo;
  };

export type ProviderContextCompactedEvent = ProviderEventBase<
  'context_compacted',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload;

/** A Stop hook blocked the turn's end with this feedback; the same turn continues. */
export type ProviderStopHookEvent = ProviderEventBase<
  'stop_hook',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly content: string;
  };

export type ProviderNoticeEvent = ProviderEventBase<
  'notice',
  ProviderTurnEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly message: string;
    readonly level?: 'info' | 'warning';
  };

export type ProviderSessionStateChangedEvent = ProviderEventBase<
  'session_state_changed',
  ProviderExecutionEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly snapshot: ProviderSessionSnapshot;
  };

/**
 * The native side changed the permission mode on its own. Never emitted for a mode Claudian applied
 * or launched with: the consumer stores it as the user's pick, so an echo could overwrite a newer one.
 * Publish the snapshot of a self-applied change with `session_state_changed` instead.
 */
export type ProviderPermissionModeChangedEvent = ProviderEventBase<
  'permission_mode_changed',
  ProviderExecutionEventScope
> &
  ProviderOpaqueEventPayload & {
    /** A value from the provider's permission-mode policy. */
    readonly permissionMode: string;
    readonly snapshot: ProviderSessionSnapshot;
  };

export type ProviderTurnCompletionReason =
  | 'completed'
  | 'max-tokens'
  | 'tool-ended'
  | 'provider-ended';

/** A background turn has no cancellation terminal, so a native stop ends it as interrupted. */
export type ProviderBackgroundTurnCompletionReason = ProviderTurnCompletionReason | 'interrupted';

export type ProviderTurnCompletedEvent = ProviderEventBase<
  'turn_completed',
  ProviderRequestedEventScope
> &
  ProviderOpaqueEventPayload & {
    /** Native identity of the final user message in this turn, including late correlation. */
    readonly nativeUserMessageId?: string;
    readonly nativeAssistantId?: string;
    readonly nativeCheckpointId?: string;
    readonly turnStats?: TurnStats;
    readonly reason: ProviderTurnCompletionReason;
  };

export type ProviderCancelledEvent = ProviderEventBase<
  'cancelled',
  ProviderRequestedEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly reason?: string;
  };

export type ProviderExecutionErrorCategory =
  | 'provider-session-missing'
  | 'authentication'
  | 'configuration'
  | 'transport'
  | 'process-exited'
  | 'provider'
  | 'unknown';

export type ProviderExecutionErrorEvent = ProviderEventBase<
  'execution_error',
  ProviderRequestedEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly category: ProviderExecutionErrorCategory;
    readonly message: string;
    readonly recoverable: boolean;
  };

export type ProviderRequestedExecutionEvent =
  | ProviderTurnStartedEvent
  | (ProviderUserMessageStartedEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderAssistantMessageStartedEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderTextDeltaEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderThinkingDeltaEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderCitationsEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderToolStartedEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderToolOutputEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderToolCompletedEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderUsageUpdatedEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderContextCompactedEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderStopHookEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderTaskNotificationEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderNoticeEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderSessionStateChangedEvent & { readonly scope: ProviderRequestedEventScope })
  | (ProviderPermissionModeChangedEvent & { readonly scope: ProviderRequestedEventScope })
  | ProviderTurnCompletedEvent
  | ProviderCancelledEvent
  | ProviderExecutionErrorEvent;

export type ProviderBackgroundTurnStartedEvent = ProviderEventBase<
  'background_turn_started',
  ProviderBackgroundEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly nativeTurnId?: string;
    readonly providerSessionId?: string;
    readonly snapshotRevision?: number;
    /** A child scope carries its own output or interactions without occupying the main turn. */
    readonly subagentId?: string;
    /** Scopes an out-of-turn interaction without reserving transcript output or recording activity. */
    readonly interactionOnly?: boolean;
  };

export type ProviderBackgroundTurnCompletedEvent = ProviderEventBase<
  'background_turn_completed',
  ProviderBackgroundEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly nativeAssistantId?: string;
    readonly nativeCheckpointId?: string;
    readonly providerSessionId?: string;
    readonly snapshotRevision?: number;
    readonly reason: ProviderBackgroundTurnCompletionReason;
  };

export type ProviderAsyncSubagentCompletedEvent = ProviderEventBase<
  'async_subagent_completed',
  ProviderSessionEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly originatingTurnId: string;
    readonly subagentId: string;
    /** The spawning tool call this completion ends, when several spawns can share one subagent. */
    readonly toolCallId?: string;
    readonly status: 'completed' | 'error' | 'cancelled';
    readonly result?: string;
    readonly providerSessionId?: string;
    readonly snapshotRevision?: number;
  };

export type ProviderSubagentUpdatedEvent = ProviderEventBase<
  'subagent_updated', ProviderSessionEventScope
> & { readonly subagent: SubagentInfo };

export type ProviderSubagentProgressEvent = ProviderEventBase<
  'subagent_progress',
  ProviderSessionEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly progress: SubagentProgress;
  };

export type ProviderTaskNotificationEvent = ProviderEventBase<
  'task_notification',
  ProviderExecutionEventScope
> & {
  readonly content: string;
  /** Latest requested event emitted before this independent notification. */
  readonly afterRequestedEvent?: ProviderRequestedEventScope;
  /** Latest automatic event emitted before this independent notification. */
  readonly afterBackgroundEvent?: ProviderBackgroundEventScope;
};

export type ProviderSessionErrorEvent = ProviderEventBase<
  'session_error',
  ProviderSessionEventScope
> &
  ProviderOpaqueEventPayload & {
    readonly category: ProviderExecutionErrorCategory;
    readonly message: string;
    readonly recoverable: boolean;
  };

export type ProviderBackgroundOutputEvent =
  | (ProviderUserMessageStartedEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderAssistantMessageStartedEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderTextDeltaEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderThinkingDeltaEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderCitationsEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderToolStartedEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderToolOutputEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderToolCompletedEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderUsageUpdatedEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderContextCompactedEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderStopHookEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderTaskNotificationEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderNoticeEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderSessionStateChangedEvent & { readonly scope: ProviderBackgroundEventScope })
  | (ProviderPermissionModeChangedEvent & { readonly scope: ProviderBackgroundEventScope });

export type ProviderCommandsChangedEvent = ProviderEventBase<
  'commands_changed', ProviderSessionEventScope
>;

/** The live background task set changed; read it through `getBackgroundTasks()`. */
export type ProviderBackgroundTasksChangedEvent = ProviderEventBase<
  'background_tasks_changed', ProviderSessionEventScope
>;

export type ProviderSessionEvent =
  | (ProviderEventBase<'prompt_suggestion', ProviderSessionEventScope> & {
      readonly originatingTurnId: string;
      readonly suggestion: string;
    })
  | ProviderCommandsChangedEvent
  | ProviderBackgroundTasksChangedEvent
  | (ProviderTaskNotificationEvent & { readonly scope: ProviderSessionEventScope })
  | ProviderBackgroundTurnStartedEvent
  | ProviderBackgroundOutputEvent
  | ProviderBackgroundTurnCompletedEvent
  | ProviderAsyncSubagentCompletedEvent
  | ProviderSubagentUpdatedEvent
  | ProviderSubagentProgressEvent
  | (ProviderSessionStateChangedEvent & { readonly scope: ProviderSessionEventScope })
  | (ProviderPermissionModeChangedEvent & { readonly scope: ProviderSessionEventScope })
  | ProviderSessionErrorEvent;

export type ProviderExecutionEvent = ProviderRequestedExecutionEvent;

/** An event before its owner assigns the correlation envelope. */
export type WithoutEventScope<T> = T extends unknown ? Omit<T, 'scope'> : never;
