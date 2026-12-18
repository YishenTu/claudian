import * as fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import type * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  buildImageAttachmentFromBase64,
  parseImageDataUri,
} from '@/core/execution/imageAttachment';
import { extractUserDisplayContent } from '@/core/prompt/promptContext';
import { decodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';
import type { NormalizedCodexToolCall } from '@/providers/codex/normalization/codexToolNormalization';
import {
  extractCodexUserVisibleText,
  getCodexStopHookFeedback,
  joinCodexUserTextParts,
  trimCodexUserText,
} from '@/providers/codex/normalization/codexUserText';
import { forEachJSONLLine } from '@/utils/jsonlFile';
import { findLastJSONLLine } from '@/utils/jsonlTail';

import { normalizeWebSearchResults } from '../../../core/tools/toolResultDetails';
import type {
  ChatMessage,
  CitationGroup,
  ContentBlock,
  ImageAttachment,
  SubagentInfo,
  ToolCallInfo,
} from '../../../core/types';
import { createTurnStats, isTokenCount, settleInterruptedTurn } from '../../../core/types';
import {
  normalizeCodexMemoryCitation,
  stripCodexMemoryCitationMarkup,
} from '../normalization/CodexMemoryCitation';
import { getCodexQuestionAnswerKey, parseCodexQuestionReply } from '../normalization/codexQuestionNormalization';
import { applyCodexSubagentActivity, normalizeCodexSubagentActivity } from '../normalization/codexSubagentActivity';
import { buildCodexSubagentInfo } from '../normalization/codexSubagentNormalization';
import {
  appendCodexCommandOutput,
  CODEX_ASYNC_QUESTION_RESULT,
  CODEX_WEB_SEARCH_RESULT,
  codexScriptToolNamesMatch,
  codexToolRequestsMatch,
  decodeCodexExecEnvelopeCalls,
  extractCodexExecCellId,
  isCodexFailedToolStatus,
  isCodexInternalToolCall,
  isCodexSilentWriteStdinCall,
  isCodexToolOutputError,
  normalizeCodexMCPToolCompletion,
  normalizeCodexMCPToolInput,
  normalizeCodexMCPToolName,
  normalizeCodexToolCall,
  normalizeCodexToolResult,
  normalizeCodexWebSearchInput,
  parseCodexArguments,
  readCodexExecCellIdArgument,
  stringifyCodexToolOutput
} from '../normalization/codexToolNormalization';

interface PersistedMessagePart {
  image_url?: string;
  type?: string;
  text?: string;
}

interface PersistedMessagePayload {
  type: 'message';
  role?: string;
  content?: PersistedMessagePart[];
}

interface PersistedReasoningPayload {
  type: 'reasoning';
  summary?: Array<{ type?: string; text?: string } | string>;
  content?: Array<{ type?: string; text?: string } | string>;
  text?: string;
}

interface PersistedToolCallPayload {
  type: 'function_call' | 'custom_tool_call';
  name?: string;
  namespace?: string;
  arguments?: string;
  call_id?: string;
  input?: string;
}

interface PersistedToolCallOutputPayload {
  type: 'function_call_output' | 'custom_tool_call_output';
  call_id?: string;
  output?: string | unknown[];
}

interface PersistedWebSearchCallPayload {
  type: 'web_search_call';
  action?: {
    type?: string;
    query?: string;
    queries?: string[];
    url?: string;
    pattern?: string;
  };
  status?: string;
}

interface PersistedEventPayload {
  item?: {
    type?: string;
    kind?: string;
    id?: string;
    delivery?: string;
    questions?: unknown[];
    query?: string;
    action?: unknown;
    results?: unknown;
    command?: unknown;
    cwd?: unknown;
    parsed_cmd?: Array<{ cmd?: unknown }>;
    aggregated_output?: unknown;
    exit_code?: unknown;
    server?: unknown;
    tool?: unknown;
    arguments?: unknown;
    status?: unknown;
    result?: unknown;
    error?: unknown;
    fragments?: unknown;
  };
  type?: string;
  text?: string;
  message?: string;
  memory_citation?: unknown;
  memoryCitation?: unknown;
}

interface PersistedCompactionPayload {
  type: 'compaction';
  encrypted_content?: string;
}

export interface CodexSessionRecord {
  timestamp: number;
  type?: string;
  payload?: PersistedPayload;
  /** The header of a physical rollout, whose thread owns the records after it. */
  startsRollout?: boolean;
}

// ---------------------------------------------------------------------------
// Multi-bubble turn model
// ---------------------------------------------------------------------------

interface CodexAssistantBubble {
  contentChunks: string[];
  thinkingChunks: string[];
  toolCalls: ToolCallInfo[];
  toolIndexesById: Map<string, number>;
  contentBlocks: ContentBlock[];
  startedAt: number;
  lastEventAt: number;
  interrupted: boolean;
}

interface CodexTurnState {
  id: string;
  serverTurnId?: string;
  startedAt: number;
  outcome: { phase: 'open' | 'aborted' } | { phase: 'completed'; at: number; durationMs?: number };
  // Usage comes from separate response records and can precede completion.
  outputTokens?: number;
  lastEventAt: number;
  userTimestamp?: number;
  userChunks: string[];
  userImages: ImageAttachment[];
  assistantBubbles: CodexAssistantBubble[];
  activeBubbleIndex: number | null;
}

type PersistedPayload =
  | PersistedMessagePayload
  | PersistedReasoningPayload
  | PersistedToolCallPayload
  | PersistedToolCallOutputPayload
  | PersistedWebSearchCallPayload
  | PersistedCompactionPayload
  | PersistedEventPayload
  | undefined;

// ---------------------------------------------------------------------------
// Turn/bubble lifecycle helpers
// ---------------------------------------------------------------------------

function newBubble(timestamp: number): CodexAssistantBubble {
  return {
    contentChunks: [],
    thinkingChunks: [],
    toolCalls: [],
    toolIndexesById: new Map(),
    contentBlocks: [],
    startedAt: timestamp,
    lastEventAt: timestamp,
    interrupted: false,
  };
}

function newTurnState(id: string, timestamp: number): CodexTurnState {
  return {
    id,
    startedAt: timestamp,
    lastEventAt: timestamp,
    userChunks: [],
    userImages: [],
    assistantBubbles: [],
    activeBubbleIndex: null,
    outcome: { phase: 'open' },
  };
}

function createPersistedParseContext(): PersistedParseContext {
  return {
    turns: new Map(),
    turnOrder: [],
    currentTurnId: null,
    toolCallToTurn: new Map(),
    suppressedToolOutputIds: new Set(),
    terminalSessionToCommandId: new Map(),
    pendingStdinCalls: new Map(),
    execCellToCommandId: new Map(),
    execEnvelopeToolCallIds: new Map(),
    nativeCallCandidates: [],
    withheldExecCellIds: new Set(),
    observedNativeItemIds: new Set(),
    withheldExecOutputCallIds: new Set(),
    failedExecCallIds: new Set(),
    waitCallToCommand: new Map(),
    turnCounter: 0,
  };
}

function ensureTurn(
  turns: Map<string, CodexTurnState>,
  turnOrder: string[],
  preferredTurnId: string,
  currentTurnId: string | null,
  timestamp: number,
): CodexTurnState {
  const id = currentTurnId ?? preferredTurnId;
  const existing = turns.get(id);
  if (existing) {
    if (timestamp > 0 && timestamp > existing.lastEventAt) {
      existing.lastEventAt = timestamp;
    }
    return existing;
  }

  const turn = newTurnState(id, timestamp);
  turns.set(id, turn);
  turnOrder.push(id);
  return turn;
}

function ensureAssistantBubble(turn: CodexTurnState, timestamp: number): CodexAssistantBubble {
  if (turn.activeBubbleIndex !== null) {
    const bubble = turn.assistantBubbles[turn.activeBubbleIndex];
    if (timestamp > 0 && timestamp > bubble.lastEventAt) {
      bubble.lastEventAt = timestamp;
    }
    return bubble;
  }

  const bubble = newBubble(timestamp);
  turn.assistantBubbles.push(bubble);
  turn.activeBubbleIndex = turn.assistantBubbles.length - 1;
  return bubble;
}

function closeAssistantBubble(turn: CodexTurnState): void {
  turn.activeBubbleIndex = null;
}

function pushToolInvocation(bubble: CodexAssistantBubble, toolCall: ToolCallInfo): void {
  const existingIndex = bubble.toolIndexesById.get(toolCall.id);
  if (existingIndex !== undefined) {
    bubble.toolCalls[existingIndex] = toolCall;
    return;
  }

  bubble.toolIndexesById.set(toolCall.id, bubble.toolCalls.length);
  bubble.toolCalls.push(toolCall);
  bubble.contentBlocks.push({ type: 'tool_use', toolId: toolCall.id });
}

function appendUniqueChunk(chunks: string[], value: string): void {
  const trimmed = trimCodexUserText(value);
  if (!trimmed) return;
  if (chunks[chunks.length - 1] === trimmed) return;
  chunks.push(trimmed);
}

function appendOrderedTextChunk(
  bubble: CodexAssistantBubble,
  type: 'text' | 'thinking',
  value: string,
): void {
  const trimmed = value.trim();
  if (!trimmed) return;

  const chunks = type === 'text' ? bubble.contentChunks : bubble.thinkingChunks;
  const lastBlock = bubble.contentBlocks[bubble.contentBlocks.length - 1];
  if (lastBlock?.type === type) {
    if (chunks[chunks.length - 1] === trimmed) return;

    chunks.push(trimmed);
    lastBlock.content = `${lastBlock.content}\n\n${trimmed}`;
    return;
  }

  chunks.push(trimmed);
  bubble.contentBlocks.push({ type, content: trimmed });
}

function appendCitationBlock(bubble: CodexAssistantBubble, value: unknown): void {
  const citations = normalizeCodexMemoryCitation(value);
  if (!citations) return;

  const lastBlock = bubble.contentBlocks[bubble.contentBlocks.length - 1];
  if (
    lastBlock?.type === 'citations'
    && areCitationGroupsEqual(lastBlock.citations, citations)
  ) {
    return;
  }
  bubble.contentBlocks.push({ type: 'citations', citations });
}

function areCitationGroupsEqual(left: CitationGroup, right: CitationGroup): boolean {
  return left.kind === right.kind
    && left.entries.length === right.entries.length
    && left.entries.every((entry, index) => {
      const other = right.entries[index];
      return entry.path === other.path
        && entry.lineStart === other.lineStart
        && entry.lineEnd === other.lineEnd
        && entry.note === other.note;
    });
}

function appendPersistedAssistantText(
  bubble: CodexAssistantBubble,
  value: string,
): void {
  const trimmed = value.trim();
  if (!trimmed) return;

  const lastBlock = bubble.contentBlocks[bubble.contentBlocks.length - 1];
  const previousBlock = bubble.contentBlocks[bubble.contentBlocks.length - 2];
  if (
    lastBlock?.type === 'citations'
    && previousBlock?.type === 'text'
    && previousBlock.content.trim() === trimmed
  ) {
    return;
  }
  appendOrderedTextChunk(bubble, 'text', trimmed);
}

function appendUserChunk(turn: CodexTurnState, value: string, timestamp: number): void {
  const chunkCountBefore = turn.userChunks.length;
  appendUniqueChunk(turn.userChunks, value);

  if (turn.userChunks.length > chunkCountBefore && !turn.userTimestamp && timestamp > 0) {
    turn.userTimestamp = timestamp;
  }
}

function appendUserImages(
  turn: CodexTurnState,
  content: PersistedMessagePart[] | undefined,
  timestamp: number,
): void {
  const images = extractMessageImages(content, `codex-img-${turn.id}`, turn.userImages.length);
  if (images.length === 0) {
    return;
  }

  turn.userImages.push(...images);
  if (!turn.userTimestamp && timestamp > 0) {
    turn.userTimestamp = timestamp;
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function parseTimestamp(value: unknown): number {
  if (typeof value !== 'string') {
    return 0;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseSessionRecord(line: string): CodexSessionRecord | null {
  let parsed: {
    timestamp?: string;
    type?: string;
    payload?: PersistedPayload;
  };

  try {
    parsed = JSON.parse(line) as typeof parsed;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  return toCodexSessionRecord(parsed);
}

/** The session record of an already parsed transcript line. */
export function toCodexSessionRecord(parsed: { timestamp?: unknown; type?: unknown; payload?: unknown }): CodexSessionRecord {
  return {
    timestamp: parseTimestamp(parsed.timestamp),
    type: parsed.type as string | undefined,
    payload: parsed.payload as PersistedPayload,
  };
}

function extractMessageText(content: PersistedMessagePart[] | undefined): string {
  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .map(part => (typeof part?.text === 'string' ? part.text : ''))
    .join('');
}

function extractUserMessageText(content: PersistedMessagePart[] | undefined): string {
  if (!Array.isArray(content)) {
    return '';
  }

  return joinCodexUserTextParts(
    content.map(part => (typeof part?.text === 'string' ? part.text : '')),
  );
}

function extractMessageImages(
  content: PersistedMessagePart[] | undefined,
  idPrefix: string,
  startIndex = 0,
): ImageAttachment[] {
  if (!Array.isArray(content)) {
    return [];
  }

  const images: ImageAttachment[] = [];
  for (const part of content) {
    if (part?.type !== 'input_image') {
      continue;
    }

    const parsed = parseImageDataUri(part.image_url);
    if (!parsed) {
      continue;
    }

    const image = buildImageAttachmentFromBase64({
      data: parsed.data,
      id: `${idPrefix}-${startIndex + images.length}`,
      mediaType: parsed.mediaType,
      name: `image-${startIndex + images.length + 1}.${parsed.mediaType.split('/')[1]}`,
    });
    if (image) {
      images.push(image);
    }
  }

  return images;
}

function hasMessageImages(content: PersistedMessagePart[] | undefined): boolean {
  if (!Array.isArray(content)) {
    return false;
  }

  return content.some((part) => {
    if (part?.type !== 'input_image') {
      return false;
    }
    return parseImageDataUri(part.image_url) !== null;
  });
}

function joinTextParts(parts: Array<{ text?: string } | string>): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return part;
      return typeof part?.text === 'string' ? part.text : '';
    })
    .map(part => part.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function extractReasoningText(payload: PersistedReasoningPayload | PersistedEventPayload): string {
  if ('summary' in payload && Array.isArray(payload.summary) && payload.summary.length > 0) {
    return joinTextParts(payload.summary);
  }

  if ('content' in payload && Array.isArray(payload.content) && payload.content.length > 0) {
    return joinTextParts(payload.content);
  }

  return typeof payload.text === 'string' ? payload.text.trim() : '';
}

// ---------------------------------------------------------------------------
// Persisted-format (response_item) processing — with bubble model
// ---------------------------------------------------------------------------

interface PersistedRequest {
  name: string;
  input: Record<string, unknown>;
}

type PersistedNativeCall =
  // An output-owned request still prevents ambiguous matches.
  | { kind: 'request'; request: PersistedRequest; toolCallId?: string }
  | { kind: 'unresolved' }
  // After an opaque script finishes it can still own running commands, but no further MCP calls.
  | { kind: 'script'; callId: string; finished: boolean };

interface PersistedParseContext {
  turns: Map<string, CodexTurnState>;
  turnOrder: string[];
  currentTurnId: string | null;
  toolCallToTurn: Map<string, { turnId: string; bubbleIndex: number }>;
  suppressedToolOutputIds: Set<string>;
  terminalSessionToCommandId: Map<string, string>;
  pendingStdinCalls: Map<string, { parentCallId?: string }>;
  execCellToCommandId: Map<string, string>;
  execEnvelopeToolCallIds: Map<string, string[]>;
  /** Requests in the current turn that may own a native item, including ambiguous competitors. */
  nativeCallCandidates: PersistedNativeCall[];
  /** Yielded cells of scripts whose combined output is withheld. */
  withheldExecCellIds: Set<string>;
  /** Native items already seen; a repeated item must not complete another call. */
  observedNativeItemIds: Set<string>;
  /** Default working directory of the current turn. */
  workingDirectory?: string;
  /** Exec scripts whose unsplit output also carries hidden internal calls' values. */
  withheldExecOutputCallIds: Set<string>;
  failedExecCallIds: Set<string>;
  waitCallToCommand: Map<string, { commandCallId: string; cellId: string }>;
  turnCounter: number;
}

function nextTurnId(ctx: PersistedParseContext): string {
  ctx.turnCounter += 1;
  return `turn-${ctx.turnCounter}`;
}

function processPersistedToolCall(
  payload: PersistedToolCallPayload,
  timestamp: number,
  ctx: PersistedParseContext,
): void {
  const callId = payload.call_id;
  if (!callId) return;
  if (isCodexInternalToolCall(payload.name, payload.namespace)) {
    ctx.suppressedToolOutputIds.add(callId);
    return;
  }

  const rawArgs = payload.arguments ?? payload.input;
  const parsedArgs = parseCodexArguments(rawArgs);
  const normalized = normalizeCodexToolCall(payload.name, parsedArgs);
  const execEnvelopeCalls = payload.name === 'exec'
    ? decodeCodexExecEnvelopeCalls(parsedArgs)
    : null;
  // Script output is not attributed per call, so internal values cannot be separated from it.
  if (execEnvelopeCalls?.some(call => isCodexInternalToolCall(call.rawName))) ctx.withheldExecOutputCallIds.add(callId);
  if (execEnvelopeCalls?.every(call => isCodexInternalToolCall(call.rawName))) {
    ctx.suppressedToolOutputIds.add(callId);
    return;
  }
  const failedScript = payload.name === 'exec' && ctx.failedExecCallIds.has(callId);
  if (payload.name === 'exec' && !execEnvelopeCalls) {
    ctx.nativeCallCandidates.push({ kind: 'script', callId, finished: false });
  }
  const candidates = execEnvelopeCalls ?? [{ ...normalized, rawInput: parsedArgs }];
  candidates.forEach(({ name, input, rawInput }, index) => {
    if (name !== 'Bash' && name !== 'WebSearch' && !name.startsWith('mcp__')) return;
    // Direct/single command outputs own their result, but omitting them would
    // make an identical request in another script appear uniquely correlated.
    const toolCallId = execEnvelopeCalls && !failedScript && (name !== 'Bash' || execEnvelopeCalls.length > 1)
      ? (execEnvelopeCalls.length > 1 ? `${callId}:${index + 1}` : callId)
      : undefined;
    if (name === 'Bash') {
      const requestedDirectory = rawInput.workdir ?? rawInput.cwd ?? rawInput.workingDirectory;
      const workingDirectory = resolvePersistedWorkingDirectory(requestedDirectory, ctx.workingDirectory);
      if (workingDirectory === null) {
        ctx.nativeCallCandidates.push({ kind: 'unresolved' });
        return;
      }
      ctx.nativeCallCandidates.push({ kind: 'request', toolCallId, request: { name, input: {
        ...input,
        workingDirectory,
      } } });
    } else {
      ctx.nativeCallCandidates.push({ kind: 'request', toolCallId, request: { name, input } });
    }
  });
  // A failed script can stop before later calls or emit partial results. Its
  // source and output do not establish which nested tools actually executed.
  if (failedScript) {
    pushPersistedNormalizedToolCall(callId, { name: 'exec', input: parsedArgs }, timestamp, ctx);
    return;
  }
  if (execEnvelopeCalls && execEnvelopeCalls.length > 1) {
    const toolCallIds = execEnvelopeCalls.map((call, index) => {
      const nestedCallId = `${callId}:${index + 1}`;
      // A nested poll has no individual result in the script's aggregate output.
      if (isCodexSilentWriteStdinCall(call.name, call.input)) return nestedCallId;
      if (isCodexInternalToolCall(call.rawName)) ctx.suppressedToolOutputIds.add(nestedCallId);
      else processPersistedNormalizedToolCall(nestedCallId, call, timestamp, ctx);
      return nestedCallId;
    });
    ctx.execEnvelopeToolCallIds.set(callId, toolCallIds);
    if (!ctx.withheldExecOutputCallIds.has(callId)) {
      pushPersistedNormalizedToolCall(callId, { name: 'exec', input: parsedArgs }, timestamp, ctx);
    }
    return;
  }

  processPersistedNormalizedToolCall(callId, normalized, timestamp, ctx);
}

function processPersistedNormalizedToolCall(
  callId: string,
  normalized: NormalizedCodexToolCall,
  timestamp: number,
  ctx: PersistedParseContext,
): void {
  if (normalized.name === 'wait') {
    const cellId = readCodexExecCellIdArgument(normalized.input);
    if (cellId && ctx.withheldExecCellIds.delete(cellId)) {
      ctx.withheldExecOutputCallIds.add(callId);
      ctx.suppressedToolOutputIds.add(callId);
      return;
    }
    const commandCallId = cellId ? ctx.execCellToCommandId.get(cellId) : undefined;
    if (cellId && commandCallId) {
      ctx.waitCallToCommand.set(callId, { commandCallId, cellId });
      return;
    }
  }

  if (isCodexSilentWriteStdinCall(normalized.name, normalized.input)) {
    const terminalSessionId = readTerminalSessionIdArgument(normalized.input);
    const parentCallId = terminalSessionId
      ? ctx.terminalSessionToCommandId.get(terminalSessionId)
      : undefined;
    ctx.pendingStdinCalls.set(callId, { parentCallId });
    if (parentCallId) return;
    // Without a command owner, the poll's own call ID retains its output and
    // transcript position. Only an explicit empty acknowledgement removes it.
  }

  pushPersistedNormalizedToolCall(callId, normalized, timestamp, ctx);
}

function pushPersistedNormalizedToolCall(
  callId: string,
  normalized: NormalizedCodexToolCall,
  timestamp: number,
  ctx: PersistedParseContext,
): void {
  const turn = ensureTurn(
    ctx.turns,
    ctx.turnOrder,
    nextTurnId(ctx),
    ctx.currentTurnId,
    timestamp,
  );
  const bubble = ensureAssistantBubble(turn, timestamp);

  const toolCall: ToolCallInfo = {
    id: callId,
    name: normalized.name,
    input: normalized.input,
    ...(normalized.providerPayload ? { providerPayload: normalized.providerPayload } : {}),
    status: 'running',
  };

  pushToolInvocation(bubble, toolCall);

  ctx.toolCallToTurn.set(callId, {
    turnId: turn.id,
    bubbleIndex: turn.activeBubbleIndex!,
  });
}

function processPersistedToolOutput(
  payload: PersistedToolCallOutputPayload,
  timestamp: number,
  ctx: PersistedParseContext,
): void {
  const callId = payload.call_id;
  if (!callId) return;

  const withholdsOutput = ctx.withheldExecOutputCallIds.delete(callId);
  // output can be a string or an array (e.g. view_image returns image objects)
  const rawOutput = stringifyCodexToolOutput(payload.output);
  // A yielded withheld script continues through `wait` calls that carry the same combined output.
  const yieldedCellId = withholdsOutput ? extractCodexExecCellId(rawOutput) : undefined;
  if (yieldedCellId) ctx.withheldExecCellIds.add(yieldedCellId);
  const opaqueScript = ctx.nativeCallCandidates.find(call => call.kind === 'script' && call.callId === callId);
  // A yielded script continues in later `wait` calls.
  if (opaqueScript?.kind === 'script' && !extractCodexExecCellId(rawOutput)) opaqueScript.finished = true;

  const execEnvelopeToolCallIds = ctx.execEnvelopeToolCallIds.get(callId);
  if (execEnvelopeToolCallIds) {
    applyPersistedExecEnvelopeOutput(
      callId,
      execEnvelopeToolCallIds,
      payload.output,
      rawOutput,
      ctx,
      withholdsOutput,
    );
    ctx.execEnvelopeToolCallIds.delete(callId);
    return;
  }

  const waitCall = ctx.waitCallToCommand.get(callId);
  if (waitCall) {
    const parentToolCall = findPersistedToolCallById(ctx, waitCall.commandCallId);
    ctx.execCellToCommandId.delete(waitCall.cellId);
    if (parentToolCall) {
      applyPersistedToolOutput(parentToolCall, payload.output, rawOutput, ctx);
    }
    ctx.waitCallToCommand.delete(callId);
    return;
  }

  const pendingStdinCall = ctx.pendingStdinCalls.get(callId);
  if (pendingStdinCall) {
    ctx.pendingStdinCalls.delete(callId);
    if (pendingStdinCall.parentCallId) {
      const parentToolCall = findPersistedToolCallById(ctx, pendingStdinCall.parentCallId);
      if (parentToolCall) {
        applyPersistedToolOutput(parentToolCall, payload.output, rawOutput, ctx, {
          allowImplicitCommandCompletion: false,
        });
      }
      return;
    }
    const acknowledgement = normalizeCodexToolResult('exec', rawOutput).trim();
    if (!extractCodexExecCellId(rawOutput) && (!acknowledgement || acknowledgement === 'Input sent.')) {
      removePersistedToolCall(ctx, callId);
      return;
    }
  }

  if (ctx.suppressedToolOutputIds.delete(callId)) {
    return;
  }

  // Cross-turn resolution: look up where the tool call was originally pushed
  const origin = ctx.toolCallToTurn.get(callId);
  if (origin) {
    const originTurn = ctx.turns.get(origin.turnId);
    if (originTurn && origin.bubbleIndex < originTurn.assistantBubbles.length) {
      const originBubble = originTurn.assistantBubbles[origin.bubbleIndex];
      const existing = findBubbleToolCall(originBubble, callId);
      if (existing) {
        if (withholdsOutput) existing.status = isCodexToolOutputError(rawOutput) ? 'error' : 'completed';
        else applyPersistedToolOutput(existing, payload.output, rawOutput, ctx);
        return;
      }
    }
  }

  if (payload.type === 'custom_tool_call_output') {
    return;
  }

  // Fallback: push orphan entry into current turn
  const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), ctx.currentTurnId, timestamp);
  const bubble = ensureAssistantBubble(turn, timestamp);
  const normalizedResult = normalizeCodexToolResult('tool', rawOutput);

  pushToolInvocation(bubble, {
    id: callId,
    name: 'tool',
    input: {},
    status: isCodexToolOutputError(rawOutput) ? 'error' : 'completed',
    result: normalizedResult,
  });
}

function persistedRequestMatches(
  request: PersistedRequest,
  name: string,
  nativeInputs: Record<string, unknown>[],
): boolean {
  return codexScriptToolNamesMatch(request.name, name)
    && nativeInputs.some(input => codexToolRequestsMatch(name, request.input, input));
}

/** Claims the open script call a native item completes, when its request identifies exactly one. */
function claimPersistedExecCall(
  name: string,
  nativeInputs: Record<string, unknown>[],
  ctx: PersistedParseContext,
): ToolCallInfo | null {
  const matches = ctx.nativeCallCandidates.filter(candidate => {
    if (candidate.kind === 'request') return persistedRequestMatches(candidate.request, name, nativeInputs);
    return !(candidate.kind === 'script' && candidate.finished && name.startsWith('mcp__'));
  });
  const [call] = matches;
  if (matches.length !== 1 || call.kind !== 'request') return null;
  const toolCall = call.toolCallId ? findPersistedToolCallById(ctx, call.toolCallId) : null;
  // A decoded command can execute repeatedly inside a script. Retain its
  // request so a later identical command never appears falsely unique.
  if (name === 'Bash') call.toolCallId = undefined;
  else ctx.nativeCallCandidates.splice(ctx.nativeCallCandidates.indexOf(call), 1);
  return toolCall;
}

/** Undefined means absent; null means unresolvable and cannot establish native ownership. */
function resolvePersistedWorkingDirectory(directory: unknown, baseDirectory?: string): string | null | undefined {
  try {
    if (typeof directory !== 'string' || !directory) return baseDirectory && path.resolve(baseDirectory);
    const localDirectory = directory.startsWith('file:') ? fileURLToPath(directory) : directory;
    return path.resolve(baseDirectory ?? '', localDirectory);
  } catch {
    return null;
  }
}

function applyPersistedNativeExecItem(
  item: NonNullable<PersistedEventPayload['item']>,
  timestamp: number,
  ctx: PersistedParseContext,
): void {
  if (item.id) {
    if (ctx.observedNativeItemIds.has(item.id)) return;
    ctx.observedNativeItemIds.add(item.id);
  }
  if (item.type === 'Extension' && item.kind === 'web.search') {
    const input = normalizeCodexWebSearchInput({ query: item.query, action: item.action });
    const toolCall = claimPersistedExecCall('WebSearch', [input], ctx);
    const webSearchResults = normalizeWebSearchResults(item.results);
    if (toolCall && webSearchResults) toolCall.webSearchResults = webSearchResults;
    return;
  }
  if (item.type === 'McpToolCall') {
    const name = normalizeCodexMCPToolName(item.server, item.tool);
    const input = normalizeCodexMCPToolInput(item.arguments);
    let toolCall = claimPersistedExecCall(name, [input], ctx);
    if (toolCall) {
      // A single-call script's output is the script's rendering of this result, not the result.
      ctx.suppressedToolOutputIds.add(toolCall.id);
    } else if (item.id) {
      // Like live, an unclaimed call (opaque, ambiguous, or from a failed script) keeps its own card.
      pushPersistedNormalizedToolCall(item.id, { name, input }, timestamp, ctx);
      toolCall = findPersistedToolCallById(ctx, item.id);
    }
    if (!toolCall) return;
    const { result, isError } = normalizeCodexMCPToolCompletion(item.status, item.result, item.error);
    Object.assign(toolCall, { name, input, status: isError ? 'error' : 'completed', result });
    return;
  }
  const commands = [item.parsed_cmd?.[0]?.cmd, Array.isArray(item.command) ? item.command.at(-1) : item.command]
    .filter((command): command is string => typeof command === 'string' && command.length > 0);
  const workingDirectory = resolvePersistedWorkingDirectory(item.cwd);
  if (workingDirectory === null) return;
  const toolCall = claimPersistedExecCall('Bash', commands.map(command => ({ command, workingDirectory })), ctx);
  if (!toolCall || typeof item.aggregated_output !== 'string') return;
  toolCall.result = item.aggregated_output;
  if (typeof item.exit_code === 'number') toolCall.status = item.exit_code === 0 ? 'completed' : 'error';
}

function findPersistedToolCallById(ctx: PersistedParseContext, callId: string): ToolCallInfo | null {
  const origin = ctx.toolCallToTurn.get(callId);
  if (!origin) {
    return null;
  }

  const turn = ctx.turns.get(origin.turnId);
  if (!turn || origin.bubbleIndex >= turn.assistantBubbles.length) {
    return null;
  }

  return findBubbleToolCall(turn.assistantBubbles[origin.bubbleIndex], callId);
}

function findBubbleToolCall(bubble: CodexAssistantBubble, callId: string): ToolCallInfo | null {
  const index = bubble.toolIndexesById.get(callId);
  return index === undefined ? null : bubble.toolCalls[index];
}

function removePersistedToolCall(ctx: PersistedParseContext, callId: string): void {
  const origin = ctx.toolCallToTurn.get(callId);
  if (!origin) return;
  const bubble = ctx.turns.get(origin.turnId)?.assistantBubbles[origin.bubbleIndex];
  if (!bubble) return;
  bubble.toolCalls = bubble.toolCalls.filter(tool => tool.id !== callId);
  bubble.contentBlocks = bubble.contentBlocks.filter(block => block.type !== 'tool_use' || block.toolId !== callId);
  bubble.toolIndexesById.clear();
  bubble.toolCalls.forEach((tool, index) => bubble.toolIndexesById.set(tool.id, index));
  ctx.toolCallToTurn.delete(callId);
}

function applyPersistedExecEnvelopeOutput(
  envelopeCallId: string,
  toolCallIds: string[],
  rawOutputValue: string | unknown[] | undefined,
  rawOutputText: string,
  ctx: PersistedParseContext,
  withholdsOutput: boolean,
): void {
  const toolCalls = toolCallIds
    .map(toolCallId => findPersistedToolCallById(ctx, toolCallId))
    .filter((toolCall): toolCall is ToolCallInfo => toolCall !== null);

  // Output parts follow emission order, not call order. Keep them on the script.
  const isError = isCodexToolOutputError(rawOutputText);
  for (const toolCall of toolCalls) {
    // Calls completed by their native item keep its status.
    if (toolCall.status === 'running') toolCall.status = isError ? 'error' : 'completed';
  }

  const envelope = findPersistedToolCallById(ctx, envelopeCallId);
  if (envelope && !withholdsOutput) {
    applyPersistedToolOutput(envelope, rawOutputValue, rawOutputText, ctx);
  }
}

function readTerminalSessionIdArgument(input: Record<string, unknown>): string | undefined {
  const value = input.session_id ?? input.sessionId;
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function readPersistedCommandToolResult(rawOutputText: string): {
  output: string;
  status: 'running' | 'completed' | 'unknown';
  exitCode?: number;
  terminalSessionId?: string;
  execCellId?: string;
} {
  // Code-mode adds a script header before the command's JSON result.
  const outputMarker = 'Output:\n';
  const markerIndex = rawOutputText.startsWith('Script ') ? rawOutputText.indexOf(outputMarker) : -1;
  let commandResultText = markerIndex >= 0
    ? rawOutputText.slice(markerIndex + outputMarker.length)
    : rawOutputText;
  let metadata = parseCodexArguments(commandResultText);
  // Promise.allSettled results retain the command metadata under value.
  if (metadata.status === 'fulfilled' && metadata.value && typeof metadata.value === 'object'
    && !Array.isArray(metadata.value) && typeof (metadata.value as Record<string, unknown>).output === 'string') {
    metadata = metadata.value as Record<string, unknown>;
    commandResultText = JSON.stringify(metadata);
  }
  const exitCodeMatch = commandResultText.match(/(?:Exit code:|Process exited with code) (-?\d+)/i);
  const exitCode = typeof metadata.exit_code === 'number' && Number.isInteger(metadata.exit_code)
    ? metadata.exit_code
    : exitCodeMatch ? Number(exitCodeMatch[1]) : undefined;
  const runningMatch = commandResultText.match(/Process running with session ID\s*([^\n]+)/i);
  const terminalSessionId = readTerminalSessionIdArgument(metadata) || runningMatch?.[1]?.trim();
  const execCellId = extractCodexExecCellId(rawOutputText);

  return {
    output: normalizeCodexToolResult('Bash', commandResultText),
    status: exitCode !== undefined ? 'completed' : terminalSessionId || execCellId ? 'running' : 'unknown',
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(terminalSessionId ? { terminalSessionId } : {}),
    ...(execCellId ? { execCellId } : {}),
  };
}

function applyPersistedToolOutput(
  toolCall: ToolCallInfo,
  rawOutputValue: string | unknown[] | undefined,
  rawOutputText: string,
  ctx: PersistedParseContext,
  options: { allowImplicitCommandCompletion?: boolean } = {},
): void {
  if (toolCall.name === 'exec') {
    toolCall.result = appendCodexCommandOutput(toolCall.result, normalizeCodexToolResult('exec', rawOutputText));
    if (Array.isArray(rawOutputValue)) {
      const images = extractMessageImages(rawOutputValue as PersistedMessagePart[], toolCall.id)
        .map(({ data, mediaType }) => ({ kind: 'data' as const, data, mediaType }));
      if (images.length > 0) toolCall.resultImages = [...(toolCall.resultImages ?? []), ...images];
    }
    const cellId = extractCodexExecCellId(rawOutputText);
    if (cellId) {
      ctx.execCellToCommandId.set(cellId, toolCall.id);
      toolCall.status = 'running';
    } else {
      toolCall.status = isCodexToolOutputError(rawOutputText) ? 'error' : 'completed';
    }
    return;
  }

  if (toolCall.name === 'Bash' || toolCall.name === 'write_stdin') {
    const commandResult = readPersistedCommandToolResult(rawOutputText);
    toolCall.result = appendCodexCommandOutput(toolCall.result, commandResult.output);
    if (commandResult.terminalSessionId && toolCall.name === 'Bash') {
      ctx.terminalSessionToCommandId.set(commandResult.terminalSessionId, toolCall.id);
    }
    if (commandResult.execCellId) {
      ctx.execCellToCommandId.set(commandResult.execCellId, toolCall.id);
    }
    if (commandResult.execCellId || (commandResult.status === 'running' && toolCall.name === 'Bash')) {
      toolCall.status = 'running';
      return;
    }
    if (commandResult.status === 'unknown' && options.allowImplicitCommandCompletion === false) {
      return;
    }
    toolCall.status = commandResult.exitCode !== undefined
      ? commandResult.exitCode === 0 ? 'completed' : 'error'
      : isCodexToolOutputError(rawOutputText) || isCodexToolOutputError(commandResult.output) ? 'error' : 'completed';
    return;
  }

  toolCall.result = normalizePersistedToolOutput(toolCall, rawOutputValue, rawOutputText);
  toolCall.status = isCodexToolOutputError(rawOutputText) ? 'error' : 'completed';
}

function normalizePersistedToolOutput(
  toolCall: ToolCallInfo,
  rawOutputValue: string | unknown[] | undefined,
  rawOutputText: string,
): string {
  if (Array.isArray(rawOutputValue) && toolCall.name === 'Read') {
    const filePath = toolCall.input.file_path;
    if (typeof filePath === 'string' && filePath) {
      return filePath;
    }
  }

  return normalizeCodexToolResult(toolCall.name, rawOutputText);
}

function processPersistedWebSearchCall(
  payload: PersistedWebSearchCallPayload,
  timestamp: number,
  lineIndex: number,
  ctx: PersistedParseContext,
): void {
  const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), ctx.currentTurnId, timestamp);
  const bubble = ensureAssistantBubble(turn, timestamp);

  // Native web_search_call entries have no call_id. Use transcript line index
  // for stable, distinct IDs across repeated history loads.
  const callId = `tail-ws-${lineIndex}`;

  const input = normalizeCodexWebSearchInput({ action: payload.action });
  const isError = isCodexFailedToolStatus(payload.status);
  const isTerminal = isError || payload.status === 'completed';

  const toolCall: ToolCallInfo = {
    id: callId,
    name: 'WebSearch',
    input,
    status: isTerminal ? (isError ? 'error' : 'completed') : 'running',
    ...(isTerminal ? { result: CODEX_WEB_SEARCH_RESULT } : {}),
  };

  pushToolInvocation(bubble, toolCall);
}

function applyQuestionReplies(text: string, ctx: PersistedParseContext): boolean {
  const replies = parseCodexQuestionReply(text);
  for (const reply of replies) {
    const tool = findPersistedToolCallById(ctx, reply.callId);
    const question: unknown = Array.isArray(tool?.input.questions) ? tool.input.questions[reply.index] : undefined;
    if (tool?.input.replyMode === 'user-message' && question && typeof question === 'object' && 'question' in question && question.question === reply.question) {
      tool.resolvedAnswers = { ...tool.resolvedAnswers, [getCodexQuestionAnswerKey('id' in question ? question.id : undefined, reply.index)]: reply.answer };
    }
  }
  return replies.length > 0;
}

function processPersistedPayload(
  payload: PersistedPayload,
  timestamp: number,
  lineIndex: number,
  ctx: PersistedParseContext,
): void {
  if (!payload?.type) {
    return;
  }

  switch (payload.type) {
    case 'message': {
      const messagePayload = payload as PersistedMessagePayload;

      if (messagePayload.role === 'user') {
        const text = extractUserMessageText(messagePayload.content);
        const isQuestionReply = applyQuestionReplies(text, ctx);
        const visibleText = extractCodexUserVisibleText(text);
        const hasImages = hasMessageImages(messagePayload.content);
        if (visibleText === null && !hasImages && !isQuestionReply) break;

        // Close any active bubble in the current turn before starting user content
        if (ctx.currentTurnId) {
          const prevTurn = ctx.turns.get(ctx.currentTurnId);
          if (prevTurn) closeAssistantBubble(prevTurn);
        }

        // User message opens a new turn
        ctx.currentTurnId = null;
        const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), null, timestamp);
        ctx.currentTurnId = turn.id;
        if (isQuestionReply || visibleText !== null) {
          appendUserChunk(turn, isQuestionReply ? text : visibleText!, timestamp);
        }
        appendUserImages(turn, messagePayload.content, timestamp);
      } else if (messagePayload.role === 'assistant') {
        const text = stripCodexMemoryCitationMarkup(
          extractMessageText(messagePayload.content),
        );
        const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), ctx.currentTurnId, timestamp);
        const bubble = ensureAssistantBubble(turn, timestamp);
        if (text) {
          appendPersistedAssistantText(bubble, text);
        }
      }
      break;
    }

    case 'reasoning': {
      const reasoningPayload = payload as PersistedReasoningPayload;
      const text = extractReasoningText(reasoningPayload);
      if (!text) break;

      const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), ctx.currentTurnId, timestamp);
      const bubble = ensureAssistantBubble(turn, timestamp);
      appendOrderedTextChunk(bubble, 'thinking', text);
      break;
    }

    case 'function_call':
    case 'custom_tool_call':
      processPersistedToolCall(payload as PersistedToolCallPayload, timestamp, ctx);
      break;

    case 'function_call_output':
    case 'custom_tool_call_output':
      processPersistedToolOutput(payload as PersistedToolCallOutputPayload, timestamp, ctx);
      break;

    case 'web_search_call':
      processPersistedWebSearchCall(payload as PersistedWebSearchCallPayload, timestamp, lineIndex, ctx);
      break;

    case 'compaction':
      break;

    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// event_msg processing
