import type { SDKAssistantMessage } from '@anthropic-ai/claude-agent-sdk';

import type { AsyncSubagentStatus, ChatMessage } from '../../../core/types';

export interface SDKSessionReadResult {
  messages: SDKNativeMessage[];
  skippedLines: number;
  error?: string;
}

/** Stored in session JSONL files. Based on Claude Agent SDK internal format. */
export interface SDKNativeMessage {
  type: 'user' | 'assistant' | 'system' | 'result' | 'file-history-snapshot' | 'queue-operation' | 'attachment' | 'progress';
  attachment?: {
    type?: string;
    prompt?: string | SDKNativeContentBlock[];
    source_uuid?: string;
    commandMode?: string;
  };
  parentUuid?: string | null;
  /** Set on `compact_boundary`, whose `parentUuid` restarts the chain, to the pre-compaction parent. */
  logicalParentUuid?: string | null;
  /** Set on `compact_boundary`: records the compaction kept verbatim and the summary they follow. */
  compactMetadata?: {
    preservedMessages?: { anchorUuid: string; uuids: string[] };
    preservedSegment?: { headUuid: string; anchorUuid: string; tailUuid: string };
  };
  sessionId?: string;
  uuid?: string;
  timestamp?: string;
  requestId?: string;
  message?: {
    id?: string;
    /** Persisted transcripts are untrusted; readers validate the count. */
    usage?: { output_tokens?: unknown };
    role?: string;
    content?: string | SDKNativeContentBlock[];
    model?: string;
    stop_reason?: SDKAssistantMessage['message']['stop_reason'];
  };
  /** Includes transcript-only subtypes such as `turn_duration` that the SDK message types omit. */
  subtype?: string;
  durationMs?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  toolUseResult?: unknown;
  sourceToolAssistantUUID?: string;
  sourceToolUseID?: string;
  isMeta?: boolean;
  /** Native turn of a user-type record (Claude Code 2.1.274+). */
  promptId?: string;
  isSidechain?: boolean;
  agentId?: string;
  teamName?: string;
  operation?: string;
  content?: string;
}

export interface SDKNativeContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'thinking' | 'image';
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  source?: {
    type: 'base64';
    media_type: string;
    data: string;
  };
}

export interface SDKSessionLoadResult {
  messages: ChatMessage[];
  skippedLines: number;
  error?: string;
}

export interface AsyncSubagentResult {
  result: string;
  status: string;
  /** The notice carried only a summary; the full report lives in the sidecar. */
  summaryOnly: boolean;
}

export type ResolvedAsyncStatus = Exclude<AsyncSubagentStatus, 'pending'>;
