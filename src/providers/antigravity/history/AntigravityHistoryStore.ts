import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeImageMediaType } from '@/core/execution/imageAttachment';
import type { ExecutionPathMapper } from '@/core/process/execution-target/types';
import { resolveToolDiffData } from '@/core/tools/toolDiff';
import { isWriteEditTool } from '@/core/tools/toolNames';
import type { AskUserAnswers, ChatMessage, ContentBlock, ImageAttachment, ToolCallInfo } from '@/core/types';
import { readFileRevision } from '@/utils/fileRevision';
import { forEachJSONLLine } from '@/utils/jsonlFile';

import { mapAntigravityArgumentPaths } from '../normalization/antigravityNativePaths';
import {
  buildAntigravityToolProviderPayload,
  normalizeAntigravityToolInput,
  normalizeAntigravityToolName,
  normalizeAntigravityToolResult,
  stripAntigravityResultHeader,
} from '../normalization/antigravityToolNormalization';
import type { AntigravityInheritedHistory } from '../types';
import { antigravityStorePaths, resolveAntigravityTranscriptPaths } from './AntigravityHistoryPaths';

interface TranscriptStep {
  content?: string;
  created_at?: string;
  error?: string;
  media?: Array<{ mime_type?: string; uri?: string }>;
  source?: string;
  status?: string;
  step_index?: number;
  thinking?: string;
  tool_calls?: Array<{ args?: Record<string, unknown>; name?: string }>;
  type?: string;
}

interface PendingTool {
  readonly call: ToolCallInfo;
  readonly rawInput: Record<string, unknown>;
  readonly rawName: string;
}

interface TurnBuilder {
  readonly assistant: ChatMessage;
  readonly blocks: ContentBlock[];
  readonly pending: PendingTool[];
  readonly toolCalls: ToolCallInfo[];
  /** Request time of a user turn; automatic responses have none. */
  readonly requestedAt?: number;
  lastStep?: TranscriptStep;
}

/** agy before 1.5.22 records no result step for calls a denial aborted; a later step proves they never ran. */
const ABORTED_TOOL_RESULT = 'Antigravity did not run this tool.';

const USER_REQUEST_PATTERN = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;
/** A message agy injects into the conversation; `sender=system` marks its own notices, others are task reports. */
const SYSTEM_REPORT_PATTERN = /<SYSTEM_MESSAGE>\n\[Message\][^\n]*?\bsender=(\S+)[^\n]*?\bcontent=([\s\S]*?)\n?<\/SYSTEM_MESSAGE>/;
const BACKGROUND_LAUNCH_PATTERN = /^Tool is running as a background task\b/;
/** agy appends instructions for the model to a command it moved to the background. */
const BACKGROUND_INSTRUCTIONS_PATTERN = /\s*YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS:[\s\S]*$/;
const QUESTION_ANSWER_PATTERN = /^A(\d+): (.*)$/;

/** A session's transcript steps, read from the first transcript file that exists. */
export interface AntigravityTranscript {
  /** Only the short transcript string-encodes tool arguments. */
  readonly argumentsEncoded: boolean;
  readonly steps: readonly TranscriptStep[];
}

/** Reads the first existing transcript; a missing store yields null. */
export async function readAntigravityTranscript(storeRoot: string, sessionId: string): Promise<AntigravityTranscript | null> {
  for (const [index, transcriptPath] of resolveAntigravityTranscriptPaths(storeRoot, sessionId).entries()) {
    try {
      await fs.access(transcriptPath);
    } catch {
      continue;
    }
    const steps: TranscriptStep[] = [];
    await forEachJSONLLine(transcriptPath, line => {
      try {
        const step: unknown = JSON.parse(line);
        if (step && typeof step === 'object' && !Array.isArray(step)) steps.push(step);
      } catch {
        // A partially written last line is skipped; the next read sees it complete.
      }
    });
    return { argumentsEncoded: index > 0, steps };
  }
  return null;
}

/**
 * Reads the first existing transcript; a missing or unreadable store yields no messages. `pathMapper` presents the
 * Linux paths a WSL agy recorded as host paths. `endStep` keeps only the steps a fork inherited from this session.
 */