// ---------------------------------------------------------------------------

/** A blocking Stop hook continues the running turn: the reply before it and the work after it share one response. */
function appendPersistedStopHook(fragments: unknown, timestamp: number, ctx: PersistedParseContext): void {
  const feedback = getCodexStopHookFeedback(fragments);
  if (feedback === null || !ctx.currentTurnId) return;
  const turn = ctx.turns.get(ctx.currentTurnId);
  if (!turn) return;
  const elapsedMs = timestamp - turn.startedAt;
  ensureAssistantBubble(turn, timestamp).contentBlocks.push({ type: 'stop_hook', content: feedback,
    ...(turn.startedAt > 0 && elapsedMs >= 0 ? { elapsedSeconds: Math.floor(elapsedMs / 1_000) } : {}) });
}

function extractServerTurnId(payload: PersistedEventPayload): string | undefined {
  const turnId = (payload as Record<string, unknown>).turn_id;
  return typeof turnId === 'string' ? turnId : undefined;
}

function processEventMsg(
  payload: PersistedEventPayload,
  timestamp: number,
  ctx: PersistedParseContext,
): void {
  if (!payload?.type) return;

  switch (payload.type) {
    case 'item_completed': {
      const activity = normalizeCodexSubagentActivity((payload as Record<string, unknown>).item);
      if (activity?.kind === 'started' && !ctx.toolCallToTurn.has(activity.id)) {
        pushPersistedNormalizedToolCall(activity.id, { name: 'spawn_agent', input: { task_name: activity.agentPath } }, timestamp, ctx);
      }
      const item = payload.item;
      if (item?.type === 'HookPrompt') {
        appendPersistedStopHook(item.fragments, timestamp, ctx);
        break;
      }
      if ((item?.type === 'Extension' && item.kind === 'web.search') || item?.type === 'CommandExecution' || item?.type === 'McpToolCall') {
        applyPersistedNativeExecItem(item, timestamp, ctx);
        break;
      }
      if ((item?.type !== 'AgentMessage' && item?.type !== 'agentMessage')
        || item.delivery !== 'async' || !item.id || !Array.isArray(item.questions)) break;
      if (!findPersistedToolCallById(ctx, item.id)) {
        processPersistedToolCall({ type: 'function_call', call_id: item.id, name: 'request_user_input_async', arguments: JSON.stringify({ questions: item.questions }) }, timestamp, ctx);
      }
      const tool = findPersistedToolCallById(ctx, item.id);
      if (tool && tool.status === 'running') {
        tool.status = 'completed';
        tool.result = CODEX_ASYNC_QUESTION_RESULT;
      }
      break;
    }

    case 'task_started': {
      // Native items complete their calls within the same turn.
      ctx.nativeCallCandidates.length = 0;
      const serverTurnId = extractServerTurnId(payload);
      const id = nextTurnId(ctx);
      const turn = ensureTurn(ctx.turns, ctx.turnOrder, id, null, timestamp);
      turn.startedAt = timestamp;
      if (serverTurnId) turn.serverTurnId = serverTurnId;
      ctx.currentTurnId = turn.id;
      break;
    }

    case 'task_complete': {
      if (ctx.currentTurnId) {
        const turn = ctx.turns.get(ctx.currentTurnId);
        if (turn) {
          const duration = (payload as Record<string, unknown>).duration_ms;
          turn.outcome = { phase: 'completed', at: timestamp, durationMs: typeof duration === 'number' ? duration : undefined };
          closeAssistantBubble(turn);
          const serverTurnId = extractServerTurnId(payload);
          if (serverTurnId && !turn.serverTurnId) turn.serverTurnId = serverTurnId;
        }
      }
      ctx.currentTurnId = null;
      break;
    }

    case 'turn_aborted': {
      if (ctx.currentTurnId) {
        const turn = ctx.turns.get(ctx.currentTurnId);
        if (turn) {
          const bubble = ensureAssistantBubble(turn, timestamp);
          bubble.interrupted = true;
          closeAssistantBubble(turn);
          turn.outcome = { phase: 'aborted' };
        }
      }
      ctx.currentTurnId = null;
      break;
    }

    case 'user_message': {
      const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), ctx.currentTurnId, timestamp);
      const msg = payload.message;
      if (typeof msg === 'string') {
        const isQuestionReply = applyQuestionReplies(msg, ctx);
        const visibleText = extractCodexUserVisibleText(msg);
        if (isQuestionReply || visibleText !== null) {
          appendUserChunk(turn, isQuestionReply ? msg : visibleText!, timestamp);
        }
      }
      break;
    }

    case 'agent_message': {
      const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), ctx.currentTurnId, timestamp);
      const bubble = ensureAssistantBubble(turn, timestamp);
      const msg = payload.message;
      if (typeof msg === 'string') {
        appendPersistedAssistantText(
          bubble,
          stripCodexMemoryCitationMarkup(msg),
        );
      }
      appendCitationBlock(
        bubble,
        payload.memory_citation ?? payload.memoryCitation,
      );
      break;
    }

    case 'agent_reasoning': {
      const text = extractReasoningText(payload);
      if (!text) break;

      const turn = ensureTurn(ctx.turns, ctx.turnOrder, nextTurnId(ctx), ctx.currentTurnId, timestamp);
      const bubble = ensureAssistantBubble(turn, timestamp);
      appendOrderedTextChunk(bubble, 'thinking', text);
      break;
    }

    case 'context_compacted': {
      const activeTurnId = ctx.currentTurnId;
      if (activeTurnId) {
        const activeTurn = ctx.turns.get(activeTurnId);
        if (activeTurn) closeAssistantBubble(activeTurn);
      }

      // Auto-compaction can occur in the middle of a running turn. Keep the
      // boundary in that turn so later records retain their turn ownership.
      const turn = ensureTurn(
        ctx.turns,
        ctx.turnOrder,
        nextTurnId(ctx),
        activeTurnId,
        timestamp,
      );
      const bubble = ensureAssistantBubble(turn, timestamp);
      bubble.contentBlocks.push({ type: 'context_compacted' });
      closeAssistantBubble(turn);
      break;
    }

    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Flush multi-bubble turns to ChatMessage[]
