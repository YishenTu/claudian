import { asRecord, nonBlankStringOrNull } from '@/utils/plainData';

import type { TodoItem } from '../../../core/tools/todo';
import { TOOL_TODO_WRITE } from '../../../core/tools/toolNames';
import type { ToolProviderPayload } from '../../../core/types';

const CLAUDE_TASK_TOOL_NAMES = [
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
] as const;

type ClaudeTaskToolName = typeof CLAUDE_TASK_TOOL_NAMES[number];
type TaskStatus = TodoItem['status'];

interface StoredTask extends TodoItem {
  id?: string;
}

interface PendingUpdate {
  readonly taskId: string;
  before: StoredTask | undefined;
  readonly after: StoredTask | undefined;
}

type PendingTaskCall = { readonly rawInput: Record<string, unknown> } & (
  | { readonly rawName: 'TaskCreate'; readonly taskKey: string }
  | { readonly rawName: 'TaskUpdate'; readonly update: PendingUpdate | null }
  | { readonly rawName: 'TaskGet' | 'TaskList' }
);

export interface NormalizedClaudeTaskToolCall {
  name: typeof TOOL_TODO_WRITE;
  input: {
    todos: Array<TodoItem & { id?: string }>;
  };
  providerPayload: ToolProviderPayload;
}

export interface ClaudeTaskToolResultOptions {
  fallbackContent?: string;
  isError?: boolean;
}

/**
 * Reduces the incremental task tools recorded in Claude Code transcripts into the full-list
 * TodoWrite snapshots consumed by the provider-neutral chat UI. Live sessions disallow these
 * tools (`DISABLED_BUILTIN_TASK_TOOLS`), so only history replay uses this.
 */
export class ClaudeTaskToolNormalizer {
  private readonly pendingCalls = new Map<string, PendingTaskCall>();
  private readonly tasks = new Map<string, StoredTask>();

  normalizeToolUse(
    toolCallId: string,
    rawName: string,
    rawInput: Record<string, unknown>,
  ): NormalizedClaudeTaskToolCall | null {
    if (!isClaudeTaskToolName(rawName)) return null;

    const input = { ...rawInput };
    let call: PendingTaskCall;
    switch (rawName) {
      case 'TaskCreate': {
        const taskKey = `pending:${toolCallId}`;
        this.#applyCreate(taskKey, input);
        call = { rawName, rawInput: input, taskKey };
        break;
      }
      case 'TaskUpdate': {
        const previous = this.pendingCalls.get(toolCallId);
        const update = this.#applyUpdate(previous?.rawName === rawName ? previous.update : null, input);
        call = { rawName, rawInput: input, update };
        break;
      }
      case 'TaskGet':
      case 'TaskList':
        call = { rawName, rawInput: input };
        break;
    }

    this.pendingCalls.set(toolCallId, call);
    return this.#buildNormalizedCall(call);
  }

  normalizeToolResult(
    toolCallId: string,
    rawOutput: unknown,
    options: ClaudeTaskToolResultOptions = {},
  ): NormalizedClaudeTaskToolCall | null {
    const call = this.pendingCalls.get(toolCallId);
    if (!call) return null;
    this.pendingCalls.delete(toolCallId);

    const effectiveOutput = rawOutput ?? options.fallbackContent;
    const outputRecord = asRecord(effectiveOutput);
    const failed = options.isError === true || outputRecord?.success === false;

    switch (call.rawName) {
      case 'TaskCreate':
        if (failed) {
          this.tasks.delete(call.taskKey);
        } else {
          this.#bindCreatedTask(call.taskKey, effectiveOutput, options.fallbackContent);
        }
        break;
      case 'TaskUpdate':
        if (failed) {
          this.#restoreUpdate(call.update);
        } else {
          this.#applyAuthoritativeUpdate(call.update, call.rawInput, outputRecord);
        }
        break;
      case 'TaskList':
        if (!failed) this.#applyTaskList(outputRecord);
        break;
      case 'TaskGet':
        if (!failed) this.#applyTaskGet(call.rawInput, outputRecord);
        break;
    }

    return this.#buildNormalizedCall(call, effectiveOutput);
  }

  #applyCreate(taskKey: string, input: Record<string, unknown>): void {
    const subject = nonBlankStringOrNull(input.subject);
    if (!subject) return;

