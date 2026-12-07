import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildImageAttachmentFromBase64 } from '@/core/execution/imageAttachment';
import { extractUserQuery } from '@/core/prompt/promptContext';
import { decodeRecoveryPrompt, unwrapRecoveryPrompt } from '@/core/prompt/recoveryPrompt';
import { decodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';
import { resolveToolDiffData } from '@/core/tools/toolDiff';
import { isSessionTool } from '@/core/tools/toolNames';
import { forEachJSONLLine } from '@/utils/jsonlFile';
import { findLastJSONLLine } from '@/utils/jsonlTail';
import { asRecord, isRecord, trimmedStringOrNull } from '@/utils/plainData';

import { isWriteEditTool } from '../../../core/tools/toolNames';
import type { ChatMessage, ContentBlock, ImageAttachment, ToolCallInfo, TurnStats } from '../../../core/types';
import { createTurnStats, isTokenCount, settleInterruptedTurn } from '../../../core/types';
import { encodePiModelId } from '../models';
import { getPiCustomMessageDisplayText } from '../normalization/piCustomMessageNormalization';
import { getPiTerminalErrorMessage, getPiUnrunToolResult } from '../normalization/piEventNormalization';
import { PI_PEEPS_RUN_ENTRY_TYPE, PiPeepsSubagents } from '../normalization/PiPeepsSubagents';
import {
  extractPiToolResultText,
  extractPiToolTextContent,
  normalizePiToolInput,
  normalizePiToolName,
  normalizePiToolResultDetails,
} from '../normalization/piToolNormalization';
import type { PiTreeCursor } from '../types';

export interface PiSessionEntry {
  id?: string;
  message?: Record<string, unknown>;
  parentId?: string;
  raw: Record<string, unknown>;
  type: string;
}

export interface ParsedPiSessionEntries {
  entries: PiSessionEntry[];
  header: Record<string, unknown> | null;
}

export interface ParsePiSessionContentOptions {
  leafEntryId?: string | null;
  includeBranches?: boolean;
  requireLeafEntryId?: boolean;
  syntheticIdNamespace?: string;
}

export interface CreatePiForkSessionFileOptions {
  /** Native parent path for the written header; returned locators stay host-side. */
  parentSession?: string;
  now?: Date;
  sessionDir?: string;
  sessionId?: string;
  targetCwd?: string;
}

export interface CreatedPiForkSessionFile {
  leafEntryId: string;
  parentSession: string;
  sessionFile: string;
  sessionId: string;
}

export function parsePiSessionContent(
  content: string | ParsedPiSessionEntries,
  options: ParsePiSessionContentOptions = {},
): ChatMessage[] {
  const parsed = typeof content === 'string' ? parsePiSessionEntries(content) : content;
  if (options.leafEntryId === null) return [];
  const leafEntryId = options.leafEntryId?.trim();
  if (
    options.requireLeafEntryId
    && (!leafEntryId || !parsed.entries.some(entry => entry.id === leafEntryId))
  ) {
    return [];
  }

  const messages = mapPiSessionEntries(
    resolvePiActivePath(parsed.entries, leafEntryId),
    options.syntheticIdNamespace,
  );
  if (options.includeBranches !== false) {
    const branches = getPiConversationBranches(parsed.entries);
    for (const message of messages) {
      if (message.userMessageId && branches[message.userMessageId]) {
        message.treeBranches = branches[message.userMessageId];
      }
    }
  }
  return messages;
}

/** Configuration entries between prompts do not create conversation alternatives. */
/** Match ordered gaps between native IDs, preserving unconsumed steering input as unbound. */
export function correlatePiUserMessages(live: readonly ChatMessage[], native: readonly ChatMessage[]): Record<string, string> {
  const users = live.filter(message => message.role === 'user' && !message.isInterrupt && !message.isRebuiltContext);
  const nativeUsers = native.filter(message => message.role === 'user' && message.userMessageId);
  const nativeIndexes = new Map(nativeUsers.map((message, index) => [message.userMessageId!, index]));
  const result: Record<string, string> = {};
  let localStart = 0;
  let nativeStart = 0;
  const matchGap = (localEnd: number, nativeEnd: number) => {
    const nativeCount = nativeEnd - nativeStart;
    if (localEnd - localStart < nativeCount) return;
    const gap = users.slice(localStart, localStart + nativeCount);
    if (localEnd - localStart > nativeCount) {
      // Only main submitted inputs carry an accepted execution snapshot. Extra
      // steering rows can be acknowledged locally before Pi consumes the queue.
      if (!gap.every(message => message.executionInput)
        || users.slice(localStart + nativeCount, localEnd).some(message => message.executionInput)) return;
    }
    if (!gap.every((message, offset) => {
      const candidate = nativeUsers[nativeStart + offset];
      const text = (item: ChatMessage) => extractUserQuery(item.displayContent ?? item.content);
      return !message.userMessageId && text(message) === text(candidate)
        && (message.images?.length ?? 0) === (candidate.images?.length ?? 0)
        && (message.images ?? []).every((image, index) => image.data === candidate.images![index].data
          && image.mediaType === candidate.images![index].mediaType);
    })) return;
    gap.forEach((message, offset) => { result[message.id] = nativeUsers[nativeStart + offset].userMessageId!; });
  };
  for (let index = 0; index < users.length; index++) {
    const id = users[index].userMessageId;
    if (!id) continue;
    const nativeIndex = nativeIndexes.get(id);
    if (nativeIndex === undefined) {
      // Previous-session messages precede the active native transcript.
      if (nativeStart === 0) localStart = index + 1;
      continue;
    }
    if (nativeIndex < nativeStart) continue;
    matchGap(index, nativeIndex);
    result[users[index].id] = id;
    localStart = index + 1;
    nativeStart = nativeIndex + 1;
  }
  matchGap(users.length, nativeUsers.length);
  return result;
}

export function getPiConversationBranches(entries: readonly PiSessionEntry[]): Record<string, string[]> {
  const byId = new Map(entries.filter(entry => entry.id).map(entry => [entry.id!, entry]));
  const groups = new Map<string | undefined, string[]>();
  for (const entry of entries) {
    if (!entry.id || entry.message?.role !== 'user') continue;
    if (!entry.parentId && entry.raw.parentId !== null && entry.raw.parent_id !== null) continue;
    let parent = entry.parentId;
    const visited = new Set<string>();
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const ancestor = byId.get(parent);
      // System messages patch the prompt or tools between prompts; like model changes, they are configuration.
      const conversation = ancestor?.message && trimmedStringOrNull(ancestor.message.role) !== 'system';
      if (!ancestor || conversation || ancestor.type === 'branch_summary') break;
      parent = ancestor.parentId;
    }
    const group = groups.get(parent) ?? [];
    group.push(entry.id);
    groups.set(parent, group);
  }
  return Object.fromEntries([...groups.values()].flatMap(ids => ids.map(id => [id, ids])));
}

