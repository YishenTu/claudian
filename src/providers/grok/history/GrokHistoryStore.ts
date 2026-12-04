import * as path from 'node:path';

import { estimateBase64ByteLength, normalizeImageMediaType } from '@/core/execution/imageAttachment';
import type { ExecutionPathMapper } from '@/core/process/execution-target/types';
import { decodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';
import { resolveToolDiffData } from '@/core/tools/toolDiff';
import { extractACPDiffResultDetails } from '@/providers/acp/ACPToolResultNormalization';
import { readFileRevision } from '@/utils/fileRevision';
import { forEachJSONLLine } from '@/utils/jsonlFile';

import { isWriteEditTool, TOOL_ASK_USER_QUESTION } from '../../../core/tools/toolNames';
import { mergeToolResultDetails } from '../../../core/tools/toolResultDetails';
import type {
  ChatMessage,
  ContentBlock,
  ImageAttachment,
  ToolCallInfo,
  ToolResultDetails,
} from '../../../core/types';
import { mapGrokNativePaths } from '../normalization/grokNativePaths';
import { getGrokStopHookFeedback } from '../normalization/grokStopHook';
import {
  buildGrokSubagentInfo,
  extractGrokSpawnResult,
  type GrokSubagentFinish,
  grokSubagentLifecycleAdapter,
  readGrokSubagentFinish,
  settleGrokSubagent,
} from '../normalization/grokSubagentNormalization';
import {
  buildGrokToolProviderPayload,
  type GrokRawToolNameResolution,
  normalizeGrokToolCall,
  normalizeGrokToolResultDetails,
  normalizeGrokToolUpdate,
  resolveGrokRawToolName,
} from '../normalization/grokToolNormalization';

const HISTORY_METHODS = new Set([
  '_x.ai/session/update',
  'session/update',
  'x.ai/session/update',
]);

export interface GrokHistoryUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  [key: string]: unknown;
}

export interface ParsedGrokHistory {
  lastUsage?: GrokHistoryUsage;
  messages: ChatMessage[];
}

interface GrokHistoryRecord {
  method: string;
  params: Record<string, unknown>;
  timestamp: number;
}

interface StoredTool {
  id: string;
  input: Record<string, unknown>;
  name: string;
  output: string;
  rawInput: unknown;
  rawName: string;
  rawNameProvenance: GrokRawToolNameResolution['provenance'];
  rawOutput: unknown;
  status: ToolCallInfo['status'];
  /** Result fields decoded from ACP `diff` content. */
  acpResultDetails?: ToolResultDetails;
}

interface PendingTurn {
  assistantContent: string;
  /** Native `stop_reason: cancelled`: the user stopped the turn. */
  interrupted?: boolean;
  durationSeconds?: number;
  completedAt?: number;
  assistantId?: string;
  blocks: ContentBlock[];
  images: ImageAttachment[];
  isInterjection: boolean;
  /** Grok started this turn on its own, under a prompt it hides from scrollback; only its reply shows. */
  isWake?: boolean;
  promptIndex: number | null;
  timelinePromptIndex: number | null;
  startedAt: number;
  tools: Map<string, StoredTool>;
  toolOrder: string[];
  turnIndex: number;
  userContent: string;
  userId?: string;
}

interface CompletedTurn {
  /** Position in the saved stream of the record that completed it. */
  endedAt: number;
  messages: ChatMessage[];
  promptId?: string;
  promptIndex: number;
  usage?: GrokHistoryUsage;
}

/** Consumes native `updates.jsonl` lines one at a time; a false `pushLine` result means done. */
export interface GrokHistoryLineConsumer<T> {
  finish(): T;
  pushLine(line: string): boolean | void;
}