    const current = this.tasks.get(taskKey);
    this.tasks.set(taskKey, {
      ...(current?.id ? { id: current.id } : {}),
      content: subject,
      activeForm: nonBlankStringOrNull(input.activeForm) ?? subject,
      status: current?.status ?? 'pending',
    });
  }

  #applyUpdate(previous: PendingUpdate | null, input: Record<string, unknown>): PendingUpdate | null {
    const taskId = nonBlankStringOrNull(input.taskId);
    if (!taskId) return previous;

    const before = previous?.taskId === taskId ? previous.before : this.tasks.get(taskId);
    const status = readTaskUpdateStatus(input.status);
    if (!before || status === 'deleted') {
      if (before) this.tasks.delete(taskId);
      return { taskId, before, after: undefined };
    }

    const subject = nonBlankStringOrNull(input.subject);
    const activeForm = nonBlankStringOrNull(input.activeForm);
    const updated = {
      ...before,
      ...(subject ? { content: subject } : {}),
      ...(activeForm ? { activeForm } : {}),
      ...(status ? { status } : {}),
    };
    this.tasks.set(taskId, updated);
    return { taskId, before, after: updated };
  }

  #bindCreatedTask(
    taskKey: string,
    output: unknown,
    fallbackContent?: string,
  ): void {
    const taskRecord = asRecord(asRecord(output)?.task);
    const taskId = nonBlankStringOrNull(taskRecord?.id)
      ?? extractCreatedTaskId(fallbackContent)
      ?? extractCreatedTaskId(typeof output === 'string' ? output : undefined);
    if (!taskId) return;

    const pendingTask = this.tasks.get(taskKey);
    if (!pendingTask) return;

    const subject = nonBlankStringOrNull(taskRecord?.subject);
    const createdTask: StoredTask = {
      ...pendingTask,
      id: taskId,
      ...(subject ? { content: subject } : {}),
    };
    this.#replaceTaskKey(taskKey, taskId, createdTask);
  }

  #restoreUpdate(update: PendingUpdate | null): void {
    if (!update || this.tasks.get(update.taskId) !== update.after) return;
    if (update.before) {
      this.tasks.set(update.taskId, update.before);
    } else {
      this.tasks.delete(update.taskId);
    }
  }

  #applyAuthoritativeUpdate(
    update: PendingUpdate | null,
    input: Record<string, unknown>,
    output: Record<string, unknown> | null,
  ): void {
    const taskId = nonBlankStringOrNull(output?.taskId) ?? update?.taskId;
    if (!taskId) return;

    const statusChange = asRecord(output?.statusChange);
    const status = readTaskUpdateStatus(statusChange?.to);
    if (status === 'deleted' || (status === null && output?.success === true && input.status === 'deleted')) {
      this.tasks.delete(taskId);
      this.#rebasePendingUpdates(taskId);
    } else if (status) {
      const task = this.tasks.get(taskId);
      if (task) this.tasks.set(taskId, { ...task, status });
    }
  }

  #applyTaskList(output: Record<string, unknown> | null): void {
    if (!Array.isArray(output?.tasks)) return;

    const nextTasks = new Map<string, StoredTask>();
    for (const value of output.tasks) {
      const record = asRecord(value);
      const taskId = nonBlankStringOrNull(record?.id);
      const subject = nonBlankStringOrNull(record?.subject);
      const status = readTaskStatus(record?.status);
      if (!taskId || !subject || !status) continue;

      const current = this.tasks.get(taskId);
      nextTasks.set(taskId, {
        id: taskId,
        content: subject,
        activeForm: current?.activeForm ?? subject,
        status,
      });
    }

    this.tasks.clear();
    for (const [taskId, task] of nextTasks) this.tasks.set(taskId, task);
    this.#rebasePendingUpdates();
  }

  #applyTaskGet(
    input: Record<string, unknown>,
    output: Record<string, unknown> | null,
  ): void {
    if (!output || !Object.prototype.hasOwnProperty.call(output, 'task')) return;

    const requestedTaskId = nonBlankStringOrNull(input.taskId);
    if (output.task === null) {
      if (requestedTaskId) {
        this.tasks.delete(requestedTaskId);
        this.#rebasePendingUpdates(requestedTaskId);
      }
      return;
    }

    const taskRecord = asRecord(output.task);
    const taskId = nonBlankStringOrNull(taskRecord?.id) ?? requestedTaskId;
    const subject = nonBlankStringOrNull(taskRecord?.subject);
    const status = readTaskStatus(taskRecord?.status);
    if (!taskId || !subject || !status) return;

    const current = this.tasks.get(taskId);
    this.tasks.set(taskId, {
      id: taskId,
      content: subject,
      activeForm: current?.activeForm ?? subject,
      status,
    });
    this.#rebasePendingUpdates(taskId);
  }

  /** A native read supersedes rollback snapshots, including a confirmed missing task. */
  #rebasePendingUpdates(taskId?: string): void {
    for (const call of this.pendingCalls.values()) {
      if (call.rawName !== 'TaskUpdate' || !call.update) continue;
      if (taskId === undefined || call.update.taskId === taskId) {
        call.update.before = this.tasks.get(call.update.taskId);
      }
    }
  }

  #replaceTaskKey(oldKey: string, newKey: string, task: StoredTask): void {
    const entries = [...this.tasks.entries()];
    this.tasks.clear();
    for (const [key, value] of entries) {
      this.tasks.set(key === oldKey ? newKey : key, key === oldKey ? task : value);
    }
  }

  #buildNormalizedCall(
    call: PendingTaskCall,
    rawOutput?: unknown,
  ): NormalizedClaudeTaskToolCall {
    const hasRawOutput = rawOutput !== undefined;
    return {
      name: TOOL_TODO_WRITE,
      input: {
        todos: [...this.tasks.values()].map(task => ({ ...task })),
      },
      providerPayload: {
        rawName: call.rawName,
        rawInput: { ...call.rawInput },
        ...(hasRawOutput ? { rawOutput } : {}),
      },
    };
  }
}

function isClaudeTaskToolName(name: string): name is ClaudeTaskToolName {
  return (CLAUDE_TASK_TOOL_NAMES as readonly string[]).includes(name);
}

function readTaskStatus(value: unknown): TaskStatus | null {
  return value === 'pending' || value === 'in_progress' || value === 'completed'
    ? value
    : null;
}

function readTaskUpdateStatus(value: unknown): TaskStatus | 'deleted' | null {
  return value === 'deleted' ? value : readTaskStatus(value);
}

function extractCreatedTaskId(content: string | undefined): string | null {
  return content?.match(/Task #([^\s]+) created successfully/i)?.[1] ?? null;
}
