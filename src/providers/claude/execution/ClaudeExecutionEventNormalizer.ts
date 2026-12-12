import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { isPositiveFiniteNumber } from '@/utils/plainData';

import type {
  ProviderAssistantMessageStartedEvent,
  ProviderCitationsEvent,
  ProviderContextCompactedEvent,
  ProviderNoticeEvent,
  ProviderStopHookEvent,
  ProviderTextDeltaEvent,
  ProviderThinkingDeltaEvent,
  ProviderToolCompletedEvent,
  ProviderToolOutputEvent,
  ProviderToolStartedEvent,
  ProviderUsageUpdatedEvent,
  ProviderUserMessageStartedEvent,
  ToolExecutionScope,
} from '../../../core/execution';
import type { TurnStats, UsageInfo } from '../../../core/types';
import { createTurnStats } from '../../../core/types';
import { mapClaudeToolInputPaths, mapClaudeToolResultPaths } from '../normalization/claudePaths';
import { normalizeClaudeSessionToolName } from '../normalization/claudeSessionToolNames';
import { normalizeClaudeToolResultDetails } from '../normalization/claudeToolResultDetails';
import type {
  ClaudeAsyncSubagentCompletionEvent,
  ClaudeOutputChunk,
  ClaudeSubagentProgressEvent,
  SessionInitEvent,
} from '../sdk/types';
import {
  createTransformStreamState,
  createTransformUsageState,
  transformSDKMessage,
  withReportedContextWindow,
} from '../stream/transformClaudeMessage';
import { claudeSubagentAdapter } from '../subagentAdapter';

type WithoutScope<T> = T extends unknown ? Omit<T, 'scope'> : never;

export type ClaudeNormalizedOutputEvent = WithoutScope<
  | ProviderUserMessageStartedEvent
  | ProviderAssistantMessageStartedEvent
  | ProviderTextDeltaEvent
  | ProviderThinkingDeltaEvent
  | ProviderCitationsEvent
  | ProviderToolStartedEvent
  | ProviderToolOutputEvent
  | ProviderToolCompletedEvent
  | ProviderUsageUpdatedEvent
  | ProviderContextCompactedEvent
  | ProviderStopHookEvent
  | ProviderNoticeEvent
>;

export type ClaudeNormalizedExecutionEvent =
  | {
    readonly type: 'session_init';
    readonly event: SessionInitEvent;
  }
  | {
    readonly type: 'async_subagent_completion';
    readonly event: ClaudeAsyncSubagentCompletionEvent;
  }
  | {
    readonly type: 'subagent_progress';
    readonly event: ClaudeSubagentProgressEvent;
  }
  | {
    readonly type: 'output';
    readonly event: ClaudeNormalizedOutputEvent;
  }
  | {
    readonly type: 'assistant_checkpoint';
    readonly nativeAssistantId: string;
  }
  | {
    readonly type: 'native_error';
    readonly message: string;
    /** Never set by Claude; retained for consumers shared with other providers' error shape. */
    readonly code?: 'provider_session_missing';
    readonly providerSessionId?: string;
  }
  | {
    readonly type: 'context_window';
    readonly model: string;
    readonly contextWindow: number;
  }
  | {
    readonly type: 'result';
    readonly turnStats?: TurnStats;
  };

export type ClaudeExecutionEventChannel = 'requested' | 'background';

interface ToolIdentity {
  readonly parentToolCallId?: string;
  readonly toolScope: ToolExecutionScope;
}

interface NormalizationState {
  readonly streamState: ReturnType<typeof createTransformStreamState>;
  readonly usageState: ReturnType<typeof createTransformUsageState>;
  readonly tools: Map<string, { identity: ToolIdentity; name: string }>;
  // A denial may arrive independently of the corresponding tool start.
  readonly blockedToolIds: Set<string>;
  lastUsage: UsageInfo | null;
  assistantStarted: boolean;
  // Steers reopen the assistant message, but streamed content is deduplicated for the whole turn.
  readonly streamed: Set<'text' | 'thinking'>;
}

export class ClaudeExecutionEventNormalizer {
  private readonly states: Record<
    ClaudeExecutionEventChannel,
    NormalizationState
  > = {
    requested: createNormalizationState(),
    background: createNormalizationState(),
  };