export function createGrokHistoryParser(
  sessionId: string,
  resumeAt?: string,
  pathMapper?: ExecutionPathMapper,
): GrokHistoryLineConsumer<ParsedGrokHistory> {
  let completedTurns: CompletedTurn[] = [];
  let pending: PendingTurn | null = null;
  let activePromptIndex: number | null = null;
  let nextFallbackPromptIndex = 0;
  let turnIndex = 0;
  /** Records read so far; positions survive rewinds, which drop completed turns. */
  let position = 0;
  /** Background subagents' ends by subagent id, at their stream positions; Grok saves them after the launching turn. */
  const subagentFinishes = new Map<string, { at: number; finish: GrokSubagentFinish }>();

  const commitPending = (
    turn: PendingTurn,
    promptId?: string,
    usage?: GrokHistoryUsage,
  ): boolean => {
    const messages = finalizeTurn(turn, sessionId, promptId);
    if (messages.length === 0 || turn.timelinePromptIndex === null) return false;
    completedTurns.push({
      endedAt: position,
      messages,
      promptId,
      promptIndex: turn.timelinePromptIndex,
      ...(usage ? { usage } : {}),
    });
    if (turn.interrupted) {
      // Steers split one native prompt into several displayed replies.
      for (const segment of completedTurns.filter(item => item.promptIndex === turn.timelinePromptIndex)) {
        for (const message of segment.messages) {
          for (const tool of message.toolCalls ?? []) {
            if (tool.status === 'running') tool.status = 'error';
          }
        }
      }
    }
    turnIndex += 1;
    return true;
  };

  const pushLine = (line: string): void => {
    position += 1;
    const record = parseRecord(line);
    if (!record || !HISTORY_METHODS.has(record.method)) {
      return;
    }
    if (readString(record.params.sessionId) !== sessionId) {
      return;
    }
    const update = mapGrokNativePaths(readRecord(record.params.update), pathMapper);
    if (!update) {
      return;
    }

    const updateType = readString(update.sessionUpdate) ?? readString(update.type);
    const subagentFinish = readGrokSubagentFinish(update);
    if (subagentFinish) {
      subagentFinishes.set(subagentFinish.subagentId, { at: position, finish: subagentFinish });
      return;
    }
    if (updateType === 'auto_compact_completed') {
      if (pending) {
        pending.blocks.push({ type: 'context_compacted' });
      } else {
        // Manual compaction has no native user turn. Keep it at the next prompt's
        // rewind boundary without consuming that prompt index or creating a checkpoint.
        const eventId = readString(readRecord(record.params._meta)?.eventId);
        completedTurns.push({
          endedAt: position,
          messages: [{
            id: eventId ?? `grok-${sanitizeId(sessionId)}-compact-${turnIndex}`,
            role: 'assistant', content: '', timestamp: normalizeTimestamp(record.timestamp),
            contentBlocks: [{ type: 'context_compacted' }],
          }],
          promptIndex: nextFallbackPromptIndex,
        });
        turnIndex += 1;
      }
      return;
    }
    const stopHookFeedback = getGrokStopHookFeedback(update);
    if (stopHookFeedback !== null) {
      if (pending) {
        const elapsedMs = normalizeTimestamp(record.timestamp) - pending.startedAt;
        pending.blocks.push({ type: 'stop_hook', content: stopHookFeedback,
          ...(pending.startedAt > 0 && elapsedMs >= 0 ? { elapsedSeconds: Math.floor(elapsedMs / 1_000) } : {}) });
      }
      return;
    }
    if (updateType === 'rewind_marker') {
      const targetPromptIndex = readNonNegativeInteger(update.target_prompt_index)
        ?? readNonNegativeInteger(update.targetPromptIndex);
      pending = null;
      if (targetPromptIndex !== null) {
        completedTurns = completedTurns.filter(turn => turn.promptIndex < targetPromptIndex);
        activePromptIndex = completedTurns.at(-1)?.promptIndex ?? null;
        nextFallbackPromptIndex = targetPromptIndex;
        turnIndex = completedTurns.length;
      }
      return;
    }
    if (updateType === 'user_message_chunk' && isSyntheticPrompt(update)) {
      if (pending && !pending.isWake) commitPending(pending);
      if (!pending?.isWake) {
        pending = createPendingTurn(turnIndex, record.timestamp);
        pending.isWake = true;
        // Grok numbers it as a prompt of its own.
        const promptIndex = readPromptIndex(update) ?? nextFallbackPromptIndex;
        pending.timelinePromptIndex = promptIndex;
        activePromptIndex = promptIndex;
        nextFallbackPromptIndex = Math.max(nextFallbackPromptIndex, promptIndex + 1);
      }
      return;
    }
    if (updateType === 'user_message_chunk') {
      const incomingUserId = resolveGrokUpdateMessageId(
        update,
        'user',
        record.params._meta,
      );
      const incomingPromptIndex = readPromptIndex(update);
      const hasPendingUserContent = Boolean(
        pending
        && (pending.userContent || pending.images.length > 0),
      );
      const startsEarlyInterjection = Boolean(
        pending
        && incomingPromptIndex === null
        && (
          pending.promptIndex !== null
          || (pending.isInterjection && hasPendingUserContent && isTextContent(update.content))
        ),
      );
      const startsNewTurn = pending && (
        pending.assistantContent
        || pending.blocks.length > 0
        || startsEarlyInterjection
        || (
          hasPendingUserContent
          && pending.userId !== undefined
          && incomingUserId !== undefined
          && pending.userId !== incomingUserId
        )
      );
      if (pending && startsNewTurn) {
        if (
          startsEarlyInterjection
          || pending.assistantContent
          || pending.blocks.length > 0
          || pending.tools.size > 0
        ) {
          commitPending(pending);
        }
        pending = createPendingTurn(
          turnIndex,
          record.timestamp,
          startsEarlyInterjection,
        );
      } else if (!pending) {
        pending = createPendingTurn(turnIndex, record.timestamp);
      }
      if (incomingPromptIndex !== null) {
        pending.promptIndex ??= incomingPromptIndex;
        pending.timelinePromptIndex ??= incomingPromptIndex;
        activePromptIndex = incomingPromptIndex;
        nextFallbackPromptIndex = Math.max(
          nextFallbackPromptIndex,
          incomingPromptIndex + 1,
        );
      } else if (pending.timelinePromptIndex === null) {
        if (pending.isInterjection && activePromptIndex !== null) {
          pending.timelinePromptIndex = activePromptIndex;
        } else {
          pending.timelinePromptIndex = nextFallbackPromptIndex;
          activePromptIndex = nextFallbackPromptIndex;
          nextFallbackPromptIndex += 1;
        }
      }
      const text = extractContentText(update.content);
      pending.userContent += text;
      const image = extractImageAttachment(
        update.content,
        sessionId,
        pending.turnIndex,
        pending.images.length,
      );
      if (image) pending.images.push(image);
      pending.userId ??= incomingUserId;
      return;
    }

    if (!pending) {
      return;
    }

    if (updateType === 'agent_thought_chunk') {
      const text = extractContentText(update.content);
      appendContentBlock(pending.blocks, 'thinking', text);
      return;
    }

    if (updateType === 'agent_message_chunk') {
      const text = extractContentText(update.content);
      pending.assistantContent += text;
      pending.assistantId ??= resolveGrokUpdateMessageId(
        update,
        'assistant',
        record.params._meta,
      );
      appendContentBlock(pending.blocks, 'text', text);
      return;
    }

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      reconcileToolUpdate(pending, normalizeGrokToolUpdate(update));
      return;
    }

    if (updateType === 'turn_completed') {
      const completedAt = normalizeTimestamp(record.timestamp);
      const stopReason = readString(update.stop_reason) ?? readString(update.stopReason);
      pending.interrupted = stopReason === 'cancelled';
      if (stopReason !== 'cancelled' && stopReason !== 'error'
        && Number.isFinite(pending.startedAt) && pending.startedAt > 0
        && Number.isFinite(completedAt) && completedAt >= pending.startedAt) {
        pending.completedAt = completedAt;
        pending.durationSeconds = Math.floor((completedAt - pending.startedAt) / 1_000);
      }
      const promptId = readString(update.prompt_id) ?? readString(update.promptId);
      const usage = normalizeUsage(update.usage);
      commitPending(pending, promptId, usage);
      pending = null;
    }
  };

  const finish = (): ParsedGrokHistory => {
    let cutoff = Infinity;
    if (resumeAt !== undefined) {
      // Live checkpoints use prompt IDs, while stored messages retain their native IDs.
      const checkpointIndex = completedTurns.findIndex(turn => (
        turn.promptId === resumeAt
        || turn.messages.some(message => (
          message.role === 'assistant' && message.assistantMessageId === resumeAt
        ))
      ));
      // A finish saved after the checkpoint turn completed is past the fork point.
      cutoff = completedTurns[checkpointIndex]?.endedAt ?? 0;
      completedTurns = completedTurns.slice(0, checkpointIndex + 1);
    }

    const messages = completedTurns.flatMap(turn => turn.messages);
    for (const tool of messages.flatMap(message => message.toolCalls ?? [])) {
      if (!grokSubagentLifecycleAdapter.isSpawnTool(tool.name)) continue;
      const agentId = extractGrokSpawnResult(tool.result, tool).agentId;
      const saved = agentId ? subagentFinishes.get(agentId) : undefined;
      if (saved && saved.at < cutoff) tool.subagent = settleGrokSubagent(buildGrokSubagentInfo(tool), saved.finish);
    }
    let lastUsage: GrokHistoryUsage | undefined;
    for (let index = completedTurns.length - 1; index >= 0; index -= 1) {
      if (completedTurns[index].usage) {
        lastUsage = completedTurns[index].usage;
        break;
      }
    }
    return {
      ...(lastUsage ? { lastUsage } : {}),
      messages,
    };
  };

  return { finish, pushLine };
}

