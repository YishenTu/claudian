import type { ProviderBackgroundOutputEvent, WithoutEventScope } from '@/core/execution/ProviderExecutionEvent';
import { normalizeResolvedAnswers } from '@/core/tools/toolInput';
import * as ToolNames from '@/core/tools/toolNames';
import type { AskUserAnswers, DiffLine, ScriptToolCallItem, ToolResultDiff, ToolResultImage } from '@/core/types';
import { isRecord } from '@/utils/plainData';

import { encodeDeepSeekModelId } from '../models';

export type DeepSeekOutputEvent = WithoutEventScope<ProviderBackgroundOutputEvent>;

export class DeepSeekReplayError extends Error {
  constructor() {
    super('DeepSeek output changed during recovery. Reload Claudian or Obsidian, then reopen this conversation to load the native transcript.');
    this.name = 'DeepSeekReplayError';
  }
}

interface Block { kind: 'text' | 'reasoning'; text: string }
/** A tool call as presented to Claudian: mapped name and normalized input. */
export interface DeepSeekToolCall { readonly name: string; readonly input: Record<string, unknown> }
interface Attempt {
  id: string;
  nextIndex: number;
  revision: number;
  readonly blocks: Map<number, Block>;
  settled: boolean;
}

/** Append-only rendering of one native turn; admission and event scopes belong to the session. */
export class DeepSeekOutput {
  private readonly attempts = new Map<string, Attempt>();
  /** Attempts by the seq of their durable settlement, so late records reach a superseded attempt. */
  private readonly committed = new Map<number, Attempt>();
  // A replay can include a result before the corresponding tool details arrive.
  private readonly calls = new Map<string,
    | { phase: 'running'; call: DeepSeekToolCall }
    | { phase: 'completed'; call?: DeepSeekToolCall }
  >();
  private readonly scriptCalls = new Map<string, Map<string, ScriptToolCallItem>>();
  private current?: Attempt;
  private started = false;
  outputTokens = 0;
  private context: { window: number; model?: string } = { window: 0 };

  constructor(private readonly emit: (event: DeepSeekOutputEvent) => void, private readonly hostPath: (path: string) => string = path => path) {}

  frame(value: unknown): void {
    if (!isRecord(value) || typeof value.attemptId !== 'string' || typeof value.revision !== 'number') throw new Error('Malformed DeepSeek assistant stream.');
    if (value.type === 'start') {
      this.select(value.attemptId, attemptKey(value), value.revision);
      return;
    }
    const attempt = this.current;
    if (!attempt || attempt.id !== value.attemptId) throw new DeepSeekReplayError();
    if (value.revision <= attempt.revision) return;
    if (typeof value.index !== 'number' || value.index !== attempt.nextIndex) throw new DeepSeekReplayError();
    attempt.revision = value.revision;
    if (value.type === 'chunk') {
      attempt.nextIndex++;
      this.chunk(attempt, value.chunk);
    } else if (value.type === 'end' && isRecord(value.outcome)) {
      if (value.outcome.kind === 'abandoned' && attempt.blocks.size > 0) throw new DeepSeekReplayError();
      if (typeof value.outcome.seq === 'number') this.committed.set(value.outcome.seq, attempt);
      attempt.settled = true;
    } else throw new Error('Malformed DeepSeek assistant frame.');
  }

  baseline(value: unknown): void {
    if (!isRecord(value)) return;
    const active = value.activeAttempt;
    if (!isRecord(active)) {
      if (this.current && !this.current.settled && this.current.blocks.size > 0) throw new DeepSeekReplayError();
      return;
    }
    if (typeof active.attemptId !== 'string' || typeof value.revision !== 'number'
      || typeof active.nextIndex !== 'number' || !Array.isArray(active.stream)) throw new Error('Malformed DeepSeek assistant baseline.');
    const attempt = this.select(active.attemptId, attemptKey(active), value.revision);
    const blocks = compactBlocks(active.stream);
    this.reconcileBlocks(attempt, blocks);
    attempt.nextIndex = active.nextIndex;
    attempt.revision = value.revision;
  }