export async function loadAntigravityHistory(
  storeRoot: string,
  sessionId: string,
  pathMapper?: ExecutionPathMapper,
  endStep?: number,
): Promise<ChatMessage[]> {
  const transcript = await readAntigravityTranscript(storeRoot, sessionId);
  if (!transcript) return [];
  const steps = endStep === undefined
    ? transcript.steps
    : transcript.steps.filter(step => (step.step_index ?? Number.POSITIVE_INFINITY) < endStep);
  const messages = parseAntigravityTranscript(steps, sessionId, transcript.argumentsEncoded, pathMapper);
  await attachUploadedImages(messages, steps, storeRoot, sessionId, pathMapper);
  return messages;
}

/**
 * The ancestors a fork at step `stepIndex` inherits, oldest first, or null when no transcript of the lineage records
 * that step. The lineage is what a conversation `inherited`, then its bound session; a fork not yet created natively
 * (`sessionId` null) is only what it inherited. agy forks after the whole turn containing the step: up to the next
 * prompt, or everything recorded so far. Step indices continue across a fork, so the lineage shares one index space.
 */
export async function resolveAntigravityForkInheritance(
  storeRoot: string,
  sessionId: string | null,
  inherited: readonly AntigravityInheritedHistory[],
  stepIndex: number,
): Promise<AntigravityInheritedHistory[] | null> {
  const lineage = sessionId ? [...inherited, { endStep: Number.POSITIVE_INFINITY, sessionId }] : inherited;
  const transcripts = await Promise.all(lineage.map(segment => readAntigravityTranscript(storeRoot, segment.sessionId)));
  let found = false;
  let cut: number | null = null;
  let end = 0;
  for (const [index, segment] of lineage.entries()) {
    for (const step of transcripts[index]?.steps ?? []) {
      const at = step.step_index;
      if (typeof at !== 'number' || at >= segment.endStep) continue;
      end = Math.max(end, at + 1);
      if (at === stepIndex) found = true;
      if (cut === null && found && at > stepIndex && step.type === 'USER_INPUT') cut = at;
    }
  }
  if (!found) return null;
  const forkEnd = cut ?? end;
  const kept: AntigravityInheritedHistory[] = [];
  let start = 0;
  for (const segment of lineage) {
    if (start >= forkEnd) break;
    kept.push({ endStep: Math.min(segment.endStep, forkEnd), sessionId: segment.sessionId });
    start = segment.endStep;
  }
  return kept;
}

export async function readAntigravityHistoryRevision(storeRoot: string, sessionId: string): Promise<string | null> {
  for (const transcriptPath of resolveAntigravityTranscriptPaths(storeRoot, sessionId)) {
    const revision = await readFileRevision(transcriptPath);
    if (revision) return revision;
  }
  return null;
}

/**
 * Builds chat messages from transcript steps. Parallel tool calls in one planner step are
 * followed by their result steps in call order; agy records no tool-call ids.
 */