// ---------------------------------------------------------------------------

function flushBubbleTurnMessages(
  turn: CodexTurnState,
  msgIndex: number,
): { messages: ChatMessage[]; nextMsgIndex: number } {
  const messages: ChatMessage[] = [];

  const rawUserText = turn.userChunks.join('\n');
  const isQuestionReply = parseCodexQuestionReply(rawUserText).length > 0;
  const visibleUserText = extractCodexUserVisibleText(rawUserText);
  const userImages = turn.userImages.length > 0 ? turn.userImages : undefined;
  if (visibleUserText || userImages || isQuestionReply) {
    const sessionMessage = decodeSessionMessage(rawUserText);
    const extractedDisplay = visibleUserText ? extractUserDisplayContent(visibleUserText) : undefined;
    const displayContent = extractedDisplay ?? (isQuestionReply ? visibleUserText ?? '' : undefined);
    messages.push({
      id: `codex-msg-${msgIndex}`,
      role: 'user',
      ...(sessionMessage ? { sessionMessage: { from: sessionMessage.from, sessionId: sessionMessage.sessionId } } : {}),
      content: isQuestionReply ? rawUserText : visibleUserText ?? '',
      ...(displayContent !== undefined ? { displayContent } : {}),
      ...(userImages ? { images: userImages } : {}),
      ...(turn.serverTurnId ? { userMessageId: turn.serverTurnId } : {}),
      timestamp: turn.userTimestamp || turn.startedAt || Date.now(),
    });
    msgIndex += 1;
  }

  let lastAssistantTimestamp = 0;
  const assistantMessages: ChatMessage[] = [];

  for (const bubble of turn.assistantBubbles) {
    const contentText = bubble.contentChunks.join('\n\n');
    const thinkingText = bubble.thinkingChunks.join('\n\n');
    const hasContent = contentText.trim().length > 0;
    const hasThinking = thinkingText.trim().length > 0;
    const hasToolCalls = bubble.toolCalls.length > 0;
    const hasCitations = bubble.contentBlocks.some(block => block.type === 'citations');
    const hasCompactBoundary = bubble.contentBlocks.some(b => b.type === 'context_compacted');

    if (!hasContent && !hasThinking && !hasToolCalls && !hasCitations && !hasCompactBoundary) {
      if (bubble.interrupted) {
        messages.push({
          id: `codex-msg-${msgIndex}`,
          role: 'assistant',
          content: '',
          timestamp: bubble.startedAt || turn.startedAt || Date.now(),
          isInterrupt: true,
        });
        msgIndex += 1;
      }
      continue;
    }

    const contentBlocks = bubble.contentBlocks;

    const msg: ChatMessage = {
      id: `codex-msg-${msgIndex}`,
      role: 'assistant',
      content: contentText.trim(),
      timestamp: bubble.startedAt || turn.startedAt || Date.now(),
      toolCalls: hasToolCalls ? bubble.toolCalls : undefined,
      contentBlocks: contentBlocks.length > 0 ? contentBlocks : undefined,
    };

    if (bubble.interrupted) {
      msg.isInterrupt = true;
    }

    if (bubble.lastEventAt > lastAssistantTimestamp) {
      lastAssistantTimestamp = bubble.lastEventAt;
    }

    assistantMessages.push(msg);
    messages.push(msg);
    msgIndex += 1;
  }

  if (assistantMessages.length > 0 && turn.userTimestamp && lastAssistantTimestamp > turn.userTimestamp) {
    const durationMs = lastAssistantTimestamp - turn.userTimestamp;
    const lastMsg = assistantMessages[assistantMessages.length - 1];
    lastMsg.durationSeconds = Math.round(durationMs / 1000);
  }
  // A turn's bubbles share its native turn ID; an interrupted one has no completion.
  for (const message of messages) if (message.role === 'assistant') message.turnId = turn.id;
  if (turn.assistantBubbles.some(bubble => bubble.interrupted)) settleInterruptedTurn(assistantMessages);

  if (turn.outcome.phase === 'completed' && assistantMessages.length > 0) {
    const lastNonInterrupt = [...assistantMessages].reverse().find(m => !m.isInterrupt);
    if (lastNonInterrupt) {
      lastNonInterrupt.completedAt = turn.outcome.at || undefined;
      lastNonInterrupt.turnStats = createTurnStats(turn.outputTokens, turn.outcome.durationMs);
      if (turn.serverTurnId) lastNonInterrupt.assistantMessageId = turn.serverTurnId;
    }
  }

  return { messages, nextMsgIndex: msgIndex };
}