  record(value: unknown): void {
    if (!isRecord(value) || typeof value.seq !== 'number' || typeof value.type !== 'string' || !isRecord(value.data)) {
      throw new Error('Malformed DeepSeek durable event.');
    }
    if (value.surfaceOp !== undefined && value.surfaceOp !== 'append') return;
    const data = value.data;
    if (value.type === 'request/context') {
      this.context = {
        window: typeof data.contextWindow === 'number' && Number.isFinite(data.contextWindow) ? Math.max(0, data.contextWindow) : 0,
        model: typeof data.provider === 'string' && typeof data.model === 'string' ? encodeDeepSeekModelId(data.provider, data.model) : undefined,
      };
    } else if (value.type === 'assistant/message' || value.type === 'assistant/attempt') {
      const key = attemptKey(data);
      const active = this.attempts.get(key);
      const attempt = this.committed.get(value.seq) ?? (active && !active.settled ? active : this.select(`durable:${value.seq}`, key, 0));
      const content = isRecord(data.message) && Array.isArray(data.message.content) ? data.message.content : undefined;
      const blocks = content ? contentBlocks(content) : compactBlocks(Array.isArray(data.stream) ? data.stream : []);
      this.reconcileBlocks(attempt, blocks);
      attempt.settled = true;
      this.committed.set(value.seq, attempt);
      this.usage(data.usage);
    } else if (value.type === 'tool/call') {
      this.toolStart(data.callId, data.name, data.arguments);
    } else if (value.type === 'tool/result' && isRecord(data.message)) {
      this.toolEnd(data.message.toolCallId, data.message.content, data.message.isError, data.meta);
    } else if (value.type === 'tool/ptc-dispatch-start' || value.type === 'tool/ptc-dispatch') {
      this.scriptDispatch(data, value.type === 'tool/ptc-dispatch');
    } else if (value.type === 'compaction/end' && data.error === undefined) {
      this.emit({ type: 'context_compacted' });
    }
  }

  /** Details of a tool call observed in this turn, including code-mode dispatches. */
  call(id: string): DeepSeekToolCall | undefined {
    const call = this.calls.get(id)?.call;
    if (call) return call;
    for (const calls of this.scriptCalls.values()) {
      const nested = calls.get(id);
      if (nested) return { name: nested.name, input: nested.input ?? {} };
    }
    return undefined;
  }

  private select(id: string, key: string, revision: number): Attempt {
    let attempt = this.attempts.get(key);
    if (attempt && attempt.id !== id) {
      // Native retries a failed request as a fresh attempt at the same step; settled output stays and the retry appends.
      if (attempt.blocks.size > 0 && !attempt.settled) throw new DeepSeekReplayError();
      attempt = undefined;
    }
    if (!attempt) {
      attempt = { id, nextIndex: 0, revision, blocks: new Map(), settled: false };
      this.attempts.set(key, attempt);
    }
    this.current = attempt;
    return attempt;
  }

  private chunk(attempt: Attempt, value: unknown): void {
    if (!isRecord(value)) throw new Error('Malformed DeepSeek assistant chunk.');
    if (value.type === 'text-delta' || value.type === 'reasoning-delta') {
      if (typeof value.index !== 'number' || typeof value.text !== 'string') throw new Error('Malformed DeepSeek text chunk.');
      const kind = value.type === 'text-delta' ? 'text' : 'reasoning';
      const previous = attempt.blocks.get(value.index);
      if (previous && previous.kind !== kind) throw new DeepSeekReplayError();
      this.block(attempt, value.index, { kind, text: (previous?.text ?? '') + value.text });
    } else if (value.type === 'block-end' && typeof value.index === 'number' && isRecord(value.block)) {
      const block = decodeBlock(value.block);
      if (block) this.block(attempt, value.index, block);
    }
    // Tool arguments are not executable until the durable native tool/call event.
  }

  private reconcileBlocks(attempt: Attempt, blocks: Map<number, Block>): void {
    // Validate the complete prefix before emitting any suffix.
    for (const [index, previous] of attempt.blocks) {
      const next = blocks.get(index);
      if (!next) throw new DeepSeekReplayError();
      blockSuffix(previous, next);
    }
    for (const [index, block] of blocks) this.block(attempt, index, block);
  }

  private block(attempt: Attempt, index: number, block: Block): void {
    const suffix = blockSuffix(attempt.blocks.get(index), block);
    attempt.blocks.set(index, block);
    if (!suffix) return;
    this.begin();
    this.emit({ type: block.kind === 'text' ? 'text_delta' : 'thinking_delta', text: suffix });
  }

  private begin(): void {
    if (this.started) return;
    this.started = true; this.emit({ type: 'assistant_message_started' });
  }