/** Native appends after a selected cursor include interrupted turns and configuration entries. */
export function resolvePiTreeCursor(entries: PiSessionEntry[], cursor: PiTreeCursor): PiTreeCursor {
  const latest = entries.at(-1)?.id;
  if (!cursor.appendId || !latest || latest === cursor.appendId) return cursor;
  if (!entries.some(entry => entry.id === cursor.appendId)) throw new Error('Pi branch history changed since navigation.');
  if (cursor.leafId !== null && !descendsFrom(entries, latest, cursor.leafId)) return cursor;
  return { targetId: latest, leafId: latest, appendId: latest };
}

/**
 * The leaf a saved turn leaf has moved to: the latest entry when it continues that leaf, as a turn appended
 * by another Pi client does; otherwise the saved leaf, whose branch the latest entry left.
 */
export function followPiLeafAppends(entries: PiSessionEntry[], leafId: string): string {
  const latest = entries.at(-1)?.id;
  return latest && latest !== leafId && descendsFrom(entries, latest, leafId) ? latest : leafId;
}

function descendsFrom(entries: PiSessionEntry[], descendantId: string, ancestorId: string): boolean {
  return resolvePiActivePath(entries, descendantId).some(entry => entry.id === ancestorId);
}

/**
 * The model selection a branch records, as Pi's getBranchSelection resolves it: the latest model change or
 * physical response, except that a model change naming a virtual model holds over the responses it routed.
 */
export function parsePiSessionModel(
  content: string | ParsedPiSessionEntries,
  leafEntryId: string | null | undefined,
  isVirtualModel: (encodedId: string) => boolean,
): string | null {
  if (leafEntryId === null) return null;
  const parsed = typeof content === 'string' ? parsePiSessionEntries(content) : content;
  const persistedLeafEntryId = leafEntryId?.trim();
  if (
    persistedLeafEntryId
    && !parsed.entries.some(entry => entry.id === persistedLeafEntryId)
  ) {
    return null;
  }
  const entries = resolvePiActivePath(parsed.entries, persistedLeafEntryId);
  let selection: string | null = null;
  let modelChange: string | null = null;
  for (const entry of entries) {
    // A failed routing leaves the virtual model on its response, which names no physical model.
    if (trimmedStringOrNull(entry.message?.api) === PI_VIRTUAL_MODEL_API) continue;
    const provider = trimmedStringOrNull(entry.raw.provider)
      ?? trimmedStringOrNull(entry.message?.provider);
    const modelId = trimmedStringOrNull(entry.raw.modelId)
      ?? trimmedStringOrNull(entry.message?.model);
    if (provider && modelId) {
      const model = encodePiModelId(provider, modelId);
      if (entry.type === 'model_change') modelChange = model;
      selection = entry.type !== 'model_change' && modelChange && isVirtualModel(modelChange) ? modelChange : model;
    }
  }
  return selection;
}

/** API id of Pi's virtual catalog entries (Pi 0.99+). */
export const PI_VIRTUAL_MODEL_API = 'pi-virtual';

export function parsePiSessionEntries(content: string): ParsedPiSessionEntries {
  const parsed: ParsedPiSessionEntries = { entries: [], header: null };
  for (const line of content.split(/\r?\n/)) {
    addPiSessionLine(parsed, line);
  }
  return parsed;
}

/** Streams a native session file so transcripts larger than one JavaScript string stay readable. */
export async function readPiSessionEntries(sessionFile: string): Promise<ParsedPiSessionEntries> {
  const parsed: ParsedPiSessionEntries = { entries: [], header: null };
  await forEachJSONLLine(sessionFile, (line) => {
    addPiSessionLine(parsed, line);
  });
  return parsed;
}

/**
 * Whether a native session file has an entry with this ID, as `readPiSessionEntries` would list it. Checkpoints
 * are usually recent, so the file is read back from its end and the read stops at the first match; a match
 * beyond the tail window is found reading forward. Read failures reject.
 */
export async function hasPiSessionEntry(sessionFile: string, entryId: string): Promise<boolean> {
  // Pi writes with JSON.stringify, which keeps such an ID verbatim, so other lines cannot hold it.
  const verbatim = /^[\w-]+$/.test(entryId);
  const isEntry = (line: string): boolean => {
    if (verbatim && !line.includes(entryId)) return false;
    const record = parsePiSessionRecord(line);
    return !!record && getPiRecordType(record) !== 'session' && trimmedStringOrNull(record.id) === entryId;
  };
  // Compressed files only stream forward.
  if (!sessionFile.endsWith('.zst')) {
    const tail = await findLastJSONLLine(sessionFile, line => (isEntry(line) ? true : null));
    if (tail?.kind === 'found') return true;
    if (tail?.kind === 'absent') return false;
  }
  let found = false;
  await forEachJSONLLine(sessionFile, (line) => {
    if (!isEntry(line)) return;
    found = true;
    return false;
  });
  return found;
}