// ---------------------------------------------------------------------------
// Session file discovery
// ---------------------------------------------------------------------------

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function getPathModuleForSessionPath(sessionPath: string): typeof path.posix {
  return (!path.posix.isAbsolute(sessionPath) || sessionPath.startsWith('//'))
    && (sessionPath.includes('\\') || /^[A-Za-z]:/.test(sessionPath))
    ? path.win32
    : path.posix;
}

export function deriveCodexSessionsRootFromSessionPath(
  sessionFilePath: string | null | undefined,
): string | null {
  if (!sessionFilePath) {
    return null;
  }

  const pathModule = getPathModuleForSessionPath(sessionFilePath);
  let current = pathModule.dirname(pathModule.normalize(sessionFilePath));
  let previous: string | null = null;

  while (current && current !== previous) {
    if (pathModule.basename(current).toLowerCase() === 'sessions') {
      return current;
    }
    previous = current;
    current = pathModule.dirname(current);
  }

  return null;
}

export async function findCodexSessionFileAsync(
  threadId: string,
  root: string = path.join(os.homedir(), '.codex', 'sessions'),
  timeoutMs = 10_000,
  dependencies: CodexSessionFileLookupDependencies = {},
): Promise<string | null> {
  if (!threadId || !SAFE_SESSION_ID_PATTERN.test(threadId)) {
    return null;
  }

  // Codex compresses older rollouts in place.
  const rolloutNames = [`-${threadId}.jsonl`, `_${threadId}.jsonl`, `-${threadId}.jsonl.zst`, `_${threadId}.jsonl.zst`];
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const pathExists = dependencies.pathExists ?? defaultPathExists;
  const readDirectory = dependencies.readDirectory
    ?? ((value: string) => fsp.readdir(value, { withFileTypes: true }));
  try {
    if (!(await runBeforeDeadline(() => pathExists(root), deadline))) {
      return null;
    }
    const directPath = path.join(root, `${threadId}.jsonl`);
    if (await runBeforeDeadline(() => pathExists(directPath), deadline)) {
      return directPath;
    }
  } catch {
    return null;
  }

  const stack = [root];
  while (stack.length > 0 && Date.now() <= deadline) {
    const current = stack.pop();
    if (!current) continue;

    let entries: fs.Dirent[];
    try {
      entries = await runBeforeDeadline(() => readDirectory(current), deadline);
    } catch (error) {
      if (error instanceof CodexHistoryDeadlineError) {
        return null;
      }
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && rolloutNames.some(name => entry.name.endsWith(name))) {
        return fullPath;
      }
    }
  }
  return null;
}

