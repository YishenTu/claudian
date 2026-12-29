import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeImageMediaType } from '@/core/execution/imageAttachment';
import { sessionMessageSender } from '@/core/messaging/sessionMessageEnvelope';
import type { ExecutionPathMapper } from '@/core/process/execution-target/types';
import { resolveToolDiffData } from '@/core/tools/toolDiff';
import { isWriteEditTool } from '@/core/tools/toolNames';
import {
  type AskUserAnswers,
  type ChatMessage,
  type ContentBlock,
  type ImageAttachment,
  isTokenCount,
  type ToolCallInfo,
} from '@/core/types';
import { readFileRevision } from '@/utils/fileRevision';
import { forEachJSONLLine } from '@/utils/jsonlFile';
import { isRecord } from '@/utils/plainData';

import { mapAntigravityArgumentPaths } from '../normalization/antigravityNativePaths';
import {
  buildAntigravityToolProviderPayload,
  normalizeAntigravityToolInput,
  normalizeAntigravityToolName,
  normalizeAntigravityToolResult,
  readAntigravityHookNotice,
  stripAntigravityResultHeader,
} from '../normalization/antigravityToolNormalization';
import type { AntigravityInheritedHistory } from '../types';
import { antigravityStorePaths, resolveAntigravityTranscriptPaths } from './AntigravityHistoryPaths';
import { type AntigravitySessionSteps, antigravityTurnStats, readAntigravitySessionSteps } from './AntigravitySessionSteps';

interface TranscriptStep {
  content?: string;
  created_at?: string;
  error?: string;
  exit_code?: number;
  media?: Array<{ mime_type?: string; uri?: string }>;
  output_tokens?: number;
  source?: string;
  status?: string;
  step_index?: number;
  thinking?: string;
  tool_calls?: Array<{ args?: Record<string, unknown>; name?: string }>;
  type?: string;
}

interface PendingTool {
  readonly call: ToolCallInfo;
  readonly rawName: string;
  readonly nativeId?: string;
}

interface TurnBuilder {
  readonly assistant: ChatMessage;
  readonly blocks: ContentBlock[];
  readonly toolCalls: ToolCallInfo[];
  /** Automatic responses have no user request to measure from. */
  readonly request?: TranscriptStep;
  outputTokens: number | undefined;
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
  // A fork cuts the parent's steps, but neither a rewritten launch row nor a child's transcript has that cut.
  const inherited = endStep !== undefined;
  const native = readHistorySteps(storeRoot, sessionId, steps, inherited);
  const { messages, children } = parseAntigravityTranscript(steps, sessionId, transcript.argumentsEncoded, pathMapper, native);
  if (!inherited) await attachReportedChildren(storeRoot, sessionId, children, pathMapper);
  await attachUploadedImages(messages, steps, storeRoot, sessionId, pathMapper);
  return messages;
}

function readHistorySteps(
  root: string, sessionId: string, steps: readonly TranscriptStep[], inherited = false,
): AntigravitySessionSteps | undefined {
  const toolSteps = new Set<number>();
  for (const step of steps) {
    if (step.step_index === undefined) continue;
    if (step.tool_calls?.length || (!inherited && step.status === 'RUNNING')) toolSteps.add(step.step_index);
  }
  return readAntigravitySessionSteps(root, sessionId, steps[0]?.step_index, steps.at(-1)?.step_index, toolSteps);
}

type ChildLaunch =
  | { phase: 'launched'; call: ToolCallInfo }
  | { phase: 'reported'; call: ToolCallInfo; result: string };