export function parseAntigravityTranscript(
  steps: readonly TranscriptStep[],
  sessionId: string,
  argumentsEncoded = false,
  pathMapper?: ExecutionPathMapper,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let turn: TurnBuilder | null = null;

  const abortPendingTools = (): void => {
    for (const pending of (turn)?.pending.splice(0) ?? []) {
      pending.call.status = 'error';
      pending.call.result = ABORTED_TOOL_RESULT;
    }
  };

  const finishTurn = (endOfTranscript = false): void => {
    if (!turn) return;
    // Calls without a result at the end of the transcript may still be running.
    const { assistant, blocks, lastStep, requestedAt, toolCalls } = turn;
    // A final model reply, compaction, or permission denial ends the run. A stopped model call or tool is
    // recorded as CANCELED (steers wait for the running step instead); without that record, user inputs and task
    // reports can split an ongoing run, so only infer a stop at the transcript end.
    const stopped = lastStep?.status === 'CANCELED';
    const completed = !stopped && (lastStep?.type === 'CHECKPOINT'
      || (lastStep?.type === 'PLANNER_RESPONSE' && !lastStep.tool_calls?.length)
      || isPermissionDenial(lastStep));
    if (lastStep && !completed && (stopped || endOfTranscript)) assistant.isInterrupt = true;
    const lastStepAt = lastStep?.type === 'CHECKPOINT' ? 0 : parseTimestamp(lastStep?.created_at);
    if (completed && requestedAt && lastStepAt && lastStepAt >= requestedAt) {
      assistant.completedAt = lastStepAt;
      assistant.durationSeconds = Math.floor((lastStepAt - requestedAt) / 1_000);
    }
    // A reply stopped before any output still shows its interruption.
    if (assistant.content || blocks.length > 0 || toolCalls.length > 0 || stopped) {
      if (blocks.length > 0) assistant.contentBlocks = blocks;
      if (toolCalls.length > 0) assistant.toolCalls = toolCalls;
      messages.push(assistant);
    }
    turn = null;
  };

  /** agy forks after the whole turn containing a step, up to the next prompt, so any step of a reply is its fork point. */
  const startTurn = (step: TranscriptStep, stepId: string, timestamp: number, automatic: boolean): TurnBuilder => {
    finishTurn();
    const id = `${sessionId}:${stepId}:assistant`;
    turn = {
      assistant: {
        ...(typeof step.step_index === 'number' ? { assistantMessageId: antigravityStepId(step.step_index) } : {}),
        content: '',
        id,
        role: 'assistant',
        timestamp,
        turnId: id,
        ...(automatic ? { isAutomaticResponse: true } : {}),
      },
      blocks: [],
      pending: [],
      ...(automatic ? {} : { requestedAt: timestamp }),
      toolCalls: [],
    };
    return turn;
  };

  for (const step of steps) {
    const stepId = String(step.step_index ?? messages.length);
    const timestamp = parseTimestamp(step.created_at);
    if (step.type === 'USER_INPUT' || step.type === 'SYSTEM_MESSAGE' || step.type === 'PLANNER_RESPONSE') {
      abortPendingTools();
    }
    switch (step.type) {
      case 'USER_INPUT': {
        finishTurn();
        const content = extractUserRequest(step.content ?? '');
        const id = `${sessionId}:${stepId}:user`;
        const index = step.step_index;
        messages.push({
          content, id, role: 'user', timestamp,
          ...(typeof index === 'number' ? { userMessageId: encodeAntigravityPromptId(index > 0 ? antigravityStepId(index - 1) : null) } : {}),
        });
        startTurn(step, stepId, timestamp, false);
        break;
      }
      case 'SYSTEM_MESSAGE': {
        // Background task and subagent reports start a response without a user request. A notice before the
        // current turn has produced anything (agy's restart notice follows the next request) is only context, and
        // a report agy delivers at the start of a turn joins it without counting as its output.
        const current = turn as TurnBuilder | null;
        const answered = current && (current.assistant.content || current.toolCalls.length > 0
          || current.blocks.some(block => block.type !== 'task_notification'));
        const target = !current || answered ? startTurn(step, stepId, timestamp, true) : current;
        const report = SYSTEM_REPORT_PATTERN.exec(step.content ?? '');
        if (report && report[1] !== 'system' && report[2].trim()) {
          target.blocks.push({ content: report[2].trim(), type: 'task_notification' });
        }
        break;
      }
      case 'CHECKPOINT': {
        if (step.status !== 'DONE') break;
        const current: TurnBuilder = turn ?? startTurn(step, stepId, timestamp, true);
        current.blocks.push({ type: 'context_compacted' });
        current.lastStep = step;
        break;
      }
      case 'PLANNER_RESPONSE': {
        const current: TurnBuilder = turn ?? startTurn(step, stepId, timestamp, true);
        if (step.thinking) appendBlock(current.blocks, 'thinking', step.thinking);
        if (step.content) {
          appendBlock(current.blocks, 'text', step.content);
          current.assistant.content += current.assistant.content ? `\n\n${step.content}` : step.content;
        }
        for (const [index, toolCall] of (step.tool_calls ?? []).entries()) {
          const rawName = typeof toolCall.name === 'string' ? toolCall.name : 'tool';
          const rawInput = mapAntigravityArgumentPaths(decodeArguments(toolCall.args, argumentsEncoded), pathMapper);
          const call: ToolCallInfo = {
            id: `${sessionId}:${stepId}:tool:${index}`,
            input: normalizeAntigravityToolInput(rawName, rawInput),
            name: normalizeAntigravityToolName(rawName, rawInput),
            providerPayload: buildAntigravityToolProviderPayload(rawName, rawInput, undefined),
            status: 'running',
          };
          current.toolCalls.push(call);
          current.blocks.push({ toolId: call.id, type: 'tool_use' });
          current.pending.push({ call, rawInput, rawName });
        }
        break;
      }
      case 'GENERIC': {
        const pending = (turn as TurnBuilder | null)?.pending.shift();
        if (pending) completeTool(pending, step);
        break;
      }
      default:
        break;
    }
    const current = turn as TurnBuilder | null;
    // A denial cancels the rest of its batch; those records do not turn the denial into a stop.
    const deniedSibling = step.type === 'GENERIC' && step.status === 'CANCELED' && isPermissionDenial(current?.lastStep);
    if (current && (step.type === 'PLANNER_RESPONSE' || step.type === 'GENERIC') && !deniedSibling) {
      current.lastStep = step;
    }
  }
  finishTurn(true);
  return messages;
}