export interface CodexSessionFileLookupDependencies {
  pathExists?: (value: string) => Promise<boolean>;
  readDirectory?: (value: string) => Promise<fs.Dirent[]>;
}

/**
 * The bounded lookup's deadline passed. Callers branch on this error rather than the clock, because
 * the deadline timer can fire slightly before `Date.now()` reaches the deadline.
 */
export class CodexHistoryDeadlineError extends Error {
  constructor() {
    super('Codex history lookup deadline exceeded.');
    this.name = 'CodexHistoryDeadlineError';
  }
}

/** Rejects once the deadline passes, so a stalled filesystem cannot hold a bounded lookup open. */
export async function runBeforeDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
): Promise<T> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new CodexHistoryDeadlineError();
  }

  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new CodexHistoryDeadlineError());
    }, remainingMs);
    operation().then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        // Keep error objects intact; callers branch on codes such as ENOENT.
        reject(typeof error === 'object' && error !== null ? error as Error : new Error(String(error)));
      },
    );
  });
}

async function defaultPathExists(value: string): Promise<boolean> {
  try {
    await fsp.access(value);
    return true;
  } catch {
    return false;
  }
}

/** A replacement rollout ends in its immutable generation ID, following the stable thread ID. */
export function codexRewindGeneration(file: string): string | undefined {
  return /_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl(?:\.zst)?$/i.exec(path.basename(file))?.[1];
}