  private toolStart(id: unknown, name: unknown, args: unknown, parent?: unknown): void {
    if (typeof id !== 'string' || typeof name !== 'string') throw new Error('Malformed DeepSeek tool call.');
    const previous = this.calls.get(id);
    if (previous?.call) return;
    const call = { name: deepseekToolName(name), input: toolInput(name, args, this.hostPath) };
    this.calls.set(id, { phase: previous?.phase ?? 'running', call });
    this.begin();
    const input = { ...call.input };
    this.emit({ type: 'tool_started', toolCallId: id, name: call.name, input,
      toolScope: { kind: 'main' }, ...(typeof parent === 'string' ? { parentToolCallId: parent } : {}),
      providerPayload: { rawName: name },
    });
  }

  private toolEnd(id: unknown, content: unknown, isError: unknown, meta?: unknown, parent?: unknown): void {
    if (typeof id !== 'string') throw new Error('Malformed DeepSeek tool result.');
    const previous = this.calls.get(id);
    if (previous?.phase === 'completed') return;
    this.calls.set(id, { phase: 'completed', call: previous?.call });
    const calls = this.scriptCalls.get(id);
    const resultImages: ToolResultImage[] = Array.isArray(content) ? content.filter(isRecord)
      .filter(block => block.type === 'image' && typeof block.data === 'string' && typeof block.mediaType === 'string')
      .map(block => ({ kind: 'data', mediaType: block.mediaType as string, data: block.data as string, alt: typeof block.name === 'string' ? block.name : undefined })) : [];
    // Native result metadata carries the read window and applied hunks behind the model-facing text.
    const name = isError === true ? undefined : previous?.call.name;
    const text = deepseekText(content);
    const presented = name === ToolNames.TOOL_READ ? readWindow(meta) : name === ToolNames.TOOL_SKILL ? skillInstructions(text) : undefined;
    const diff = name === ToolNames.TOOL_EDIT || name === ToolNames.TOOL_WRITE ? appliedDiff(meta, this.hostPath) : undefined;
    const resolvedAnswers = name === ToolNames.TOOL_ASK_USER_QUESTION ? questionAnswers(text) : undefined;
    this.emit({ type: 'tool_completed', toolCallId: id, content: presented ?? text, isError: isError === true,
      toolScope: { kind: 'main' }, ...(typeof parent === 'string' ? { parentToolCallId: parent } : {}),
      resultDetails: { resultFormat: 'plain', ...(diff ? { diff } : {}), ...(resultImages.length ? { resultImages } : {}), ...(calls ? { scriptToolCalls: [...calls.values()] } : {}), ...(resolvedAnswers ? { resolvedAnswers } : {}) },
    });
  }

  private scriptDispatch(data: Record<string, unknown>, completed: boolean): void {
    if (typeof data.rootCallId !== 'string' || typeof data.subCallId !== 'string' || typeof data.name !== 'string') throw new Error('Malformed DeepSeek code-mode dispatch.');
    // Spawn calls need ordinary tool identities so existing child cards can receive lifecycle updates.
    if (data.name === 'subagent' || data.name === 'subagent_fork') {
      this.toolStart(data.subCallId, data.name, data.arguments, data.rootCallId);
      if (completed) this.toolEnd(data.subCallId, data.content, data.isError, undefined, data.rootCallId);
      return;
    }
    const calls = this.scriptCalls.get(data.rootCallId) ?? new Map<string, ScriptToolCallItem>();
    const previous = calls.get(data.subCallId);
    if (previous && previous.status !== 'running' && !completed) return;
    calls.set(data.subCallId, { name: deepseekToolName(data.name), input: toolInput(data.name, data.arguments, this.hostPath),
      status: completed ? data.isError === true ? 'error' : 'completed' : 'running',
      ...(completed && data.isError === true ? { error: deepseekText(data.content) } : {}),
    });
    this.scriptCalls.set(data.rootCallId, calls);
    this.emit({ type: 'tool_output', toolCallId: data.rootCallId, toolScope: { kind: 'main' }, content: '', resultDetails: { scriptToolCalls: [...calls.values()] } });
  }