function parsePiSessionRecord(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function getPiRecordType(record: Record<string, unknown>): string {
  return trimmedStringOrNull(record.type) ?? trimmedStringOrNull(record.kind) ?? '';
}

function addPiSessionLine(parsed: ParsedPiSessionEntries, line: string): void {
  const record = parsePiSessionRecord(line);
  if (!record) {
    return;
  }

  const type = getPiRecordType(record);
  if (type === 'session') {
    parsed.header = record;
    return;
  }

  // A custom entry's `data` is extension state, never part of the conversation.
  const message = asRecord(record.message)
    ?? (type === 'custom' ? undefined : asRecord(record.data))
    ?? inferMessageRecord(record);
  parsed.entries.push({
    ...(trimmedStringOrNull(record.id) ? { id: trimmedStringOrNull(record.id)! } : {}),
    ...(message ? { message } : {}),
    ...(trimmedStringOrNull(record.parentId) ?? trimmedStringOrNull(record.parent_id)
      ? { parentId: (trimmedStringOrNull(record.parentId) ?? trimmedStringOrNull(record.parent_id))! }
      : {}),
    raw: record,
    type,
  });
}

export async function readPiSessionHeader(
  sessionFile: string,
): Promise<Record<string, unknown> | null> {
  const maxHeaderBytes = 64 * 1024;
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(sessionFile, 'r');
    const buffer = Buffer.alloc(maxHeaderBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const content = buffer.subarray(0, bytesRead).toString('utf8');
    const newlineIndex = content.search(/\r?\n/);
    if (newlineIndex === -1 && bytesRead === maxHeaderBytes) {
      return null;
    }
    const firstLine = newlineIndex === -1 ? content : content.slice(0, newlineIndex);
    const parsed = JSON.parse(firstLine) as unknown;
    if (!isRecord(parsed) || trimmedStringOrNull(parsed.type) !== 'session') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function resolvePiActivePath(entries: PiSessionEntry[], leafId?: string): PiSessionEntry[] {
  const entriesWithIds = entries.filter((entry): entry is PiSessionEntry & { id: string } => !!entry.id);
  if (entriesWithIds.length === 0) {
    return entries;
  }

  const hasBranchGraph = hasPiBranchGraph(entriesWithIds);
  if (!leafId && !hasBranchGraph) {
    return entries;
  }

  const byId = new Map(entriesWithIds.map(entry => [entry.id, entry] as const));
  const targetLeafId = leafId && byId.has(leafId)
    ? leafId
    : entriesWithIds[entriesWithIds.length - 1]?.id;
  if (!targetLeafId) {
    return entries;
  }

  const activePath = hasBranchGraph
    ? resolvePiGraphEntryPath(byId, targetLeafId)
    : resolvePiLinearEntryPath(entries, targetLeafId);
  if (activePath.length === 0) {
    return entries;
  }

  return hasBranchGraph
    ? includePiGraphPathEntries(entries, activePath)
    : includePiLinearPathEntries(entries, activePath);
}

function resolvePiEntryPath(entries: PiSessionEntry[], leafId: string): PiSessionEntry[] {
  const entriesWithIds = entries.filter((entry): entry is PiSessionEntry & { id: string } => !!entry.id);
  const byId = new Map(entriesWithIds.map(entry => [entry.id, entry] as const));
  if (!byId.has(leafId)) {
    return [];
  }

  const hasBranchGraph = hasPiBranchGraph(entriesWithIds);
  const activePath = hasBranchGraph
    ? resolvePiGraphEntryPath(byId, leafId)
    : resolvePiLinearEntryPath(entries, leafId);
  if (activePath.length === 0) {
    return [];
  }

  return hasBranchGraph
    ? includePiGraphPathEntries(entries, activePath)
    : includePiLinearPathEntries(entries, activePath);
}

function hasPiBranchGraph(entriesWithIds: PiSessionEntry[]): boolean {
  return entriesWithIds.some(entry => !!entry.parentId && !isToolResultEntry(entry));
}

function resolvePiGraphEntryPath(
  byId: Map<string, PiSessionEntry>,
  targetLeafId: string,
): PiSessionEntry[] {
  const activePath: PiSessionEntry[] = [];
  const seen = new Set<string>();
  let current: PiSessionEntry | undefined = byId.get(targetLeafId);
  while (current) {
    if (!current.id || seen.has(current.id)) {
      break;
    }
    seen.add(current.id);
    activePath.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }

  return activePath;
}

function resolvePiLinearEntryPath(entries: PiSessionEntry[], targetLeafId: string): PiSessionEntry[] {
  const leafIndex = entries.findIndex(entry => entry.id === targetLeafId);
  if (leafIndex < 0) {
    return [];
  }
  return entries.slice(0, leafIndex + 1);
}

function includePiGraphPathEntries(
  entries: PiSessionEntry[],
  activePath: PiSessionEntry[],
): PiSessionEntry[] {
  const activeIds = new Set(activePath.map(entry => entry.id).filter((id): id is string => !!id));
  const activeToolCallIds = collectToolCallIds(activePath);
  return entries.filter((entry) => {
    // Tool results are ordinary tree entries; one off the leaf-to-root walk belongs to another branch.
    if (entry.id) {
      return activeIds.has(entry.id);
    }
    if (entry.parentId && activeIds.has(entry.parentId)) {
      return true;
    }
    const toolCallId = isToolResultEntry(entry) ? getToolResultCallId(entry) : null;
    return !!toolCallId && activeToolCallIds.has(toolCallId);
  });
}

function includePiLinearPathEntries(
  entries: PiSessionEntry[],
  activePath: PiSessionEntry[],
): PiSessionEntry[] {
  const activeEntries = new Set(activePath);
  const activeToolCallIds = collectToolCallIds(activePath);
  return entries.filter((entry) => {
    if (activeEntries.has(entry)) {
      return true;
    }
    if (!isToolResultEntry(entry)) {
      return false;
    }
    const toolCallId = getToolResultCallId(entry);
    return !!toolCallId && activeToolCallIds.has(toolCallId);
  });
}

/**
 * Pending forks saved before replies were checkpointed at their last tool result name the assistant entry
 * that made the calls. Follows such a checkpoint along its unbranched descendants.
 */
export function resolvePiForkCheckpoint(entries: readonly PiSessionEntry[], resumeAt: string): string {
  const assistant = entries.find(entry => entry.id === resumeAt);
  return assistant && isAssistantMessageEntry(assistant)
    ? followPiReplyCheckpoint(assistant, resumeAt, unbranchedPiDescendants(entries, resumeAt))
    : resumeAt;
}

/** A branch makes which results belong to an entry ambiguous, so the walk ends there. */
function* unbranchedPiDescendants(entries: readonly PiSessionEntry[], id: string): Generator<PiSessionEntry> {
  let current = id;
  for (;;) {
    const children = entries.filter(entry => entry.parentId === current);
    const [child] = children;
    if (children.length !== 1 || !child.id) return;
    yield child;
    current = child.id;
  }
}

/**
 * A reply's fork checkpoint is its assistant entry, moved over the results of that entry's tool batch that
 * follow it, as when a terminating batch ends the run. A later assistant entry starts its own reply.
 */
function followPiReplyCheckpoint(assistant: PiSessionEntry, assistantId: string, following: Iterable<PiSessionEntry>): string {
  const message = assistant.message ?? assistant.raw;
  const callIds = new Set(extractAssistantToolCalls(message.content ?? message.parts ?? message.blocks).map(call => call.id));
  let checkpoint = assistantId;
  for (const entry of following) {
    const step = stepPiReplyCheckpoint(entry, id => callIds.has(id));
    if (step === 'end' || !entry.id) break;
    if (step === 'result') checkpoint = entry.id;
  }
  return checkpoint;
}

/** A result of the batch moves a checkpoint; state that extensions and settings changes record between results passes. */
function stepPiReplyCheckpoint(entry: PiSessionEntry, isBatchCall: (callId: string) => boolean): 'result' | 'pass' | 'end' {
  if (isToolResultEntry(entry)) {
    const callId = getToolResultCallId(entry);
    return callId && isBatchCall(callId) ? 'result' : 'end';
  }
  return PI_UNDISPLAYED_STATE_ENTRY_TYPES.has(entry.type) ? 'pass' : 'end';
}

/** Entries that record extension, settings, session metadata or usage between a batch's results without adding a message. */
const PI_UNDISPLAYED_STATE_ENTRY_TYPES = new Set(['custom', 'label', 'model_change', 'session_info', 'thinking_level_change', 'usage']);

/** UTF-16 code units buffered per fork-file write, about 1–3 MB of UTF-8. */
const PI_FORK_WRITE_CHUNK_LENGTH = 1024 * 1024;

export async function createPiForkSessionFile(
  sourceSessionFile: string,
  savedResumeAt: string,
  options: CreatePiForkSessionFileOptions = {},
): Promise<CreatedPiForkSessionFile> {
  const parsed = await readPiSessionEntries(sourceSessionFile);
  const resumeAt = resolvePiForkCheckpoint(parsed.entries, savedResumeAt);
  const branchEntries = resolvePiEntryPath(parsed.entries, resumeAt);
  if (branchEntries.length === 0) {
    throw new Error(`Pi fork checkpoint not found: ${resumeAt}`);
  }

  const timestamp = options.now ?? new Date();
  const timestampText = timestamp.toISOString();
  const sessionId = options.sessionId ?? randomUUID();
  const sessionDir = options.sessionDir ?? path.dirname(sourceSessionFile);
  const sessionFile = path.join(
    sessionDir,
    `${timestampText.replace(/[:.]/g, '-')}_${sessionId}.jsonl`,
  );
  const sourceCwd = typeof parsed.header?.cwd === 'string' && parsed.header.cwd.trim()
    ? parsed.header.cwd.trim()
    : process.cwd();
  const header = {
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: timestampText,
    cwd: options.targetCwd ?? sourceCwd,
    parentSession: options.parentSession ?? sourceSessionFile,
  };

  await fsp.mkdir(sessionDir, { recursive: true });
  // Write in bounded chunks of whole records: a long branch can exceed one JavaScript string.
  const handle = await fsp.open(sessionFile, 'wx');
  try {
    let chunk: string[] = [];
    let chunkLength = 0;
    // FileHandle.writeFile continues from the current position until every byte is written.
    const flush = async (): Promise<void> => {
      if (chunk.length === 0) return;
      await handle.writeFile(chunk.join(''));
      chunk = [];
      chunkLength = 0;
    };
    for (const record of [header, ...branchEntries.map(entry => entry.raw)]) {
      const line = `${JSON.stringify(record)}\n`;
      // A record larger than a chunk goes out alone.
      if (chunkLength + line.length > PI_FORK_WRITE_CHUNK_LENGTH) await flush();
      chunk.push(line);
      chunkLength += line.length;
    }
    await flush();
  } finally {
    await handle.close();
  }

  return {
    leafEntryId: resumeAt,
    parentSession: sourceSessionFile,
    sessionFile,
    sessionId,
  };
}

export async function rollbackCreatedPiForkSessionFile(
  created: CreatedPiForkSessionFile,
): Promise<void> {
  await fsp.unlink(created.sessionFile);
}

export async function findPiSessionFile(
  sessionIdOrFile: string,
  cwd?: string | null,
  sessionDir?: string | null,
): Promise<string | null> {
  const trimmed = sessionIdOrFile.trim();
  if (!trimmed) {
    return null;
  }

  if (path.isAbsolute(trimmed) && await fileExists(trimmed)) {
    return trimmed;
  }

  const roots = [
    sessionDir,
    cwd ? path.join(cwd, '.pi', 'agent', 'sessions') : null,
    path.join(os.homedir(), '.pi', 'agent', 'sessions'),
  ].filter((root): root is string => !!root);

  for (const root of roots) {
    const direct = path.join(root, trimmed.endsWith('.jsonl') ? trimmed : `${trimmed}.jsonl`);
    if (await fileExists(direct)) {
      return direct;
    }

    const found = await findSessionFileInRoot(root, trimmed);
    if (found) {
      return found;
    }
  }

  return null;
}

/** Searches exactly one caller-owned root without adding implicit fallback roots. */
export async function findPiSessionFileInRoot(
  sessionId: string,
  root: string,
): Promise<string | null> {
  const trimmed = sessionId.trim();
  if (!trimmed || path.isAbsolute(trimmed) || /[\\/]/.test(trimmed)) {
    return null;
  }

  const direct = path.join(root, trimmed.endsWith('.jsonl') ? trimmed : `${trimmed}.jsonl`);
  if (await fileExists(direct)) {
    return direct;
  }
  return await findSessionFileInRoot(root, trimmed);
}

function mapPiSessionEntries(
  entries: PiSessionEntry[],
  syntheticIdNamespace?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let turnStartedAt: number | undefined;
  // An extension message outside a prompted turn starts an automatic response.
  let promptedTurnOpen = false;
  // Pi records no turn ID: a prompt, or a notice while no turn runs, starts the next turn,
  // which a tool call keeps running. `turnStart` is its first message.
  let turnStart = 0;
  let turnRunning = false;
  const stats = new PiTurnStats();
  const toolCalls = new PiReplayToolCalls();
  let pendingError: { message: ChatMessage; text: string } | undefined;
  const flushPendingError = (): void => {
    if (!pendingError) return;
    const content = `\n\n**Error:** ${pendingError.text}`;
    pendingError.message.content += content;
    (pendingError.message.contentBlocks ??= []).push({ type: 'text', content });
    pendingError = undefined;
  };

  for (const entry of entries) {
    // Native triggers start turns even when their notification is hidden.
    if (entry.type === 'custom_message' && !turnRunning) {
      flushPendingError();
      turnStart = messages.length;
      turnRunning = true;
    }
    const mapped = mapPiSessionEntry(entry, messages, toolCalls, syntheticIdNamespace);
    const reply = messages.at(-1);
    if (!mapped && entry.id && reply?.role === 'assistant' && reply.toolCalls?.length
      && stepPiReplyCheckpoint(entry, id => toolCalls.isIn(reply, id)) === 'result') {
      reply.assistantMessageId = entry.id;
    }
    if (mapped) {
      if (mapped.role === 'user') flushPendingError();
      if (!promptedTurnOpen && (entry.type === 'custom_message'
        || (isAssistantMessageEntry(entry) && turnRunning && messages.length === turnStart))) {
        mapped.isAutomaticResponse = true;
      }
      const previous = messages[messages.length - 1];
      // Results steered into a prompted turn stay in its response, as live output renders them.
      const continuesResponse = isAssistantMessageEntry(entry)
        || (entry.type === 'custom_message' && promptedTurnOpen);
      if (continuesResponse && messages.length > turnStart && canMergeAssistantContinuation(previous, mapped)) {
        mergeAssistantContinuation(previous, mapped, toolCalls);
      } else {
        if (mapped.role === 'user' || (mapped.isAutomaticResponse && !turnRunning)) {
          turnStart = messages.length + (mapped.role === 'user' ? 1 : 0);
          turnRunning = true;
        }
        if (mapped.role === 'assistant') mapped.turnId = `pi-turn-${turnStart}`;
        messages.push(mapped);
        if (mapped.toolCalls) toolCalls.add(mapped, mapped.toolCalls);
      }

      const nativeMessage = entry.message ?? entry.raw;
      const turnStats = stats.add(entry);
      if (mapped.role === 'user') {
        promptedTurnOpen = true;
        turnStartedAt = parseTimestamp(nativeMessage.timestamp) ?? parseTimestamp(entry.raw.timestamp);
      } else if (isBoundaryMessage(mapped)) {
        promptedTurnOpen = false;
        turnStartedAt = undefined;
      } else if (isAssistantMessageEntry(entry)) {
        const stopReason = trimmedStringOrNull(nativeMessage.stopReason);
        const error = getPiTerminalErrorMessage({ type: 'message_end', message: nativeMessage });
        if (error) {
          pendingError = { message: messages[messages.length - 1], text: error };
        } else if (stopReason === 'stop' || stopReason === 'length' || stopReason === 'aborted') {
          // A retry can recover after overflow compaction without a new prompt.
          pendingError = undefined;
        }
        // Pi's inner assistant timestamp is generation start; the entry is written on completion.
        const completedAt = parseTimestamp(entry.raw.timestamp);
        if ((stopReason === 'stop' || stopReason === 'length')
          && turnStartedAt !== undefined && completedAt !== undefined && completedAt >= turnStartedAt) {
          messages[messages.length - 1].turnStats = turnStats;
          messages[messages.length - 1].completedAt = completedAt;
          messages[messages.length - 1].durationSeconds = Math.floor((completedAt - turnStartedAt) / 1_000);
        }
        // A user Stop ends the turn as `aborted`; its `errorMessage` is not a failure to show.
        if (stopReason === 'aborted') settleAbortedTurn(messages.slice(turnStart));
        if (stopReason && stopReason !== 'toolUse') {
          promptedTurnOpen = false;
          turnStartedAt = undefined;
          turnRunning = false;
        }
      }
    }
  }

  flushPendingError();
  applyPiPeepsSubagents(entries, messages);
  return messages;
}

/** The messages a stopped turn displayed as settle as one interrupted response. */
function settleAbortedTurn(turn: ChatMessage[]): void {
  const segments = turn.filter(message => message.role === 'assistant');
  settleInterruptedTurn(segments);
  const last = segments.at(-1);
  if (last) last.isInterrupt = true;
}

/** Peeps answers arrive after the turn that started the work; attach them to its tool call. */
function applyPiPeepsSubagents(entries: PiSessionEntry[], messages: ChatMessage[]): void {
  const peeps = new PiPeepsSubagents();
  for (const entry of entries) {
    const message = entry.message ?? entry.raw;
    const timestamp = parseTimestamp(entry.raw.timestamp);
    if (entry.type === 'custom_message') {
      peeps.customMessage(entry.raw, timestamp);
    } else if (entry.type === 'custom' && entry.raw.customType === PI_PEEPS_RUN_ENTRY_TYPE) {
      peeps.runEntry(entry.raw.data);
    } else if (isToolResultEntry(entry)) {
      const toolCallId = getToolResultCallId(entry);
      if (toolCallId) {
        peeps.toolEnded(toolCallId, {
          details: message.details,
          isError: message.isError === true,
          text: extractPiToolTextContent(message.content),
        });
      }
    } else if (isAssistantMessageEntry(entry) && getPiUnrunToolResult(message) === null) {
      // A spawn in a reply Pi never ran started no child.
      for (const toolCall of extractAssistantToolCalls(message.content ?? message.parts ?? message.blocks)) {
        peeps.toolStarted(toolCall.id, toolCall.name, toolCall.input, timestamp);
      }
    }
  }
  for (const toolCall of messages.flatMap(message => message.toolCalls ?? [])) {
    const subagent = peeps.get(toolCall.id);
    if (subagent) toolCall.subagent = subagent;
  }
}

/** Account on the resolved native branch; tool results never contribute usage. */
class PiTurnStats {
  private startedAt: number | undefined;
  private outputTokens: number | undefined = 0;

  add(entry: PiSessionEntry): TurnStats | undefined {
    const message = entry.message ?? entry.raw;
    const role = trimmedStringOrNull(message.role) ?? inferRole(entry.type);
    if (role === 'user') {
      if (isHiddenPiRecoveryInput(message)) return undefined;
      this.startedAt = parseTimestamp(message.timestamp) ?? parseTimestamp(entry.raw.timestamp);
      this.outputTokens = 0;
    } else if (entry.type === 'compaction') {
      this.startedAt = undefined;
    } else if (role === 'assistant') {
      const output = asRecord(message.usage)?.output;
      this.outputTokens = this.outputTokens !== undefined && isTokenCount(output)
        ? this.outputTokens + output : undefined;
      const stopReason = trimmedStringOrNull(message.stopReason);
      const completedAt = parseTimestamp(entry.raw.timestamp);
      const stats = (stopReason === 'stop' || stopReason === 'length')
        && this.startedAt !== undefined && completedAt !== undefined
        ? createTurnStats(this.outputTokens, completedAt - this.startedAt) : undefined;
      if (stopReason && stopReason !== 'toolUse') this.startedAt = undefined;
      return stats;
    }
    return undefined;
  }
}

export function getPiTurnStats(entries: PiSessionEntry[], assistantId: string | undefined): TurnStats | undefined {
  const stats = new PiTurnStats();
  for (const entry of entries) {
    const result = stats.add(entry);
    if (assistantId && entry.id === assistantId) return result;
  }
  return undefined;
}

/** The fork checkpoint of the reply that ends a native path, by the rule replay applies to each reply. */
export function findPiReplyCheckpointId(entries: readonly PiSessionEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const assistant = entries[index];
    if (!isAssistantMessageEntry(assistant)) continue;
    return assistant.id ? followPiReplyCheckpoint(assistant, assistant.id, entries.slice(index + 1)) : null;
  }
  return null;
}

function isAssistantMessageEntry(entry: PiSessionEntry): boolean {
  const message = entry.message ?? entry.raw;
  return (trimmedStringOrNull(message.role) ?? inferRole(entry.type)) === 'assistant';
}

function isBoundaryMessage(message: ChatMessage): boolean {
  return message.contentBlocks?.some(block => block.type === 'context_compacted') === true;
}

function canMergeAssistantContinuation(
  previous: ChatMessage | undefined,
  next: ChatMessage,
): previous is ChatMessage {
  return previous?.role === 'assistant'
    && next.role === 'assistant'
    && !isBoundaryMessage(previous)
    && !isBoundaryMessage(next);
}

/** Appends in place: a long agentic turn merges thousands of continuations into one message. */
function mergeAssistantContinuation(target: ChatMessage, source: ChatMessage, toolCalls: PiReplayToolCalls): void {
  target.content += source.content;
  target.assistantMessageId = source.assistantMessageId ?? target.assistantMessageId;

  if (source.contentBlocks && source.contentBlocks.length > 0) {
    const blocks = target.contentBlocks ??= [];
    for (const block of source.contentBlocks) blocks.push(block);
  }

  if (source.toolCalls && source.toolCalls.length > 0) {
    const newToolCalls = source.toolCalls.filter(toolCall => !toolCalls.isIn(target, toolCall.id));
    if (newToolCalls.length > 0) {
      const calls = target.toolCalls ??= [];
      for (const toolCall of newToolCalls) calls.push(toolCall);
      toolCalls.add(target, newToolCalls);
    }
  }
}

/**
 * The tool calls replay has emitted, by ID, for the message that is latest when each is added. A result
 * settles the call in the latest message that made it, and the first such call within that message.
 */
class PiReplayToolCalls {
  readonly #byId = new Map<string, { call: ToolCallInfo; message: ChatMessage }>();

  /** Records calls just appended to `message`, which must be the latest replayed message. */
  add(message: ChatMessage, calls: readonly ToolCallInfo[]): void {
    for (let index = calls.length - 1; index >= 0; index--) {
      this.#byId.set(calls[index].id, { call: calls[index], message });
    }
  }

  get(id: string): ToolCallInfo | undefined {
    return this.#byId.get(id)?.call;
  }

  /** Whether `message`, the latest replayed message, made a call with this ID. */
  isIn(message: ChatMessage, id: string): boolean {
    return this.#byId.get(id)?.message === message;
  }
}

function mapPiSessionEntry(
  entry: PiSessionEntry,
  messages: ChatMessage[],
  toolCalls: PiReplayToolCalls,
  syntheticIdNamespace?: string,
): ChatMessage | null {
  const message = entry.message ?? entry.raw;
  const role = trimmedStringOrNull(message.role) ?? inferRole(entry.type);
  const timestamp = getTimestamp(message.timestamp ?? entry.raw.timestamp);

  if (role === 'user') {
    const rawContent = extractTextContent(message.content ?? message.text ?? message.message);
    const content = unwrapRecoveryPrompt(rawContent);
    const sessionMessage = decodeSessionMessage(content);
    const displayContent = sessionMessage?.text ?? extractPiSkillDisplayContent(content);
    const messageId = entry.id ?? createSyntheticPiMessageId(
      'user',
      messages.length,
      syntheticIdNamespace,
    );
    const images = extractUserImages(
      message.content ?? message.parts ?? message.blocks,
      messageId,
    );
    if (isHiddenPiRecoveryInput(message, images.length > 0)) {
      return null;
    }
    return {
      content,
      ...(sessionMessage ? { sessionMessage: { from: sessionMessage.from, sessionId: sessionMessage.sessionId } } : {}),
      ...(displayContent ? { displayContent } : {}),
      id: messageId,
      ...(images.length > 0 ? { images } : {}),
      role: 'user',
      timestamp,
      userMessageId: entry.id,
    };
  }

  if (role === 'assistant') {
    const contentBlocks = extractAssistantContentBlocks(message.content ?? message.parts ?? message.blocks);
    const toolCalls = extractAssistantToolCalls(message.content ?? message.parts ?? message.blocks);
    // Live turns fail the calls of a reply Pi never ran with the same result.
    const unrunResult = getPiUnrunToolResult(message);
    if (unrunResult !== null) {
      for (const toolCall of toolCalls) {
        toolCall.status = 'error';
        if (unrunResult) toolCall.result = unrunResult;
      }
    }
    const text = contentBlocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.content)
      .join('');

    return {
      assistantMessageId: entry.id,
      content: text,
      ...(contentBlocks.length > 0 ? { contentBlocks } : {}),
      id: entry.id ?? createSyntheticPiMessageId(
        'assistant',
        messages.length,
        syntheticIdNamespace,
      ),
      role: 'assistant',
      timestamp,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  if (isToolResultEntry(entry)) {
    applyToolResult(toolCalls, entry);
    return null;
  }

  if (entry.type === 'compaction') {
    return {
      content: '',
      contentBlocks: [{ type: 'context_compacted' }],
      id: entry.id ?? createSyntheticPiMessageId(
        'compaction',
        messages.length,
        syntheticIdNamespace,
      ),
      role: 'assistant',
      timestamp,
    };
  }

  if (entry.type === 'custom_message') {
    // Extension messages render as notifications, as live output renders them.
    const content = getPiCustomMessageDisplayText(entry.raw);
    if (!content) return null;
    return {
      content: '',
      contentBlocks: [{ type: 'task_notification', content }],
      id: entry.id ?? createSyntheticPiMessageId(
        'notice',
        messages.length,
        syntheticIdNamespace,
      ),
      role: 'assistant',
      timestamp,
    };
  }

  if (
    (entry.type === 'branch_summary' || entry.type === 'compactionSummary')
    && entry.raw.display !== false
  ) {
    const content = extractTextContent(entry.raw.content ?? entry.raw.summary ?? entry.raw.message);
    if (!content) {
      return null;
    }
    return {
      content,
      contentBlocks: [{ type: 'text', content }],
      id: entry.id ?? createSyntheticPiMessageId(
        'notice',
        messages.length,
        syntheticIdNamespace,
      ),
      role: 'assistant',
      timestamp,
    };
  }

  return null;
}

function isHiddenPiRecoveryInput(message: Record<string, unknown>, hasImages?: boolean): boolean {
  const content = extractTextContent(message.content ?? message.text ?? message.message);
  if (decodeRecoveryPrompt(content)?.currentInput !== null) return false;
  return !(hasImages ?? (extractUserImages(message.content ?? message.parts ?? message.blocks, 'recovery').length > 0));
}

function createSyntheticPiMessageId(
  kind: string,
  index: number,
  namespace?: string,
): string {
  const localId = `pi-${kind}-${index}`;
  return namespace ? `${namespace}:${localId}` : localId;
}

function extractPiSkillDisplayContent(content: string): string | undefined {
  const match = content.match(
    /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/,
  );
  if (!match) return undefined;

  const visibleArguments = match[2] ? extractUserQuery(match[2]) : '';
  return `/skill:${match[1]}${visibleArguments ? ` ${visibleArguments}` : ''}`;
}

function extractAssistantContentBlocks(value: unknown): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const parts = Array.isArray(value) ? value : [{ type: 'text', text: extractTextContent(value) }];

  for (const part of parts) {
    if (!isRecord(part)) {
      continue;
    }

    const type = trimmedStringOrNull(part.type);
    if (type === 'thinking' || type === 'reasoning') {
      const content = extractTextContent(part.thinking ?? part.text ?? part.content);
      if (content) {
        blocks.push({ type: 'thinking', content });
      }
      continue;
    }

    if (type === 'toolCall' || type === 'tool_call' || type === 'toolUse' || type === 'tool_use') {
      const toolId = trimmedStringOrNull(part.id) ?? trimmedStringOrNull(part.toolCallId) ?? trimmedStringOrNull(part.callId);
      if (toolId) {
        blocks.push({ type: 'tool_use', toolId });
      }
      continue;
    }

    const content = extractTextContent(part.text ?? part.content);
    if (content) {
      blocks.push({ type: 'text', content });
    }
  }

  return blocks;
}

function extractUserImages(value: unknown, messageId: string): ImageAttachment[] {
  const parts = Array.isArray(value) ? value : [];
  const images: ImageAttachment[] = [];

  for (const part of parts) {
    if (!isRecord(part)) {
      continue;
    }

    const type = trimmedStringOrNull(part.type);
    if (type !== 'image') {
      continue;
    }

    const data = trimmedStringOrNull(part.data);
    const mediaType = trimmedStringOrNull(part.mimeType) ?? trimmedStringOrNull(part.mime_type) ?? trimmedStringOrNull(part.mediaType);
    if (!data || !mediaType) {
      continue;
    }

    const image = buildImageAttachmentFromBase64({
      data,
      id: `pi-img-${messageId}-${images.length}`,
      mediaType,
      name: trimmedStringOrNull(part.name) ?? trimmedStringOrNull(part.filename) ?? `image-${images.length + 1}.${mediaType.split('/')[1] ?? 'img'}`,
    });
    if (image) {
      images.push(image);
    }
  }

  return images;
}

function extractAssistantToolCalls(value: unknown): ToolCallInfo[] {
  const parts = Array.isArray(value) ? value : [];
  return parts.flatMap((part): ToolCallInfo[] => {
    if (!isRecord(part)) {
      return [];
    }

    const type = trimmedStringOrNull(part.type);
    if (type !== 'toolCall' && type !== 'tool_call' && type !== 'toolUse' && type !== 'tool_use') {
      return [];
    }

    const id = trimmedStringOrNull(part.id) ?? trimmedStringOrNull(part.toolCallId) ?? trimmedStringOrNull(part.callId);
    const rawName = trimmedStringOrNull(part.name) ?? trimmedStringOrNull(part.tool) ?? trimmedStringOrNull(part.toolName);
    if (!id || !rawName) {
      return [];
    }
    const name = normalizePiToolName(rawName);

    return [{
      id,
      input: normalizePiToolInput(part.input ?? part.arguments ?? part.args, name),
      name,
      status: 'running',
      ...(isSessionTool(name) ? { providerPayload: { rawName } } : {}),
    }];
  });
}

function collectToolCallIds(entries: PiSessionEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    const message = entry.message ?? entry.raw;
    const parts = message.content ?? message.parts ?? message.blocks;
    for (const toolCall of extractAssistantToolCalls(parts)) {
      ids.add(toolCall.id);
    }
  }
  return ids;
}

function isToolResultEntry(entry: PiSessionEntry): boolean {
  const message = entry.message ?? entry.raw;
  return entry.type === 'toolResult'
    || entry.type === 'tool_result'
    || trimmedStringOrNull(message.role) === 'toolResult'
    || trimmedStringOrNull(message.role) === 'tool_result';
}

function getToolResultCallId(entry: PiSessionEntry): string | null {
  const message = entry.message ?? entry.raw;
  return trimmedStringOrNull(message.toolCallId)
    ?? trimmedStringOrNull(message.tool_call_id)
    ?? trimmedStringOrNull(message.id)
    ?? trimmedStringOrNull(entry.raw.toolCallId)
    ?? trimmedStringOrNull(entry.raw.tool_call_id)
    ?? trimmedStringOrNull(entry.raw.id);
}

function applyToolResult(toolCalls: PiReplayToolCalls, entry: PiSessionEntry): void {
  const toolCallId = getToolResultCallId(entry);
  const toolCall = toolCallId ? toolCalls.get(toolCallId) : undefined;
  if (!toolCall) {
    return;
  }

  const resultMessage = entry.message ?? entry.raw;
  toolCall.status = resultMessage.error === true || resultMessage.isError === true ? 'error' : 'completed';
  toolCall.result = extractPiToolResultText(toolCall.name, resultMessage.result ?? resultMessage.content ?? resultMessage.output);
  const details = normalizePiToolResultDetails(toolCall.name, resultMessage, getNestedCallArguments(resultMessage));
  toolCall.resultFormat = details?.resultFormat;
  if (details?.resultImages) toolCall.resultImages = details.resultImages;
  if (details?.webSearchResults) {
    toolCall.webSearchResults = details.webSearchResults;
  }
  if (details?.scriptToolCalls) {
    toolCall.scriptToolCalls = details.scriptToolCalls;
  }
  if (toolCall.status === 'completed' && isWriteEditTool(toolCall.name)) {
    const diffData = resolveToolDiffData(details?.diff, toolCall);
    if (diffData) {
      toolCall.diffData = diffData;
    }
  }
}

/** Complete arguments Pi recorded for calls the tool made (`nestedCalls`), by call ID. */
function getNestedCallArguments(resultMessage: Record<string, unknown>): Map<string, unknown> {
  const nestedCalls = resultMessage.nestedCalls;
  const calls = nestedCalls && typeof nestedCalls === 'object' && Array.isArray((nestedCalls as Record<string, unknown>).calls)
    ? (nestedCalls as { calls: unknown[] }).calls
    : [];
  const argumentsById = new Map<string, unknown>();
  for (const call of calls) {
    if (call && typeof call === 'object') {
      const { id, arguments: args } = call as Record<string, unknown>;
      if (typeof id === 'string' && args !== undefined) argumentsById.set(id, args);
    }
  }
  return argumentsById;
}

function inferMessageRecord(record: Record<string, unknown>): Record<string, unknown> | undefined {
  return trimmedStringOrNull(record.role) ? record : undefined;
}

function inferRole(type: string): string | null {
  if (type === 'user' || type === 'assistant') {
    return type;
  }
  return null;
}

function extractTextContent(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(extractTextContent).filter(Boolean).join('');
  }

  if (!isRecord(value)) {
    return '';
  }

  if (typeof value.text === 'string') {
    return value.text;
  }

  if (typeof value.content === 'string') {
    return value.content;
  }

  return '';
}