/** agy's id for a transcript step, as its live chunks carry it and `session/fork` accepts it. */
export function antigravityStepId(stepIndex: number): string {
  return `step-${stepIndex}`;
}

/** The transcript index of an id from `antigravityStepId`; null for any other id. */
export function parseAntigravityStepId(id: string): number | null {
  const match = /^step-(\d+)$/.exec(id);
  return match ? Number(match[1]) : null;
}

/**
 * A prompt's rewind id names the step before it, where a fork keeps everything up to the prompt (agy forks after the
 * turn containing a step), or null before the session's first prompt.
 */
export function encodeAntigravityPromptId(previousStep: string | null): string {
  return `after:${previousStep ?? 'start'}`;
}

/** The step before a prompt from `encodeAntigravityPromptId`; undefined for any other id. */
export function parseAntigravityPromptId(id: string): { readonly previousStep: string | null } | undefined {
  if (id === 'after:start') return { previousStep: null };
  const step = id.startsWith('after:') ? id.slice('after:'.length) : '';
  return parseAntigravityStepId(step) === null ? undefined : { previousStep: step };
}

/**
 * The step a fork of the session's lineage would end at now, as a fork point: its last recorded step, or where an
 * unprompted fork's inheritance ends. Null when no transcript records one.
 */
export async function readAntigravityLatestStep(
  storeRoot: string,
  sessionId: string,
  inherited: readonly AntigravityInheritedHistory[],
): Promise<string | null> {
  const transcript = await readAntigravityTranscript(storeRoot, sessionId);
  let end = inherited.at(-1)?.endStep ?? 0;
  for (const step of transcript?.steps ?? []) {
    if (typeof step.step_index === 'number') end = Math.max(end, step.step_index + 1);
  }
  return end > 0 ? antigravityStepId(end - 1) : null;
}

function isPermissionDenial(step: TranscriptStep | undefined): boolean {
  return step?.type === 'GENERIC' && step.status === 'ERROR'
    && /\bpermission check failed\b/.test(step.error ?? step.content ?? '');
}

function completeTool(pending: PendingTool, step: TranscriptStep): void {
  const { call, rawName } = pending;
  const text = (step.status === 'ERROR' ? step.error ?? step.content : step.content) ?? '';
  const body = stripAntigravityResultHeader(text).replace(BACKGROUND_INSTRUCTIONS_PATTERN, '');
  const result = normalizeAntigravityToolResult(rawName, body, { output: body });
  if (result.content) call.result = result.content;
  if (rawName === 'ask_question') {
    const answers = decodeQuestionAnswers(pending.rawInput, body);
    if (answers) call.resolvedAnswers = answers;
  }
  // A RUNNING command, workflow or timer step is one agy moved to the background; the step keeps that status after
  // the task ends, and its outcome arrives as a later task report.
  const running = step.status === 'RUNNING' && rawName !== 'run_command' && !BACKGROUND_LAUNCH_PATTERN.test(body);
  const failed = step.status === 'ERROR' || step.status === 'CANCELED' || result.isError;
  call.status = failed ? 'error' : running ? 'running' : 'completed';
  if (call.name === 'Read') call.resultFormat = 'plain';
  if (call.status === 'completed' && isWriteEditTool(call.name)) {
    const diffData = resolveToolDiffData(undefined, call);
    if (diffData) call.diffData = diffData;
  }
}

/**
 * agy records answers as `A<n>: <text>` lines, numbered by question; a multiline answer continues until the next
 * answer line. Unanswered questions have no line.
 */