  private usage(value: unknown): void {
    if (!isRecord(value)) return;
    const number = (key: string): number => typeof value[key] === 'number' && Number.isFinite(value[key]) ? Math.max(0, value[key]) : 0;
    const inputTokens = number('inputTokens');
    const cacheReadInputTokens = number('cacheReadTokens');
    const cacheCreationInputTokens = number('cacheWriteTokens');
    this.outputTokens += number('outputTokens');
    const contextTokens = inputTokens + cacheReadInputTokens + cacheCreationInputTokens;
    this.emit({ type: 'usage_updated', usage: { model: this.context.model, inputTokens, cacheReadInputTokens, cacheCreationInputTokens,
      contextTokens, contextWindow: this.context.window, percentage: this.context.window > 0 ? contextTokens / this.context.window * 100 : 0,
    } });
  }
}

export function deepseekToolName(name: string): string { return Object.hasOwn(TOOL_NAMES, name) ? TOOL_NAMES[name] : name; }

export function deepseekText(content: unknown): string {
  return Array.isArray(content) ? content.flatMap(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : '';
}

function attemptKey(value: Record<string, unknown>): string {
  if (typeof value.turn !== 'number' || typeof value.step !== 'number') throw new Error('Malformed DeepSeek attempt identity.');
  return `${value.turn}:${value.step}`;
}
function decodeBlock(value: Record<string, unknown>): Block | undefined {
  return (value.type === 'text' || value.type === 'reasoning') && typeof value.text === 'string'
    ? { kind: value.type, text: value.text } : undefined;
}

function blockSuffix(previous: Block | undefined, next: Block): string {
  // Native may normalize trailing reasoning whitespace at settlement. Keep raw text in
  // the block for later deltas, but emit whitespace only once more substantive text follows.
  const text = next.kind === 'reasoning' ? next.text.trimEnd() : next.text;
  const prefix = previous ? previous.kind === 'reasoning' ? previous.text.trimEnd() : previous.text : '';
  if (previous && (previous.kind !== next.kind || !text.startsWith(prefix))) throw new DeepSeekReplayError();
  return text.slice(prefix.length);
}

function contentBlocks(content: unknown[]): Map<number, Block> {
  const blocks = new Map<number, Block>();
  content.forEach((value, index) => { if (isRecord(value)) { const block = decodeBlock(value); if (block) blocks.set(index, block); } });
  return blocks;
}

function compactBlocks(stream: unknown[]): Map<number, Block> {
  const blocks = new Map<number, Block>();
  for (const record of stream) {
    if (!isRecord(record)) throw new Error('Malformed DeepSeek compact stream.');
    if (record.type === 'text-chunks' || record.type === 'reasoning-chunks') {
      if (typeof record.index !== 'number' || !Array.isArray(record.texts) || !record.texts.every(text => typeof text === 'string')) throw new Error('Malformed DeepSeek compact text.');
      const kind = record.type === 'text-chunks' ? 'text' : 'reasoning';
      const previous = blocks.get(record.index);
      if (previous && previous.kind !== kind) throw new DeepSeekReplayError();
      blocks.set(record.index, { kind, text: (previous?.text ?? '') + record.texts.join('') });
    } else if (record.type === 'chunk' && isRecord(record.chunk) && record.chunk.type === 'block-end'
      && typeof record.chunk.index === 'number' && isRecord(record.chunk.block)) {
      const block = decodeBlock(record.chunk.block);
      if (block) blocks.set(record.chunk.index, block);
    }
  }
  return blocks;
}

function toolInput(name: string, value: unknown, hostPath: (path: string) => string): Record<string, unknown> {
  let parsed = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch { parsed = { arguments: value }; } }
  const input = isRecord(parsed) ? { ...parsed } : {};
  if (['read', 'read_image', 'write', 'edit'].includes(name) && typeof input.path === 'string') {
    input.file_path = hostPath(input.path); delete input.path;
  }
  if (['glob', 'grep'].includes(name) && typeof input.path === 'string') input.path = hostPath(input.path);
  if (name === 'apply_patch' && typeof input.input === 'string') { input.patch = input.input; delete input.input; }
  if (name === 'skill' && typeof input.name === 'string') { input.skill = input.name; delete input.name; }
  if (name === 'send_message' && typeof input.agent_id === 'string') { input.target = input.agent_id; delete input.agent_id; }
  if (name === 'ask_user_question' && Array.isArray(input.questions)) {
    input.questions = (input.questions as unknown[]).map(question => {
      if (!isRecord(question) || !('multi_select' in question)) return question;
      const { multi_select: multiSelect, ...rest } = question;
      return { ...rest, multiSelect };
    });
  }
  return input;
}