export function createGrokPromptIndexResolver(
  sessionId: string,
  resumeAt: string,
): GrokHistoryLineConsumer<number | null> {
  let activePromptIndex: number | null = null;
  let nextFallbackPromptIndex = 0;
  let resolved: number | null = null;

  const pushLine = (line: string): boolean => {
    const record = parseRecord(line);
    if (!record || !HISTORY_METHODS.has(record.method)) return true;
    if (readString(record.params.sessionId) !== sessionId) return true;
    const update = readRecord(record.params.update);
    if (!update) return true;
    const updateType = readString(update.sessionUpdate) ?? readString(update.type);

    if (updateType === 'rewind_marker') {
      const target = readNonNegativeInteger(update.target_prompt_index)
        ?? readNonNegativeInteger(update.targetPromptIndex);
      if (target !== null) nextFallbackPromptIndex = target;
      activePromptIndex = null;
      return true;
    }
    if (updateType === 'user_message_chunk') {
      const advertisedPromptIndex = readPromptIndex(update);
      if (advertisedPromptIndex !== null) {
        activePromptIndex = advertisedPromptIndex;
        nextFallbackPromptIndex = Math.max(
          nextFallbackPromptIndex,
          advertisedPromptIndex + 1,
        );
      } else if (activePromptIndex === null) {
        activePromptIndex = nextFallbackPromptIndex;
        nextFallbackPromptIndex += 1;
      }
      return true;
    }
    if (
      updateType === 'agent_message_chunk'
      && resolveGrokUpdateMessageId(update, 'assistant', record.params._meta) === resumeAt
      && activePromptIndex !== null
    ) {
      resolved = activePromptIndex + 1;
      return false;
    }
    if (updateType === 'turn_completed') {
      const promptId = readString(update.prompt_id) ?? readString(update.promptId);
      if (promptId === resumeAt && activePromptIndex !== null) {
        resolved = activePromptIndex + 1;
      return false;
      }
      activePromptIndex = null;
    }
    return true;
  };

  return { finish: () => resolved, pushLine };
}