type RolloutSegment = { file: string; end?: number };

type HistoryBase = { thread_id: string; end_byte_offset: number };

function parseHistoryBase(line: string, requireHeader: boolean): HistoryBase | undefined {
  const header = parseSessionRecord(line);
  if (header?.type === 'session_meta') {
    return (header.payload as { history_base?: HistoryBase } | undefined)?.history_base;
  }
  if (requireHeader) throw new Error('Invalid Codex rollout header');
  return undefined;
}

/**
 * Reads a thread's whole history in order. A rewind or a fork starts a rollout that records only later turns; its
 * header's `history_base` names the rollout, and the exclusive byte offset within it, that it continues.
 * `accept` also learns which lines start a rollout.
 */
async function readRolloutHistory(
  file: string,
  accept: (line: string, startsRollout: boolean) => boolean | void,
  options?: Parameters<typeof forEachJSONLLine>[2],
): Promise<void> {
  // Most rollouts have no base, so the header is checked as part of the only read they need.
  let base: HistoryBase | undefined;
  let first = true;
  await forEachJSONLLine(file, line => {
    if (!first) return accept(line, false);
    first = false;
    base = parseHistoryBase(line, !!codexRewindGeneration(file));
    return base ? false : accept(line, true);
  }, options);
  if (!base) return;

  for (const segment of [...await resolveRolloutAncestry(file, base), { file }]) {
    let bytes = 0;
    let stopped = false;
    await forEachJSONLLine(segment.file, line => {
      if (segment.end !== undefined && bytes >= segment.end) return false;
      const startsRollout = bytes === 0;
      bytes += Buffer.byteLength(line) + 1;
      if (segment.end !== undefined && bytes > segment.end) throw new Error('Invalid Codex history boundary');
      stopped = accept(line, startsRollout) === false;
      return !stopped && bytes !== segment.end;
    }, options);
    if (stopped) return;
    if (segment.end !== undefined && bytes !== segment.end) throw new Error('Incomplete Codex rollout ancestry');
  }
}