/** Directory reads one session-file search keeps in flight. */
const PI_SESSION_SEARCH_CONCURRENCY = 8;

/**
 * The first `.jsonl` file whose name includes the session ID in a depth-first walk that visits entries in
 * readdir order. Subdirectory reads start ahead of the walk, a bounded number at a time.
 */
async function findSessionFileInRoot(root: string, sessionId: string): Promise<string | null> {
  let freeSlots = PI_SESSION_SEARCH_CONCURRENCY;
  const waiting: Array<() => void> = [];
  let settled = false;
  const readDirectory = async (directory: string): Promise<Dirent[] | null> => {
    if (freeSlots > 0) freeSlots -= 1;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      // Reads queued behind the match are no longer needed.
      return settled ? null : await fsp.readdir(directory, { withFileTypes: true });
    } catch {
      return null;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else freeSlots += 1;
    }
  };
  const search = async (directory: string): Promise<string | null> => {
    const entries = await readDirectory(directory);
    if (!entries) return null;
    const results = entries.map((entry) => {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) return search(candidate);
      return entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(sessionId) ? candidate : null;
    });
    for (const result of results) {
      const found = await result;
      if (found) return found;
    }
    return null;
  };
  try {
    return await search(root);
  } finally {
    settled = true;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await fsp.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function getTimestamp(value: unknown): number {
  return parseTimestamp(value) ?? Date.now();
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return undefined;
}
