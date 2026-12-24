import * as path from 'node:path';

import { estimateBase64ByteLength, normalizeImageMediaType } from '@/core/execution/imageAttachment';
import type { ExecutionPathMapper } from '@/core/process/execution-target/types';
import { decodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';
import { resolveToolDiffData } from '@/core/tools/toolDiff';
import type { ACPSessionNotification } from '@/providers/acp';
import { extractACPDiffResultDetails } from '@/providers/acp/ACPToolResultNormalization';
import { readFileRevision } from '@/utils/fileRevision';
import { forEachJSONLLine } from '@/utils/jsonlFile';
import { findLastJSONLLine } from '@/utils/jsonlTail';
import { asRecord, trimmedStringOrUndefined } from '@/utils/plainData';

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

export interface ParsedGrokHistory {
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
  /** Replays may end at a boundary without a native completion event. */
  end?: { kind: 'interrupted' } | { kind: 'completed'; at: number };
  assistantId?: string;
  blocks: ContentBlock[];
  images: ImageAttachment[];
  /** A wake hides the prompt, and a 1.x interjection has no independent rewind point. */
  kind: 'prompt' | 'interjection' | 'wake';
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
}

/** Consumes native `updates.jsonl` lines one at a time; a false `pushLine` result means done. */
export interface GrokHistoryLineConsumer<T> {
  finish(): T;
  pushLine(line: string): boolean | void;
}

/**
 * Where updates come from: Grok 1.x's saved `updates.jsonl`, or what Grok Build unified's `session/load` replays
 * before it answers.
 */
type GrokHistorySource = 'replay' | 'updates-file';

export function createGrokHistoryParser(
  sessionId: string,
  resumeAt?: string,
  pathMapper?: ExecutionPathMapper,
): GrokHistoryLineConsumer<ParsedGrokHistory> {
  const parser = createGrokHistoryRecordParser(sessionId, 'updates-file', resumeAt, pathMapper);
  return {
    finish: () => parser.finish(),
    pushLine: line => {
      parser.pushRecord(parseRecord(line));
    },
  };
}

/**
 * History from the updates Grok Build unified's `session/load` replays, decoded as session notifications, before
 * it answers.
 */
export function parseGrokReplayHistory(
  sessionId: string,
  replay: readonly ACPSessionNotification[],
  pathMapper?: ExecutionPathMapper,
  resumeAt?: string,
): ParsedGrokHistory {
  return readGrokReplay(createGrokHistoryRecordParser(sessionId, 'replay', resumeAt, pathMapper), replay).finish();
}

/**
 * The index of the prompt a replayed message belongs to, by its id: a prompt's own, or a reply's, restored or live.
 * Grok's own turn belongs to the prompt before it. Null when the replay no longer holds the message.
 */
export function resolveGrokReplayPromptIndex(
  sessionId: string,
  replay: readonly ACPSessionNotification[],
  messageId: string,
): number | null {
  return readGrokReplay(createGrokHistoryRecordParser(sessionId, 'replay'), replay).locate(messageId);
}

function readGrokReplay<T extends Pick<GrokHistoryRecordParser, 'pushRecord'>>(
  parser: T,
  replay: readonly ACPSessionNotification[],
): T {
  for (const notification of replay) {
    const params = notification as unknown as Record<string, unknown>;
    const timestamp = asRecord(params._meta)?.agentTimestampMs;
    parser.pushRecord({ method: 'session/update', params, timestamp: typeof timestamp === 'number' ? timestamp : 0 });
  }
  return parser;
}

interface GrokHistoryRecordParser {
  finish(): ParsedGrokHistory;
  /** The prompt index of the turn holding the message, once every record is in. */
  locate(messageId: string): number | null;
  pushRecord(record: GrokHistoryRecord | null): void;
}

/**
 * A checkpoint names a turn by its reply's id or its prompt id, which Grok completes 1.x turns with. Unified
 * restores a prompt under the id Claudian sent it with, which its live reply carried as well; a 1.x user id may be
 * an earlier segment's prompt id, so only a replay matches user ids.
 */
function isGrokCheckpointTurn(turn: CompletedTurn, messageId: string, source: GrokHistorySource): boolean {
  return turn.promptId === messageId || turn.messages.some(message => (
    message.assistantMessageId === messageId || (source === 'replay' && message.userMessageId === messageId)
  ));
}

function createGrokHistoryRecordParser(
  sessionId: string,
  source: GrokHistorySource,
  resumeAt?: string,
  pathMapper?: ExecutionPathMapper,
): GrokHistoryRecordParser {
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
  ): boolean => {
    // A replay gives replies no id; one named after its prompt cannot resolve to another prompt that reuses its place.
    if (source === 'replay' && turn.userId) turn.assistantId ??= nameGrokReplyAfterPrompt(turn.userId);
    const messages = finalizeTurn(turn, sessionId, promptId);
    if (messages.length === 0 || turn.timelinePromptIndex === null) return false;
    completedTurns.push({
      endedAt: position,
      messages,
      promptId,
      promptIndex: turn.timelinePromptIndex,
    });
    if (turn.end?.kind === 'interrupted') {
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

  const pushRecord = (record: GrokHistoryRecord | null): void => {
    position += 1;
    if (!record || !HISTORY_METHODS.has(record.method)) {
      return;
    }
    if (trimmedStringOrUndefined(record.params.sessionId) !== sessionId) {
      return;
    }
    const update = mapGrokNativePaths(asRecord(record.params.update), pathMapper);
    if (!update) {
      return;
    }

    const updateType = trimmedStringOrUndefined(update.sessionUpdate) ?? trimmedStringOrUndefined(update.type);
    const subagentFinish = readGrokSubagentFinish(update);
    if (subagentFinish) {
      subagentFinishes.set(subagentFinish.subagentId, { at: position, finish: subagentFinish });
      return;
    }
    // A load replays a compaction as `compaction_recorded`; live sessions report `auto_compact_completed`.
    if (updateType === 'auto_compact_completed' || (source === 'replay' && updateType === 'compaction_recorded')) {
      if (pending) {
        pending.blocks.push({ type: 'context_compacted' });
      } else {
        // Manual compaction has no native user turn. Keep it at the next prompt's
        // rewind boundary without consuming that prompt index or creating a checkpoint.
        const eventId = trimmedStringOrUndefined(asRecord(record.params._meta)?.eventId);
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
    if (source === 'replay' && updateType === 'user_message_chunk' && asRecord(update._meta)?.hostTurn === true) {
      // A host command such as `/compact`: no prompt of the conversation, and it takes no prompt index.
      if (pending) commitPending(pending);
      pending = null;
      return;
    }
    if (source === 'replay' && updateType === 'user_message_chunk' && isHiddenGrokUserChunk(update)) {
      // The reminder Grok Build unified opens its own turn with; it takes no prompt index. A replay has no turn
      // completion, so a reminder of another id starts the next of Grok's own turns.
      const reminderId = trimmedStringOrUndefined(asRecord(update._meta)?.messageId);
      if (pending?.kind !== 'wake' || pending.userId !== reminderId) {
        if (pending) commitPending(pending);
        pending = createPendingTurn(turnIndex, record.timestamp, 'wake');
        pending.timelinePromptIndex = activePromptIndex ?? nextFallbackPromptIndex;
        pending.userId = reminderId;
      }
      pushTaskNotification(pending, update);
      return;
    }
    if (updateType === 'user_message_chunk' && isSyntheticPrompt(update)) {
      if (pending && pending.kind !== 'wake') commitPending(pending);
      if (pending?.kind !== 'wake') {
        pending = createPendingTurn(turnIndex, record.timestamp, 'wake');
        // Grok numbers it as a prompt of its own.
        const promptIndex = readPromptIndex(update) ?? nextFallbackPromptIndex;
        pending.timelinePromptIndex = promptIndex;
        activePromptIndex = promptIndex;
        nextFallbackPromptIndex = Math.max(nextFallbackPromptIndex, promptIndex + 1);
      }
      pushTaskNotification(pending, update);
      return;
    }
    if (updateType === 'user_message_chunk') {
      // A replayed prompt reports the id Claudian sent it with.
      const incomingUserId = (source === 'replay' ? trimmedStringOrUndefined(asRecord(update._meta)?.messageId) : undefined)
        ?? resolveGrokUpdateMessageId(update, 'user', record.params._meta);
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
          || (pending.kind === 'interjection' && hasPendingUserContent && isTextContent(update.content))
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
        // A replay has no turn completion to commit a prompt stopped before any output.
        if (
          source === 'replay'
          || startsEarlyInterjection
          || pending.assistantContent
          || pending.blocks.length > 0
          || pending.tools.size > 0
        ) {
          commitPending(pending);
        }
        pending = createPendingTurn(
          turnIndex,
          record.timestamp,
          startsEarlyInterjection ? 'interjection' : 'prompt',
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
        if (pending.kind === 'interjection' && activePromptIndex !== null) {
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
      const stopReason = trimmedStringOrUndefined(update.stop_reason) ?? trimmedStringOrUndefined(update.stopReason);
      if (stopReason === 'cancelled') {
        pending.end = { kind: 'interrupted' };
      } else if (stopReason !== 'error'
        && Number.isFinite(pending.startedAt) && pending.startedAt > 0
        && Number.isFinite(completedAt) && completedAt >= pending.startedAt) {
        pending.end = { kind: 'completed', at: completedAt };
      }
      const promptId = trimmedStringOrUndefined(update.prompt_id) ?? trimmedStringOrUndefined(update.promptId);
      commitPending(pending, promptId);
      pending = null;
    }
  };

  const endStream = (): void => {
    // A replay reports no turn completion: the load's answer ends its last turn.
    if (source === 'replay' && pending) commitPending(pending);
    pending = null;
  };

  const locate = (messageId: string): number | null => {
    endStream();
    return completedTurns.find(turn => isGrokCheckpointTurn(turn, messageId, source))?.promptIndex ?? null;
  };

  const finish = (): ParsedGrokHistory => {
    endStream();
    let cutoff = Infinity;
    if (resumeAt !== undefined) {
      const checkpointIndex = completedTurns.findIndex(turn => isGrokCheckpointTurn(turn, resumeAt, source));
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
    return { messages };
  };

  return { finish, locate, pushRecord };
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
    if (trimmedStringOrUndefined(record.params.sessionId) !== sessionId) return true;
    const update = asRecord(record.params.update);
    if (!update) return true;
    const updateType = trimmedStringOrUndefined(update.sessionUpdate) ?? trimmedStringOrUndefined(update.type);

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
      const promptId = trimmedStringOrUndefined(update.prompt_id) ?? trimmedStringOrUndefined(update.promptId);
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

interface GrokAgentFinish {
  start: number;
  sessionId: string;
  agentId: string;
  attemptId: string;
}

interface GrokRevision {
  file: string;
  size: number;
  modified: number;
  finishes: GrokAgentFinish[];
}

/** Keep only the contiguous suffix of agent finishes. An intervening reply breaks the proof. */
export async function readGrokHistoryRevision(sessionDirectory: string): Promise<string | null> {
  const path = getGrokUpdatesPath(sessionDirectory);
  let revision: GrokRevision | undefined;
  const result = await findLastJSONLLine(path, (line, _end, start, stat) => {
    revision ??= { file: `${stat.dev}:${stat.ino}`, size: stat.size, modified: stat.mtimeMs, finishes: [] };
    if (!line.trim()) return null;
    const row = parseRecord(line);
    if (!row || !HISTORY_METHODS.has(row.method) || typeof row.params.sessionId !== 'string') return true;
    const update = asRecord(row.params.update);
    const finish = readGrokSubagentFinish(update);
    if (!finish || typeof update?.attempt_id !== 'string' || !update.attempt_id) return true;
    revision.finishes.push({ start, sessionId: row.params.sessionId, agentId: finish.subagentId, attemptId: update.attempt_id });
    return null;
  });
  if (!result) return null;
  return revision ? JSON.stringify(revision) : readFileRevision(path);
}

export function grokAgentFinishes(previous: string, current: string): GrokAgentFinish[] | null {
  // Agent-host builds have opaque root revisions and expose no append proof.
  if (!previous.startsWith('{') || !current.startsWith('{')) return null;
  const before = JSON.parse(previous) as GrokRevision;
  const after = JSON.parse(current) as GrokRevision;
  if (before.file !== after.file) return null;
  const last = after.finishes.findIndex(item => item.start === before.size);
  return last === -1 ? null : after.finishes.slice(0, last + 1);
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
  kind: PendingTurn['kind'] = 'prompt',
): PendingTurn {
  return {
    assistantContent: '',
    blocks: [],
    images: [],
    kind,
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
  const id = trimmedStringOrUndefined(update.toolCallId);
  if (!id) {
    return;
  }
  const current = turn.tools.get(id);
  // A backgrounded command completes its call, then reports task output on the same id.
  if (
    (current?.status === 'completed' || current?.status === 'error')
    && normalizeToolStatus(trimmedStringOrUndefined(update.status), undefined) === 'running'
  ) {
    return;
  }
  const rawNameResolution = resolveGrokRawToolName(current ? {
    provenance: current.rawNameProvenance,
    rawName: current.rawName,
  } : undefined, {
    _meta: update._meta,
    kind: trimmedStringOrUndefined(update.kind),
    title: trimmedStringOrUndefined(update.title),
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
    kind: trimmedStringOrUndefined(update.kind),
    rawInput,
    rawOutput,
    title: rawName,
  }, rawNameResolution);
  const status = normalizeToolStatus(trimmedStringOrUndefined(update.status), current?.status);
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
  if (turn.kind !== 'wake' && !turn.userContent && turn.images.length === 0) {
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
    ...(turn.kind !== 'interjection' ? { userMessageId: userId } : {}),
    ...(turn.images.length > 0 ? { images: turn.images } : {}),
  };

  if (!turn.assistantContent && turn.blocks.length === 0 && turn.tools.size === 0) {
    if (turn.kind === 'wake') return [];
    // A turn stopped before any output keeps a bare marker, as the live Stop renders it.
    return turn.end?.kind === 'interrupted'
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
    ...(turn.end?.kind === 'completed'
      ? { completedAt: turn.end.at, durationSeconds: Math.floor((turn.end.at - turn.startedAt) / 1_000) } : {}),
    ...(turn.end?.kind === 'interrupted' ? { isInterrupt: true } : {}),
    ...(turn.kind === 'wake' ? { isAutomaticResponse: true } : {}),
    ...(turn.blocks.length > 0 ? { contentBlocks: turn.blocks } : {}),
    id: assistantId,
    role: 'assistant',
    timestamp: turn.startedAt,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
  return turn.kind === 'wake' ? [assistant] : [user, assistant];
}

/** The reminder Grok Build unified opens a turn of its own with, which it hides from scrollback. */
export function isHiddenGrokUserChunk(update: unknown): boolean {
  const record = asRecord(update);
  return record?.sessionUpdate === 'user_message_chunk' && asRecord(record._meta)?.hideFromScrollback === true;
}

/** The id of the reminder that opens Grok Build unified's own turn, which a load replays it under. */
export function readHiddenGrokPromptId(update: unknown): string | undefined {
  return isHiddenGrokUserChunk(update) ? trimmedStringOrUndefined(asRecord(asRecord(update)?._meta)?.messageId) : undefined;
}

/**
 * What the reminder that opens Grok's own turn tells it, as its task notification: Grok Build unified sends it
 * hidden from scrollback, and 1.x saves it as a synthetic prompt.
 */
export function readGrokTaskReminder(update: unknown): string | undefined {
  const record = asRecord(update);
  if (record?.sessionUpdate !== 'user_message_chunk' || (!isHiddenGrokUserChunk(record) && !isSyntheticPrompt(record))) {
    return undefined;
  }
  const text = trimmedStringOrUndefined(asRecord(record.content)?.text)?.trim()
    .replace(/^<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>$/u, '$1');
  return text || undefined;
}

function pushTaskNotification(turn: PendingTurn, update: Record<string, unknown>): void {
  const content = readGrokTaskReminder(update);
  if (content) turn.blocks.push({ content, type: 'task_notification' });
}

/** The id of a reply to a Grok Build unified prompt, live and restored alike: a replay gives replies none. */
export function nameGrokReplyAfterPrompt(promptMessageId: string): string {
  return `${promptMessageId}:assistant`;
}

function isSyntheticPrompt(update: Record<string, unknown>): boolean {
  return asRecord(update._meta)?.syntheticPrompt === true;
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
  const content = asRecord(value);
  if (!content) {
    return '';
  }
  if (content.type === 'text') {
    return typeof content.text === 'string' ? content.text : '';
  }
  const resource = asRecord(content.resource);
  return resource && typeof resource.text === 'string' ? resource.text : '';
}

function isTextContent(value: unknown): boolean {
  return asRecord(value)?.type === 'text';
}

function extractImageAttachment(
  value: unknown,
  sessionId: string,
  turnIndex: number,
  imageIndex: number,
): ImageAttachment | null {
  const content = asRecord(value);
  if (!content || content.type !== 'image') return null;
  const data = trimmedStringOrUndefined(content.data);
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
  return Array.isArray(value) && value.some(entry => asRecord(entry)?.type === 'content');
}

function renderToolContent(value: unknown): string {
  if (!Array.isArray(value)) {
    return '';
  }
  return value.flatMap((entry) => {
    const record = asRecord(entry);
    if (!record) {
      return [];
    }
    if (record.type === 'content') {
      const text = extractContentText(record.content);
      return text ? [text] : [];
    }
    if (record.type === 'diff') {
      const targetPath = trimmedStringOrUndefined(record.path);
      return targetPath ? [`Diff: ${targetPath}`] : [];
    }
    if (record.type === 'terminal') {
      const terminalId = trimmedStringOrUndefined(record.terminalId);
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
  const update = asRecord(value);
  if (!update) return undefined;
  const updateMetadata = asRecord(update._meta);
  const outerMetadata = asRecord(notificationMetadata);
  return trimmedStringOrUndefined(update.messageId)
    ?? trimmedStringOrUndefined(updateMetadata?.eventId)
    ?? trimmedStringOrUndefined(outerMetadata?.eventId)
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
  const update = asRecord(value);
  if (!update) return undefined;
  const updateMetadata = asRecord(update._meta);
  const outerMetadata = asRecord(notificationMetadata);
  return trimmedStringOrUndefined(update.messageId)
    ?? readTurnMessageId(role, updateMetadata, outerMetadata)
    ?? trimmedStringOrUndefined(updateMetadata?.eventId)
    ?? trimmedStringOrUndefined(outerMetadata?.eventId);
}

function readTurnMessageId(
  role: 'assistant' | 'user',
  updateMetadata: Record<string, unknown> | null,
  outerMetadata: Record<string, unknown> | null,
): string | undefined {
  return trimmedStringOrUndefined(updateMetadata?.promptId)
    ?? trimmedStringOrUndefined(outerMetadata?.promptId)
    ?? (typeof updateMetadata?.promptIndex === 'number'
      ? `${role}-${updateMetadata.promptIndex}`
      : undefined);
}

function readPromptIndex(update: Record<string, unknown>): number | null {
  const metadata = asRecord(update._meta);
  return readNonNegativeInteger(metadata?.promptIndex);
}

function readNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function parseRecord(line: string): GrokHistoryRecord | null {
  if (!line.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(line) as unknown;
    const record = asRecord(parsed);
    const params = asRecord(record?.params);
    const method = trimmedStringOrUndefined(record?.method);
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