/**
 * The rollout prefixes that a rollout continues, oldest first. A fork whose ancestor was deleted keeps its readable
 * turns; a rewound thread rejects, since its own rollout may hold none of the turns the rewind kept.
 */
async function resolveRolloutAncestry(file: string, fileBase: HistoryBase): Promise<RolloutSegment[]> {
  const segments: RolloutSegment[] = [];
  const visited = new Set([file]);
  const root = deriveCodexSessionsRootFromSessionPath(file);
  const archived = path.dirname(file);
  const roots = root ? [root, path.join(path.dirname(root), 'archived_sessions')]
    : path.basename(archived) === 'archived_sessions' ? [archived, path.join(path.dirname(archived), 'sessions')] : [archived];
  const deadline = Date.now() + 10_000;
  let current = file;
  let base: HistoryBase | undefined = fileBase;
  while (base) {
    if (!Number.isSafeInteger(base.end_byte_offset) || base.end_byte_offset < 0) throw new Error('Invalid Codex history boundary');
    let parent: string | null = null;
    for (const location of [path.dirname(current), ...roots]) {
      parent = await findCodexSessionFileAsync(base.thread_id, location, deadline - Date.now());
      if (parent) break;
    }
    // A search cut short by the deadline does not show that the ancestor is gone.
    if (!parent && !codexRewindGeneration(file) && Date.now() < deadline) return segments;
    if (!parent || visited.has(parent)) throw new Error('Cannot resolve Codex rollout ancestry');
    segments.unshift({ file: parent, end: base.end_byte_offset });
    visited.add(parent);
    current = parent;
    base = undefined;
    await forEachJSONLLine(current, line => {
      base = parseHistoryBase(line, true);
      return false;
    }, { chunkBytes: MODEL_RECOVERY_CHUNK_BYTES });
  }
  return segments;
}

/**
 * Streams a native transcript into records without materializing the whole file as one string.
 * Returns null when the file is missing; every other read failure rejects so callers never mistake
 * an unreadable transcript for an empty one. Malformed lines are skipped.
 */