/** File text of a native read window, without the model-facing envelope and line-number gutters. */
function readWindow(meta: unknown): string | undefined {
  if (!isRecord(meta) || !Array.isArray(meta.lines)) return undefined;
  const lines = meta.lines.filter(isRecord).map(line => line.text);
  return lines.length === meta.lines.length && lines.every(text => typeof text === 'string') ? lines.join('\n') : undefined;
}

/** Instructions of a loaded native skill, without its model-facing `<skill_content>` wrapper and resource hint. */
function skillInstructions(text: string): string | undefined {
  return /^<skill_content name="[^"\n]*">\n<skill_resources>\n[\s\S]*?\n<\/skill_resources>\n\n<skill_instructions>\n([\s\S]*)\n<\/skill_instructions>\n<\/skill_content>$/.exec(text)?.[1];
}

/**
 * Answers of a native `ask_user_question` batch keyed by question ID: selected labels plus any custom text.
 * A skipped item, a pending timed call or an unparseable result stays unanswered.
 */
function questionAnswers(text: string): AskUserAnswers | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!isRecord(parsed) || !Array.isArray(parsed.answers)) return undefined;
  const answers: Record<string, string[]> = {};
  for (const answer of parsed.answers) {
    if (!isRecord(answer) || typeof answer.id !== 'string') continue;
    const selected = Array.isArray(answer.selected) ? answer.selected.filter((label): label is string => typeof label === 'string' && label.length > 0) : [];
    Object.defineProperty(answers, answer.id, {
      value: typeof answer.custom === 'string' && answer.custom ? [...selected, answer.custom] : selected,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return normalizeResolvedAnswers(answers);
}

/** Native applied hunks, each with surrounding context lines; a created file has none. */
function appliedDiff(meta: unknown, hostPath: (path: string) => string): ToolResultDiff | undefined {
  if (!isRecord(meta) || !Array.isArray(meta.diffs)) return undefined;
  const hunks = meta.diffs.filter(isRecord);
  if (hunks.length === 0 || hunks.length !== meta.diffs.length) return undefined;
  const diffLines: DiffLine[] = [];
  for (const hunk of hunks) {
    if (typeof hunk.newText !== 'string' || (hunk.oldText !== null && typeof hunk.oldText !== 'string')) return undefined;
    const before = hunk.oldText === null ? [] : hunk.oldText.split('\n');
    const after = hunk.newText ? hunk.newText.split('\n') : [];
    let prefix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
    let suffix = 0;
    while (suffix < before.length - prefix && suffix < after.length - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;
    diffLines.push(
      ...before.slice(0, prefix).map((text): DiffLine => ({ type: 'equal', text })),
      ...before.slice(prefix, before.length - suffix).map((text): DiffLine => ({ type: 'delete', text })),
      ...after.slice(prefix, after.length - suffix).map((text): DiffLine => ({ type: 'insert', text })),
      ...after.slice(after.length - suffix).map((text): DiffLine => ({ type: 'equal', text })),
    );
  }
  const filePath = typeof hunks[0].path === 'string' ? hostPath(hunks[0].path) : undefined;
  return { ...(filePath ? { filePath } : {}), diffLines, stats: {
    added: diffLines.filter(line => line.type === 'insert').length, removed: diffLines.filter(line => line.type === 'delete').length,
  } };
}

const TOOL_NAMES: Readonly<Record<string, string>> = {
  read: ToolNames.TOOL_READ, read_image: ToolNames.TOOL_READ, write: ToolNames.TOOL_WRITE, edit: ToolNames.TOOL_EDIT,
  apply_patch: ToolNames.TOOL_APPLY_PATCH, glob: ToolNames.TOOL_GLOB, grep: ToolNames.TOOL_GREP, bash: ToolNames.TOOL_BASH, pwsh: ToolNames.TOOL_BASH, run_code: ToolNames.TOOL_EXEC,
  job_output: ToolNames.TOOL_BASH_OUTPUT, job_kill: ToolNames.TOOL_KILL_SHELL, skill: ToolNames.TOOL_SKILL,
  ask_user_question: ToolNames.TOOL_ASK_USER_QUESTION, web_search: ToolNames.TOOL_WEB_SEARCH, web_fetch: ToolNames.TOOL_WEB_FETCH,
  subagent: ToolNames.TOOL_SPAWN_AGENT, subagent_fork: ToolNames.TOOL_SPAWN_AGENT,
};