export async function loadGrokHistory(
  sessionDirectory: string,
  sessionId: string,
  resumeAt?: string,
  pathMapper?: ExecutionPathMapper,
): Promise<ParsedGrokHistory> {
  return await readGrokUpdates(sessionDirectory, createGrokHistoryParser(sessionId, resumeAt, pathMapper))
    ?? { messages: [] };
}

export async function loadGrokPromptIndexAfterAssistant(
  sessionDirectory: string,
  sessionId: string,
  resumeAt: string,
): Promise<number | null> {
  try {
    return await readGrokUpdates(
      sessionDirectory,
      createGrokPromptIndexResolver(sessionId, resumeAt),
    );
  } catch {
    // Fork checkpoint resolution is best-effort; callers treat null as an unknown index.
    return null;
  }
}

/** Cheap change token for the updates file hydration reads; null when it cannot be observed. */
export function readGrokHistoryRevision(sessionDirectory: string): Promise<string | null> {
  return readFileRevision(getGrokUpdatesPath(sessionDirectory));
}

function getGrokUpdatesPath(sessionDirectory: string): string {
  return path.join(sessionDirectory, 'updates.jsonl');
}

/** Streams native updates; resolves null only when the session has no updates file. */
async function readGrokUpdates<T>(
  sessionDirectory: string,
  consumer: GrokHistoryLineConsumer<T>,
): Promise<T | null> {
  try {
    await forEachJSONLLine(
      getGrokUpdatesPath(sessionDirectory),
      line => consumer.pushLine(line),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
  return consumer.finish();
}

function createPendingTurn(
  turnIndex: number,
  timestamp: number,
  isInterjection = false,
): PendingTurn {
  return {
    assistantContent: '',
    blocks: [],
    images: [],
    isInterjection,
    promptIndex: null,
    timelinePromptIndex: null,
    startedAt: normalizeTimestamp(timestamp),
    tools: new Map(),
    toolOrder: [],
    turnIndex,
    userContent: '',
  };
}

function reconcileToolUpdate(turn: PendingTurn, update: Record<string, unknown>): void {
  const id = readString(update.toolCallId);
  if (!id) {
    return;
  }
  const current = turn.tools.get(id);
  // A backgrounded command completes its call, then reports task output on the same id.
  if (
    (current?.status === 'completed' || current?.status === 'error')
    && normalizeToolStatus(readString(update.status), undefined) === 'running'
  ) {
    return;
  }
  const rawNameResolution = resolveGrokRawToolName(current ? {
    provenance: current.rawNameProvenance,
    rawName: current.rawName,
  } : undefined, {
    kind: readString(update.kind),
    title: readString(update.title),
  });
  const rawName = rawNameResolution.rawName;
  // ACP v1 treats null raw fields like omitted updates; an initial null remains native payload.
  const rawInput = update.rawInput !== undefined && (update.rawInput !== null || !current)
    ? update.rawInput : current?.rawInput;
  const renderedContent = renderToolContent(update.content);
  const rawOutput = update.rawOutput !== undefined && (update.rawOutput !== null || !current)
    ? update.rawOutput
    : current?.rawOutput;
  const normalized = normalizeGrokToolCall({
    kind: readString(update.kind),
    rawInput,
    rawOutput,
    title: rawName,
  }, rawNameResolution);
  const status = normalizeToolStatus(readString(update.status), current?.status);
  const acpResultDetails = extractACPDiffResultDetails(update.content)
    ?? current?.acpResultDetails;
  // Explicit text content is the presentation, even when empty (e.g. an image-only MCP result).
  const output = hasTextContent(update.content) ? renderedContent : renderedContent || (update.rawOutput == null
    ? current?.output || normalized.output
    : normalized.output || current?.output) || '';

  if (!current) {
    turn.toolOrder.push(id);
    turn.blocks.push({ toolId: id, type: 'tool_use' });
  }
  turn.tools.set(id, {
    id,
    input: normalized.input,
    name: normalized.name,
    output,
    rawInput,
    rawName,
    rawNameProvenance: rawNameResolution.provenance,
    rawOutput,
    status,
    ...(acpResultDetails ? { acpResultDetails } : {}),
  });
}

function finalizeTurn(
  turn: PendingTurn,
  sessionId: string,
  promptId?: string,
): ChatMessage[] {
  if (!turn.isWake && !turn.userContent && turn.images.length === 0) {
    return [];
  }
  const scope = sanitizeId(sessionId);
  const userId = turn.userId ?? `grok-${scope}-turn-${turn.turnIndex}-user`;
  const assistantId = turn.assistantId
    ?? promptId
    ?? `grok-${scope}-turn-${turn.turnIndex}-assistant`;
  const sessionMessage = decodeSessionMessage(turn.userContent);
  const user: ChatMessage = {
    ...(sessionMessage ? { sessionMessage: { from: sessionMessage.from, sessionId: sessionMessage.sessionId } } : {}),
    content: turn.userContent,
    id: userId,
    role: 'user',
    timestamp: turn.startedAt,
    ...(!turn.isInterjection ? { userMessageId: userId } : {}),
    ...(turn.images.length > 0 ? { images: turn.images } : {}),
  };

  if (!turn.assistantContent && turn.blocks.length === 0 && turn.tools.size === 0) {
    if (turn.isWake) return [];
    // A turn stopped before any output keeps a bare marker, as the live Stop renders it.
    return turn.interrupted
      ? [user, { id: assistantId, role: 'assistant', content: '', timestamp: turn.startedAt, isInterrupt: true, turnId: promptId ?? assistantId }]
      : [user];
  }
  const toolCalls = turn.toolOrder.flatMap((id) => {
    const tool = turn.tools.get(id);
    if (!tool) {
      return [];
    }
    const grokResultDetails = normalizeGrokToolResultDetails(tool.rawName, tool.input, tool.rawOutput);
    const details = mergeToolResultDetails(tool.acpResultDetails, grokResultDetails);
    const toolCall: ToolCallInfo = {
      id: tool.id,
      input: tool.input,
      name: tool.name,
      providerPayload: buildGrokToolProviderPayload({
        rawInput: tool.rawInput,
        rawName: tool.rawName,
        rawOutput: tool.rawOutput,
      }),
      ...(tool.output ? { result: tool.output } : {}),
      status: tool.status,
      resultFormat: details?.resultFormat,
    };
    if (details?.webSearchResults) {
      toolCall.webSearchResults = details.webSearchResults;
      if (details.webSearchSummary) toolCall.webSearchSummary = details.webSearchSummary;
    }
    if (details?.resultImages) toolCall.resultImages = details.resultImages;
    if (toolCall.name === TOOL_ASK_USER_QUESTION && grokResultDetails?.resolvedAnswers) {
      toolCall.resolvedAnswers = grokResultDetails.resolvedAnswers;
    }
    if (toolCall.status === 'completed' && isWriteEditTool(toolCall.name)) {
      const diffData = resolveToolDiffData(details?.diff, toolCall);
      if (diffData) toolCall.diffData = diffData;
    }
    return [toolCall];
  });
  const assistant: ChatMessage = {
    assistantMessageId: assistantId,
    // The native prompt ID its `turn_completed` reports.
    turnId: promptId ?? assistantId,
    content: turn.assistantContent,
    completedAt: turn.completedAt,
    ...(turn.durationSeconds !== undefined ? { durationSeconds: turn.durationSeconds } : {}),
    ...(turn.interrupted ? { isInterrupt: true } : {}),
    ...(turn.blocks.length > 0 ? { contentBlocks: turn.blocks } : {}),
    id: assistantId,
    role: 'assistant',
    timestamp: turn.startedAt,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
  return turn.isWake ? [assistant] : [user, assistant];
}

function isSyntheticPrompt(update: Record<string, unknown>): boolean {
  return readRecord(update._meta)?.syntheticPrompt === true;
}

function appendContentBlock(
  blocks: ContentBlock[],
  type: 'text' | 'thinking',
  content: string,
): void {
  if (!content) {
    return;
  }
  const previous = blocks[blocks.length - 1];
  if (previous?.type === type) {
    previous.content += content;
    return;
  }
  blocks.push({ content, type });
}

function normalizeToolStatus(
  value: string | undefined,
  fallback: ToolCallInfo['status'] | undefined,
): ToolCallInfo['status'] {
  if (value === 'completed') return 'completed';
  if (value === 'failed') return 'error';
  if (value === 'pending' || value === 'in_progress') return 'running';
  return fallback ?? 'running';
}

function extractContentText(value: unknown): string {
  const content = readRecord(value);
  if (!content) {
    return '';
  }
  if (content.type === 'text') {
    return typeof content.text === 'string' ? content.text : '';
  }
  const resource = readRecord(content.resource);
  return resource && typeof resource.text === 'string' ? resource.text : '';
}

function isTextContent(value: unknown): boolean {
  return readRecord(value)?.type === 'text';
}

function extractImageAttachment(
  value: unknown,
  sessionId: string,
  turnIndex: number,
  imageIndex: number,
): ImageAttachment | null {
  const content = readRecord(value);
  if (!content || content.type !== 'image') return null;
  const data = readString(content.data);
  const mediaType = normalizeImageMediaType(content.mimeType);
  if (!data || !mediaType) return null;
  const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length);
  return {
    data,
    id: `grok-${sanitizeId(sessionId)}-turn-${turnIndex}-image-${imageIndex}`,
    mediaType,
    name: `Grok image ${imageIndex + 1}.${extension}`,
    size: estimateBase64ByteLength(data),
    source: 'file',
  };
}

function hasTextContent(value: unknown): boolean {
  return Array.isArray(value) && value.some(entry => readRecord(entry)?.type === 'content');
}

function renderToolContent(value: unknown): string {
  if (!Array.isArray(value)) {
    return '';
  }
  return value.flatMap((entry) => {
    const record = readRecord(entry);
    if (!record) {
      return [];
    }
    if (record.type === 'content') {
      const text = extractContentText(record.content);
      return text ? [text] : [];
    }
    if (record.type === 'diff') {
      const targetPath = readString(record.path);
      return targetPath ? [`Diff: ${targetPath}`] : [];
    }
    if (record.type === 'terminal') {
      const terminalId = readString(record.terminalId);
      return terminalId ? [`Terminal: ${terminalId}`] : [];
    }
    return [];
  }).join('\n\n');
}

export function resolveGrokUpdateMessageId(
  value: unknown,
  role: 'assistant' | 'user',
  notificationMetadata?: unknown,
): string | undefined {
  const update = readRecord(value);
  if (!update) return undefined;
  const updateMetadata = readRecord(update._meta);
  const outerMetadata = readRecord(notificationMetadata);
  return readString(update.messageId)
    ?? readString(updateMetadata?.eventId)
    ?? readString(outerMetadata?.eventId)
    ?? readTurnMessageId(role, updateMetadata, outerMetadata);
}

/**
 * Live Grok chunks carry a fresh eventId per streamed token, so the turn's promptId
 * must win over eventId when deciding where a live message starts.
 */
export function resolveGrokLiveMessageId(
  value: unknown,
  role: 'assistant' | 'user',
  notificationMetadata?: unknown,
): string | undefined {
  const update = readRecord(value);
  if (!update) return undefined;
  const updateMetadata = readRecord(update._meta);
  const outerMetadata = readRecord(notificationMetadata);
  return readString(update.messageId)
    ?? readTurnMessageId(role, updateMetadata, outerMetadata)
    ?? readString(updateMetadata?.eventId)
    ?? readString(outerMetadata?.eventId);
}

function readTurnMessageId(
  role: 'assistant' | 'user',
  updateMetadata: Record<string, unknown> | null,
  outerMetadata: Record<string, unknown> | null,
): string | undefined {
  return readString(updateMetadata?.promptId)
    ?? readString(outerMetadata?.promptId)
    ?? (typeof updateMetadata?.promptIndex === 'number'
      ? `${role}-${updateMetadata.promptIndex}`
      : undefined);
}

function readPromptIndex(update: Record<string, unknown>): number | null {
  const metadata = readRecord(update._meta);
  return readNonNegativeInteger(metadata?.promptIndex);
}

function readNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeUsage(value: unknown): GrokHistoryUsage | undefined {
  const usage = readRecord(value);
  if (!usage) {
    return undefined;
  }
  const normalized: GrokHistoryUsage = {};
  for (const key of ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'] as const) {
    if (typeof usage[key] === 'number' && Number.isFinite(usage[key])) {
      normalized[key] = usage[key];
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function parseRecord(line: string): GrokHistoryRecord | null {
  if (!line.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(line) as unknown;
    const record = readRecord(parsed);
    const params = readRecord(record?.params);
    const method = readString(record?.method);
    if (!record || !params || !method) {
      return null;
    }
    return {
      method,
      params,
      timestamp: typeof record.timestamp === 'number' ? record.timestamp : 0,
    };
  } catch {
    return null;
  }
}

function normalizeTimestamp(value: number): number {
  return value > 0 && value < 1_000_000_000_000 ? value * 1_000 : value;
}

function sanitizeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 120) || 'session';
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