export async function readCodexSessionRecords(filePath: string): Promise<CodexSessionRecord[] | null> {
  const records: CodexSessionRecord[] = [];
  try {
    await readRolloutHistory(filePath, (line, startsRollout) => {
      const record = parseSessionRecord(line);
      if (record) records.push(startsRollout ? { ...record, startsRollout } : record);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
  return records;
}

/** Missing transcripts have no history; other read failures reject. */
export async function parseCodexSessionFileAsync(filePath: string): Promise<ChatMessage[]> {
  const records = await readCodexSessionRecords(filePath);
  return records ? parseModernSessionTurns(records).flatMap(turn => turn.messages) : [];
}

export interface CodexParsedTurn {
  turnId: string | null;
  messages: ChatMessage[];
}

/** Shared checkpoint rules for in-memory and streaming model recovery. */
const MODEL_RECOVERY_CHUNK_BYTES = 64 * 1024;

type TurnContextRecord = { payload?: { model?: unknown; turn_id?: unknown } };

/** A `turn_context` record, or null for any other or malformed line. */
function parseTurnContext(line: string): TurnContextRecord | null {
  // Every turn_context record names its type, so other lines skip JSON parsing.
  if (!line.includes('turn_context')) return null;
  try {
    const record = JSON.parse(line) as ({ type?: unknown } & TurnContextRecord) | null;
    return record?.type === 'turn_context' ? record : null;
  } catch {
    // Ignore malformed provider-native transcript records.
    return null;
  }
}

function turnContextModel(record: TurnContextRecord): string | null {
  return typeof record.payload?.model === 'string' ? record.payload.model.trim() || null : null;
}

class SessionModelReader {
  #model: string | null = null;
  #position: { phase: 'reading' | 'reached' } | { phase: 'seeking'; checkpoint: string };

  constructor(checkpoint?: string) {
    this.#position = checkpoint ? { phase: 'seeking', checkpoint } : { phase: 'reading' };
  }

  accept(line: string): boolean {
    const record = parseTurnContext(line);
    if (record) {
      this.#model = turnContextModel(record) ?? this.#model;
      if (this.#position.phase === 'seeking' && record.payload?.turn_id === this.#position.checkpoint) {
        this.#position = { phase: 'reached' };
      }
    }
    return this.#position.phase !== 'reached';
  }

  result(): string | null { return this.#position.phase === 'seeking' ? null : this.#model; }
}

/**
 * The model of the newest turn context, or of the newest one through a rewind checkpoint. Without a
 * checkpoint an uncompressed rollout is read backward from its end; checkpoint recovery streams forward
 * because it ends at the checkpoint's first turn context, and does not read the remainder of the file.
 */
export async function readCodexSessionModel(file: string, resumeAtTurnId?: string): Promise<string | null> {
  // A rewound thread's model is trusted only once the history it continues resolves.
  if (!resumeAtTurnId && !file.endsWith('.zst') && !codexRewindGeneration(file)) {
    const search = await findLastJSONLLine(file, (line) => {
      const record = parseTurnContext(line);
      return record && turnContextModel(record);
    });
    if (search?.kind === 'found') return search.value;
    // An unreadable file, a model beyond the largest window, or one only in inherited history: the forward read decides.
  }
  const reader = new SessionModelReader(resumeAtTurnId);
  await readRolloutHistory(file, line => reader.accept(line), { chunkBytes: MODEL_RECOVERY_CHUNK_BYTES });
  return reader.result();
}

function parseCodexSessionRecordLines(lines: readonly string[]): CodexSessionRecord[] {
  return lines
    .map(parseSessionRecord)
    .filter((record): record is CodexSessionRecord => record !== null);
}

export function parseCodexSessionTurns(content: string | CodexSessionRecord[], throughTurnId?: string): CodexParsedTurn[] {
  const records = typeof content === 'string' ? parseCodexSessionRecordLines(content.split('\n')) : content;
  const end = throughTurnId ? findTurnAfter(records, throughTurnId) : -1;
  return parseModernSessionTurns(end >= 0 ? records.slice(0, end) : records);
}

/**
 * Every turn of a transcript, and its turns through a checkpoint as `parseCodexSessionTurns` reads them.
 * Later records can still complete earlier turns, so the prefix is a separate replay unless the
 * checkpoint's turn is the last one.
 */
export function parseCodexSessionTurnsThrough(
  records: CodexSessionRecord[],
  throughTurnId: string,
): { turns: CodexParsedTurn[]; throughTurns: CodexParsedTurn[] } {
  const turns = parseModernSessionTurns(records);
  const end = throughTurnId ? findTurnAfter(records, throughTurnId) : -1;
  return { turns, throughTurns: end >= 0 ? parseModernSessionTurns(records.slice(0, end)) : turns };
}

/** Index of the first turn start after the checkpoint's turn; -1 when there is none. */
function findTurnAfter(records: CodexSessionRecord[], throughTurnId: string): number {
  let reached = false;
  return records.findIndex(record => {
    const payload = record.payload as Record<string, unknown> | undefined;
    if (record.type !== 'event_msg' || payload?.type !== 'task_started') return false;
    if (reached && payload.turn_id !== throughTurnId) return true;
    if (payload.turn_id === throughTurnId) reached = true;
    return false;
  });
}

// ---------------------------------------------------------------------------
// Modern (response_item + event_msg) parser — bubble model
// ---------------------------------------------------------------------------

function parseModernSessionTurns(records: CodexSessionRecord[]): CodexParsedTurn[] {
  const ctx = createPersistedParseContext();
  let threadId: string | undefined;
  const turnOutputTokens = new Map<string, number | undefined>();
  const rawCallIds = new Set<string>();
  const compactedRecordsWithEvent = new Set<CodexSessionRecord>();
  let pendingCompactionRecord: CodexSessionRecord | undefined;

  // Index completed script failures before projecting their calls. Also pair
  // older compaction records with their explicit marker without replaying context.
  for (const record of records) {
    const payload = record.payload;
    if (record.type === 'response_item'
      && (payload?.type === 'function_call' || payload?.type === 'custom_tool_call')) {
      const call = payload as PersistedToolCallPayload;
      if (call.call_id) rawCallIds.add(call.call_id);
    }
    if (record.type === 'response_item'
      && (payload?.type === 'custom_tool_call_output' || payload?.type === 'function_call_output')) {
      const output = payload as PersistedToolCallOutputPayload;
      if (output.call_id && /^Script failed(?:\r?\n|$)/.test(stringifyCodexToolOutput(output.output))) {
        ctx.failedExecCallIds.add(output.call_id);
      }
    }
    if (record.type === 'compacted') {
      pendingCompactionRecord = record;
    } else if (record.type === 'event_msg' && payload?.type === 'context_compacted') {
      if (pendingCompactionRecord) compactedRecordsWithEvent.add(pendingCompactionRecord);
      pendingCompactionRecord = undefined;
    } else if (record.type === 'response_item' || record.type === 'event_msg') {
      // A later visible turn must not consume an earlier record-only boundary.
      pendingCompactionRecord = undefined;
    }
  }

  for (const [lineIndex, parsed] of records.entries()) {
    const timestamp = parsed.timestamp;

    const payload = parsed.payload as Record<string, unknown> | undefined;
    if (parsed.type === 'session_meta') {
      // Within a rollout, a fork's own header precedes inherited parent metadata.
      if (parsed.startsRollout || threadId === undefined) threadId = typeof payload?.id === 'string' ? payload.id : undefined;
    }
    if (parsed.type === 'turn_context' && typeof payload?.cwd === 'string') {
      ctx.workingDirectory = payload.cwd;
    }
    if (parsed.type === 'token_usage_record' && threadId && payload?.thread_id === threadId) {
      if (typeof payload.turn_id === 'string') {
        const usage = payload.turn_token_usage as { output_tokens?: unknown } | undefined;
        turnOutputTokens.set(payload.turn_id, isTokenCount(usage?.output_tokens) ? usage.output_tokens : undefined);
      }
      continue;
    }

    if (parsed.type === 'event_msg') {
      const activity = payload?.type === 'item_completed' ? normalizeCodexSubagentActivity(payload.item) : undefined;
      if (activity?.kind === 'interacted' && !rawCallIds.has(activity.id) && !ctx.toolCallToTurn.has(activity.id)) {
        // Keep the interaction in its parent turn even when raw calls are missing.
        pushPersistedNormalizedToolCall(activity.id, { name: 'send_input', input: { id: activity.agentThreadId } }, timestamp, ctx);
        processPersistedToolOutput({ type: 'function_call_output', call_id: activity.id, output: '' }, timestamp, ctx);
      }
      processEventMsg(parsed.payload as PersistedEventPayload, timestamp, ctx);
      continue;
    }

    if (parsed.type === 'compacted') {
      // Newer transcripts can omit the companion context_compacted event.
      // Restore only the boundary, never replacement_history or its summary.
      if (!compactedRecordsWithEvent.has(parsed)) {
        processEventMsg({ type: 'context_compacted' }, timestamp, ctx);
      }
      continue;
    }

    if (parsed.type === 'response_item') {
      processPersistedPayload(parsed.payload, timestamp, lineIndex, ctx);
    }
  }

  for (const turn of ctx.turns.values()) {
    if (turn.serverTurnId) turn.outputTokens = turnOutputTokens.get(turn.serverTurnId);
  }
  const turns = flushBubbleTurnsGrouped(ctx.turns, ctx.turnOrder);
  // The first tool call with each id, as a search of the transcript in order would find.
  const toolsById = new Map<string, ToolCallInfo>();
  for (const turn of turns) {
    for (const message of turn.messages) {
      for (const tool of message.toolCalls ?? []) if (!toolsById.has(tool.id)) toolsById.set(tool.id, tool);
    }
  }
  const agents = new Map<string, ToolCallInfo>();
  const pendingInteractions = new Map<string, { tool: ToolCallInfo; info: SubagentInfo }>();
  for (const record of records) {
    if (record.type !== 'event_msg') continue;
    const payload = record.payload as Record<string, unknown>;
    if (payload.type !== 'item_completed') continue;
    const activity = normalizeCodexSubagentActivity(payload.item);
    if (!activity) continue;
    const interaction = toolsById.get(activity.id);
    // Completion may arrive during a later parent turn that only messaged the child.
    const interactionKey = JSON.stringify([activity.agentThreadId, payload.turn_id]);
    const canonicalInteraction = activity.kind === 'interacted' && !rawCallIds.has(activity.id);
    const startsWork = activity.kind === 'started' || (activity.kind === 'interacted'
      && !canonicalInteraction && ['followup_task', 'resume_agent', 'send_input'].includes(interaction?.name ?? ''));
    const previous = agents.get(activity.agentThreadId);
    if (canonicalInteraction && interaction) {
      // Idle messages do not start runs, and messages to a running child belong
      // to that run. A later terminal activity confirms an idle child's follow-up.
      if (previous?.subagent?.status !== 'running' && !pendingInteractions.has(interactionKey)) {
        const info = applyCodexSubagentActivity(activity, buildCodexSubagentInfo(interaction), record.timestamp, true);
        if (previous?.subagent) info.description = previous.subagent.description;
        pendingInteractions.set(interactionKey, { tool: interaction, info });
      }
      continue;
    }
    const pending = pendingInteractions.get(interactionKey);
    const completesPending = pending && (activity.kind === 'completed' || activity.kind === 'interrupted');
    const tool = startsWork ? interaction : completesPending ? pending.tool : previous;
    if (!tool) continue;
    const initial = completesPending ? pending.info : tool.subagent ?? buildCodexSubagentInfo(tool);
    if (startsWork && previous?.subagent) initial.description = previous.subagent.description;
    tool.subagent = applyCodexSubagentActivity(activity, initial, record.timestamp, startsWork);
    if (startsWork || completesPending) pendingInteractions.delete(interactionKey);
    agents.set(activity.agentThreadId, tool);
  }
  return turns;
}

function flushBubbleTurnsGrouped(
  turns: Map<string, CodexTurnState>,
  turnOrder: string[],
): CodexParsedTurn[] {
  const result: CodexParsedTurn[] = [];
  let messageOffset = 0;

  for (const turnId of turnOrder) {
    const turn = turns.get(turnId);
    if (!turn) continue;
    const { messages: turnMessages, nextMsgIndex } = flushBubbleTurnMessages(turn, messageOffset);
    if (turnMessages.length === 0) continue;
    messageOffset = nextMsgIndex;

    result.push({
      turnId: turn.serverTurnId ?? null,
      messages: turnMessages,
    });
  }

  return result;
}