/** Verify the child's originating message once, using the latest report from that child. */
async function attachReportedChildren(
  root: string, sessionId: string, children: ReadonlyMap<string, ChildLaunch>, pathMapper?: ExecutionPathMapper,
): Promise<void> {
  for (const [childId, launch] of children) {
    if (launch.phase !== 'reported') continue;
    const { call, result } = launch;
    const child = await readAntigravityTranscript(root, childId).catch(() => null);
    if (!child) continue;
    const first = child.steps[0];
    const last = child.steps.at(-1);
    if (first?.type !== 'SYSTEM_MESSAGE' || SYSTEM_REPORT_PATTERN.exec(first.content ?? '')?.[1] !== sessionId
      || last?.type !== 'PLANNER_RESPONSE' || last.status !== 'DONE' || last.tool_calls?.length) continue;
    const native = readHistorySteps(root, childId, child.steps);
    const { messages } = parseAntigravityTranscript(child.steps, childId, child.argumentsEncoded, pathMapper, native);
    call.subagent = {
      id: call.id, agentId: childId, status: 'completed', isExpanded: false, result,
      description: typeof call.input.target === 'string' ? call.input.target : call.name,
      prompt: typeof call.input.message === 'string' ? call.input.message : undefined,
      toolCalls: messages.flatMap(message => message.toolCalls ?? []),
    };
  }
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
 * Builds chat messages from transcript steps. SQLite identifies parallel calls and their results.
 * Transcript-only sessions pair the results in order.
 */
function parseAntigravityTranscript(
  steps: readonly TranscriptStep[],
  sessionId: string,
  argumentsEncoded: boolean,
  pathMapper: ExecutionPathMapper | undefined,
  native: AntigravitySessionSteps | undefined,
) {
  const messages: ChatMessage[] = [];
  const children = new Map<string, ChildLaunch>();
  let turn: TurnBuilder | null = null;
  const pending: PendingTool[] = [];
  const unmatched: { step: TranscriptStep; id?: string }[] = [];

  const complete = (tool: PendingTool, step: TranscriptStep, showsRewrite = false): void => {
    completeTool(tool, step, showsRewrite);
    if (tool.rawName !== 'invoke_subagent' || tool.call.status !== 'completed') return;
    const child = /^Created the following subagent:\s*\{\s*"conversationId":\s*"([\w-]+)"/.exec(stripAntigravityResultHeader(step.content ?? ''));
    if (child) children.set(child[1], { phase: 'launched', call: tool.call });
  };

  // Exact matches consume their calls first. A result without an id must not take a later result's call.
  const finishBatch = (atEnd = false): void => {
    // A remaining named result can only belong to an unnamed call. Reserve those slots before positional
    // matching. With no call ids at all, preserve transcript order even if some results have ids.
    if (pending.some(tool => tool.nativeId)) {
      unmatched.sort((a, b) => Number(b.id !== undefined) - Number(a.id !== undefined));
    }
    for (const { step, id } of unmatched) {
      if (!pending.length) break;
      const index = id ? pending.findIndex(tool => !tool.nativeId) : 0;
      if (index >= 0) complete(pending.splice(index, 1)[0], step);
    }
    unmatched.length = 0;
    // At the end of a snapshot, a call without a result can still be running.
    if (atEnd) return;
    for (const tool of pending) {
      tool.call.status = 'error';
      tool.call.result = ABORTED_TOOL_RESULT;
    }
    pending.length = 0;
  };

  const finishTurn = (endOfTranscript = false): void => {
    if (!turn) return;
    // Calls without a result at the end of the transcript may still be running.
    const { assistant, blocks, lastStep, request, toolCalls } = turn;
    // A final model reply, compaction, or permission denial ends the run. A stopped model call or tool is
    // recorded as CANCELED (steers wait for the running step instead); without that record, user inputs and task
    // reports can split an ongoing run, so only infer a stop at the transcript end.
    const stopped = lastStep?.status === 'CANCELED';
    const completed = !stopped && (lastStep?.type === 'CHECKPOINT'
      || (lastStep?.type === 'PLANNER_RESPONSE' && lastStep.status !== 'ERROR' && !lastStep.tool_calls?.length)
      || isPermissionDenial(lastStep));
    if (lastStep && !completed && (stopped || endOfTranscript)) assistant.isInterrupt = true;
    const lastStepAt = lastStep?.type === 'CHECKPOINT' ? 0 : parseTimestamp(lastStep?.created_at);
    const requestedAt = parseTimestamp(request?.created_at);
    const timing = completed && lastStep?.type === 'PLANNER_RESPONSE' && lastStep.status === 'DONE' && lastStep.step_index !== undefined
      ? native?.timings.get(lastStep.step_index) : undefined;
    if (timing && timing.promptStep === request?.step_index) {
      assistant.completedAt = timing.completedAt;
      assistant.durationSeconds = Math.floor(timing.durationMs / 1000);
      assistant.turnStats = antigravityTurnStats(turn.outputTokens, timing);
    } else if (completed && requestedAt && lastStepAt && lastStepAt >= requestedAt) {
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
      ...(automatic ? {} : { request: step }),
      outputTokens: 0,
      toolCalls: [],
    };
    return turn;
  };

  for (const step of steps) {
    const stepId = String(step.step_index ?? messages.length);
    const timestamp = parseTimestamp(step.created_at);
    if (step.type === 'USER_INPUT' || step.type === 'SYSTEM_MESSAGE' || step.type === 'PLANNER_RESPONSE') {
      finishBatch();
    }
    switch (step.type) {
      case 'USER_INPUT': {
        finishTurn();
        const content = extractUserRequest(step.content ?? '');
        const id = `${sessionId}:${stepId}:user`;
        const index = step.step_index;
        messages.push({
          ...sessionMessageSender(content), content, id, role: 'user', timestamp,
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
          const [, sender, text] = report;
          const result = text.trim();
          target.blocks.push({ content: result, type: 'task_notification' });
          const child = children.get(sender);
          if (child) children.set(sender, { phase: 'reported', call: child.call, result });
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
        // The planner count already includes reasoning. A missing call would undercount the whole turn.
        current.outputTokens = current.outputTokens !== undefined && step.status === 'DONE' && isTokenCount(step.output_tokens)
          ? current.outputTokens + step.output_tokens : undefined;
        // JSONL retains drafts that ACP replay discards. Tool calls and canceled output still belong to the turn.
        if (step.status !== 'ERROR') {
          if (step.thinking) appendBlock(current.blocks, 'thinking', step.thinking);
          if (step.content) {
            appendBlock(current.blocks, 'text', step.content);
            current.assistant.content += current.assistant.content ? `\n\n${step.content}` : step.content;
          }
        }
        const ids = step.step_index === undefined ? undefined : native?.plannerCalls.get(step.step_index);
        for (const [index, toolCall] of (step.tool_calls ?? []).entries()) {
          const nativeId = ids && ids.length === step.tool_calls?.length ? ids[index] : undefined;
          const rawName = typeof toolCall.name === 'string' ? toolCall.name : 'tool';
          const rawInput = mapAntigravityArgumentPaths(decodeArguments(toolCall.args, argumentsEncoded), pathMapper);
          const call: ToolCallInfo = {
            id: `${sessionId}:${stepId}:tool:${index}`,
            ...presentCall(rawName, rawInput),
            status: 'running',
          };
          current.toolCalls.push(call);
          current.blocks.push({ toolId: call.id, type: 'tool_use' });
          pending.push({ call, rawName, nativeId });
        }
        break;
      }
      case 'GENERIC': {
        if (!pending.length) break;
        const result = step.step_index === undefined ? undefined : native?.resultCalls.get(step.step_index);
        const index = result ? pending.findIndex(tool => tool.nativeId === result.id) : -1;
        if (!result || index < 0) {
          unmatched.push({ step, id: result?.id });
          break;
        }
        const [tool] = pending.splice(index, 1);
        const rewritten = parseArguments(result.rewrittenArguments);
        if (rewritten) Object.assign(tool.call, presentCall(tool.rawName, mapAntigravityArgumentPaths(rewritten, pathMapper)));
        const output = result.background?.name === tool.rawName && result.background.output;
        complete(tool, output ? { ...step, content: output, status: 'DONE' } : step, Boolean(rewritten));
        break;
      }
      default:
        break;
    }
    const current = turn as TurnBuilder | null;
    // A denial ends the reply and cancels what is left of its batch. The batch runs in parallel, so its other results,
    // canceled or finished, can be recorded on either side of the denial.
    const deniedSibling = step.type === 'GENERIC' && isPermissionDenial(current?.lastStep);
    if (current && (step.type === 'PLANNER_RESPONSE' || step.type === 'GENERIC') && !deniedSibling) {
      current.lastStep = step;
    }
  }
  finishBatch(true);
  finishTurn(true);
  return { messages, children };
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

function presentCall(rawName: string, rawInput: Record<string, unknown>): Pick<ToolCallInfo, 'input' | 'name' | 'providerPayload'> {
  return {
    input: normalizeAntigravityToolInput(rawName, rawInput),
    name: normalizeAntigravityToolName(rawName, rawInput),
    providerPayload: buildAntigravityToolProviderPayload(rawName, rawInput, undefined),
  };
}

/** `showsRewrite`: the call already presents the arguments a hook gave it, so the result needs no notice of the change. */
function completeTool({ call, rawName }: PendingTool, step: TranscriptStep, showsRewrite: boolean): void {
  const text = (step.status === 'ERROR' ? step.error ?? step.content : step.content) ?? '';
  const body = stripAntigravityResultHeader(text).replace(BACKGROUND_INSTRUCTIONS_PATTERN, '');
  const result = normalizeAntigravityToolResult(rawName, body, { exit_code: step.exit_code, output: body });
  const content = [showsRewrite ? undefined : readAntigravityHookNotice(text), result.content].filter(Boolean).join('\n\n');
  if (content) call.result = content;
  if (rawName === 'ask_question') {
    const answers = decodeQuestionAnswers(call.input, body);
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

function parseArguments(json: string | undefined): Record<string, unknown> | undefined {
  if (!json) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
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