  normalize(
    message: SDKMessage,
    channel: ClaudeExecutionEventChannel,
    options: {
      readonly executionTarget?: ExecutionTarget;
      readonly intendedModel?: string;
      readonly reportedContextWindow?: number;
    } = {},
  ): ClaudeNormalizedExecutionEvent[] {
    const state = this.states[channel];
    const normalized: ClaudeNormalizedExecutionEvent[] = [];
    for (const event of transformSDKMessage(message, {
      ...options,
      streamState: state.streamState,
      usageState: state.usageState,
    })) {
      switch (event.type) {
        case 'session_init':
          normalized.push({ type: 'session_init', event });
          break;
        case 'async_subagent_completion':
          normalized.push({ type: 'async_subagent_completion', event });
          break;
        case 'subagent_progress':
          normalized.push({ type: 'subagent_progress', event });
          break;
        case 'context_window':
          this.#normalizeContextWindow(channel, event.contextWindow, options, normalized);
          break;
        case 'error':
          normalized.push({ type: 'native_error', message: event.content });
          break;
        default:
          this.#normalizeOutputChunk(message, event, state, normalized);
      }
    }

    if (message.type === 'assistant' && message.uuid && message.parent_tool_use_id == null) {
      normalized.push({
        type: 'assistant_checkpoint',
        nativeAssistantId: message.uuid,
      });
    }
    if (message.type === 'result') {
      normalized.push({ type: 'result', turnStats: message.subtype === 'success' && !message.is_error
        ? createTurnStats(message.usage?.output_tokens, message.duration_ms) : undefined });
    }
    return normalized.map(item => {
      if (item.type !== 'output') return item;
      const event = item.event;
      if (event.type === 'tool_started') return { ...item, event: {
        ...event, input: mapClaudeToolInputPaths(event.name, event.input, options.executionTarget),
      } };
      if (event.type === 'tool_completed' && event.resultDetails) return { ...item, event: {
        ...event, resultDetails: mapClaudeToolResultPaths(event.resultDetails, options.executionTarget),
      } };
      return item;
    });
  }

  updateContextWindow(
    channel: ClaudeExecutionEventChannel,
    model: string,
    reportedContextWindow: number,
  ): UsageInfo | null {
    const state = this.states[channel];
    if (!state.lastUsage || state.lastUsage.model !== model
      || !isPositiveFiniteNumber(reportedContextWindow)) {
      return null;
    }
    const correctedUsage = withReportedContextWindow(
      state.lastUsage,
      reportedContextWindow,
    );
    if (sameUsageWindow(state.lastUsage, correctedUsage)) {
      return null;
    }
    state.lastUsage = correctedUsage;
    return correctedUsage;
  }

  markToolBlocked(
    toolUseId: string,
    channel: ClaudeExecutionEventChannel,
  ): void {
    this.states[channel].blockedToolIds.add(toolUseId);
  }

  /** A steer entering the run opens a new assistant response boundary. */
  beginUserBoundary(channel: ClaudeExecutionEventChannel): void {
    this.states[channel].assistantStarted = false;
  }

  reset(channel: ClaudeExecutionEventChannel): void {
    this.states[channel] = createNormalizationState();
  }

  /** Result modelUsage reports the model window, which supersedes any discovered compaction window. */
  #normalizeContextWindow(
    channel: ClaudeExecutionEventChannel,
    contextWindow: number,
    options: { readonly intendedModel?: string },
    target: ClaudeNormalizedExecutionEvent[],
  ): void {
    const state = this.states[channel];
    const model = options.intendedModel ?? state.lastUsage?.model ?? 'sonnet';
    target.push({ type: 'context_window', model, contextWindow });
    const correctedUsage = this.updateContextWindow(channel, model, contextWindow);
    if (correctedUsage) {
      target.push({
        type: 'output',
        event: { type: 'usage_updated', usage: correctedUsage },
      });
    }
  }

  #normalizeOutputChunk(
    message: SDKMessage,
    chunk: ClaudeOutputChunk,
    state: NormalizationState,
    target: ClaudeNormalizedExecutionEvent[],
  ): void {
    if (chunk.type === 'text' || chunk.type === 'thinking') {
      if (message.type === 'stream_event') state.streamed.add(chunk.type);
      if (message.type === 'assistant' && state.streamed.has(chunk.type)) return;
    }

    if (isAssistantOutputChunk(chunk) && !state.assistantStarted) {
      state.assistantStarted = true;
      target.push({
        type: 'output',
        event: {
          type: 'assistant_message_started',
          ...(message.type === 'assistant' && message.uuid
            ? { nativeAssistantId: message.uuid }
            : {}),
        },
      });
    }

    target.push({
      type: 'output',
      event: toOutputEvent(chunk, state),
    });
  }
}