function decodeQuestionAnswers(input: Record<string, unknown>, result: string): AskUserAnswers | undefined {
  const questions = Array.isArray(input.questions) ? input.questions as unknown[] : [];
  const answers: Record<string, string> = {};
  let current: string | null = null;
  for (const line of result.split('\n')) {
    const match = QUESTION_ANSWER_PATTERN.exec(line);
    if (!match) {
      if (current !== null) answers[current] += `\n${line}`;
      continue;
    }
    const question = questions[Number(match[1]) - 1];
    const text = question && typeof question === 'object' ? (question as { question?: unknown }).question : undefined;
    current = typeof text === 'string' && text ? text : null;
    if (current !== null) answers[current] = match[2];
  }
  return Object.keys(answers).length > 0 ? answers : undefined;
}

/**
 * agy stores uploads in the session's `.user_uploaded` directory and references them from the user step. Only
 * files there are read; a missing or unsupported file is left out.
 */
async function attachUploadedImages(
  messages: ChatMessage[],
  steps: readonly TranscriptStep[],
  storeRoot: string,
  sessionId: string,
  pathMapper?: ExecutionPathMapper,
): Promise<void> {
  const paths = antigravityStorePaths(storeRoot);
  const uploads = paths.join(storeRoot, 'brain', sessionId, '.user_uploaded') + paths.sep;
  // agy can record a step index twice; a repeated id names its first message.
  const messagesById = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (!messagesById.has(message.id)) messagesById.set(message.id, message);
  }
  for (const step of steps) {
    if (step.type !== 'USER_INPUT' || !Array.isArray(step.media)) continue;
    const message = messagesById.get(`${sessionId}:${String(step.step_index)}:user`);
    if (!message) continue;
    const images: ImageAttachment[] = [];
    for (const [index, media] of step.media.entries()) {
      const mediaType = normalizeImageMediaType(media?.mime_type);
      if (!mediaType || typeof media.uri !== 'string') continue;
      const file = resolveUploadPath(media.uri, paths, pathMapper);
      if (!file?.startsWith(uploads)) continue;
      let data: Buffer;
      try {
        data = await fs.readFile(file);
      } catch {
        continue;
      }
      images.push({
        data: data.toString('base64'),
        id: `${sessionId}:${String(step.step_index)}:image:${index}`,
        mediaType,
        name: paths.basename(file),
        size: data.length,
        source: 'file',
      });
    }
    if (images.length > 0) message.images = images;
  }
}

/** The host path of an upload agy recorded: a WSL agy records Linux paths, read through the distro's share. */
function resolveUploadPath(uri: string, paths: typeof path.posix, pathMapper?: ExecutionPathMapper): string | null {
  try {
    if (pathMapper?.target.method !== 'wsl') return paths.resolve(uri.startsWith('file:') ? fileURLToPath(uri) : uri);
    const linuxPath = uri.startsWith('file:') ? readLinuxFileURLPath(uri) : uri;
    // Windows reads a backslash in a Linux name as a separator, so such a name has no faithful host path.
    if (!path.posix.isAbsolute(linuxPath) || linuxPath.includes('\\')) return null;
    const hostPath = pathMapper.toHostPath(path.posix.resolve(linuxPath));
    return hostPath ? paths.resolve(hostPath) : null;
  } catch {
    return null;
  }
}

/** A local file URL's POSIX path, decoded independently of the host's path rules; throws for a remote host. */
function readLinuxFileURLPath(uri: string): string {
  const url = new URL(uri);
  if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost')) throw new Error('Not a local file URL');
  return decodeURIComponent(url.pathname);
}

function extractUserRequest(content: string): string {
  return content.match(USER_REQUEST_PATTERN)?.[1] ?? content;
}

function decodeArguments(args: unknown, encoded: boolean): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  if (!encoded) return { ...(args as Record<string, unknown>) };
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (typeof value !== 'string') return [key, value];
    try {
      return [key, JSON.parse(value) as unknown];
    } catch {
      return [key, value];
    }
  }));
}

function appendBlock(blocks: ContentBlock[], type: 'text' | 'thinking', content: string): void {
  const previous = blocks[blocks.length - 1];
  if (previous?.type === type) previous.content += `\n\n${content}`;
  else blocks.push({ content, type });
}

function parseTimestamp(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}