function createNormalizationState(): NormalizationState {
  return {
    streamState: createTransformStreamState(),
    usageState: createTransformUsageState(),
    tools: new Map(),
    blockedToolIds: new Set(),
    lastUsage: null,
    assistantStarted: false,
    streamed: new Set(),
  };
}

function toOutputEvent(
  chunk: ClaudeOutputChunk,
  state: NormalizationState,
): ClaudeNormalizedOutputEvent {
  switch (chunk.type) {
    case 'text':
      return {
        type: 'text_delta',
        text: chunk.content,
      };
    case 'thinking':
      return {
        type: 'thinking_delta',
        text: chunk.content,
      };
    case 'tool_use':
    case 'subagent_tool_use':
      return normalizeToolStarted(chunk, state);
    case 'tool_result':
    case 'subagent_tool_result':
      return normalizeToolCompleted(chunk, state);
    case 'usage':
      state.lastUsage = chunk.usage;
      return {
        type: 'usage_updated',
        usage: chunk.usage,
      };
    case 'context_compacted':
      return {
        type: 'context_compacted',
      };
    case 'stop_hook':
      return { type: 'stop_hook', content: chunk.content };
  }
}

function sameUsageWindow(current: UsageInfo, next: UsageInfo): boolean {
  return current.contextWindow === next.contextWindow
    && current.percentage === next.percentage;
}

function normalizeToolStarted(
  chunk: Extract<ClaudeOutputChunk, { type: 'tool_use' | 'subagent_tool_use' }>,
  state: NormalizationState,
): ClaudeNormalizedOutputEvent {
  const identity: ToolIdentity = chunk.type === 'subagent_tool_use'
    ? {
      parentToolCallId: chunk.subagentId,
      toolScope: {
        kind: 'subagent',
        subagentId: chunk.subagentId,
      },
    }
    : {
      toolScope: { kind: 'main' },
    };
  state.tools.set(chunk.id, { identity, name: chunk.name });
  return {
    type: 'tool_started',
    toolCallId: chunk.id,
    ...identity,
    name: normalizeClaudeSessionToolName(chunk.name),
    input: chunk.input,
    ...(normalizeClaudeSessionToolName(chunk.name) !== chunk.name
      ? { providerPayload: { rawName: chunk.name } } : {}),
  };
}

function normalizeToolCompleted(
  chunk: Extract<ClaudeOutputChunk, { type: 'tool_result' | 'subagent_tool_result' }>,
  state: NormalizationState,
): ClaudeNormalizedOutputEvent {
  if (chunk.isBlocked) {
    state.blockedToolIds.add(chunk.id);
  }
  const tool = state.tools.get(chunk.id);
  const identity = tool?.identity ?? (
    chunk.type === 'subagent_tool_result'
      ? {
        parentToolCallId: chunk.subagentId,
        toolScope: {
          kind: 'subagent' as const,
          subagentId: chunk.subagentId,
        },
      }
      : { toolScope: { kind: 'main' as const } }
  );
  const resultDetails = normalizeClaudeToolResultDetails(chunk.toolUseResult);
  const providerPayload = chunk.toolUseResult !== undefined && carriesTaskResult(tool?.name)
    ? { rawOutput: chunk.toolUseResult }
    : undefined;
  return {
    type: 'tool_completed',
    toolCallId: chunk.id,
    ...identity,
    content: chunk.content,
    isError: chunk.isError,
    isBlocked: state.blockedToolIds.has(chunk.id),
    ...(resultDetails ? { resultDetails } : {}),
    ...(providerPayload ? { providerPayload } : {}),
  };
}

/**
 * Subagent launch/output results keep their native payload for the task-result interpreter.
 * A result whose call this normalizer never saw keeps it too, since its tool is unknown.
 */
function carriesTaskResult(name: string | undefined): boolean {
  return name === undefined || claudeSubagentAdapter.isSpawnTool(name) || claudeSubagentAdapter.isOutputTool(name);
}

function isAssistantOutputChunk(chunk: ClaudeOutputChunk): boolean {
  return (
    chunk.type === 'text'
    || chunk.type === 'thinking'
    || chunk.type === 'tool_use'
    || chunk.type === 'subagent_tool_use'
  );
}
