import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import type { ProviderBackgroundTask, ProviderBackgroundTaskKind } from '@/core/execution';

import { parseClaudeTaskNotification } from '../normalization/claudeTaskNotification';

/**
 * One native task as this process reported it. The fields come from independent messages in no
 * guaranteed order and have deliberately different lifetimes, so they are independent optionals
 * rather than one lifecycle: `backgrounded` lives from task_started until its task_notification,
 * `live` while the latest level lists the task, and `toolCallId` as long as either needs it.
 */
interface ClaudeTaskRecord {
  /** From task_started/task_updated; decides whether a completion belongs to the transcript. */
  backgrounded?: boolean;
  toolCallId?: string;
  /** Native session that started the task; set with `backgrounded`, which a resumable session id may not be. */
  sessionId?: string;
  live?: Omit<ProviderBackgroundTask, 'id' | 'toolCallId' | 'agentId'>;
}

/** Bridges completion edges to transcript boundaries, including SDK turns without user echoes. */
export class ClaudeTaskNotificationQueue {
  private readonly tasks = new Map<string, ClaudeTaskRecord>();
  private readonly pending = new Map<string, { content: string }>();
  private turnNotifications = new Map<string, { content: string }>();

  /** Returns whether the live background task projection changed. */
  observe(message: SDKMessage): boolean {
    if (message.type !== 'system') return false;
    if (message.subtype === 'init') {
      // The synthetic prompt has been selected before init. Completions that
      // arrive during API latency belong to a later consumption boundary.
      this.turnNotifications = new Map(this.pending);
      return false;
    }
    const before = this.#projectionKey();
    if (message.subtype === 'task_started') {
      const record = this.#record(message.task_id);
      if (message.is_backgrounded !== undefined) record.backgrounded = message.is_backgrounded;
      if (message.tool_use_id) record.toolCallId = message.tool_use_id;
      record.sessionId = message.session_id;
    } else if (message.subtype === 'task_updated' && message.patch.is_backgrounded !== undefined) {
      this.#record(message.task_id).backgrounded = message.patch.is_backgrounded;
    } else if (message.subtype === 'background_tasks_changed') {
      // A level signal: replacing the set keeps a missed task_notification from leaving a task running.
      const now = Date.now();
      const level = new Map(message.tasks.filter(task => !task.ambient).map(task => [task.task_id, task]));
      for (const [id, record] of this.tasks) {
        if (level.has(id) || !record.live) continue;
        // A task that left the level stopped running; its completion routing waits for its notification.
        delete record.live;
        if (record.backgrounded === undefined) this.tasks.delete(id);
      }
      for (const [id, task] of level) {
        const record = this.#record(id);
        record.live = {
          kind: getBackgroundTaskKind(task.task_type),
          description: task.description,
          ...(task.subagent_type ? { agentType: task.subagent_type } : {}),
          ...(task.parent_task_id ? { parentId: task.parent_task_id } : {}),
          since: record.live?.since ?? now,
        };
      }
    } else {
      return false;
    }
    return this.#projectionKey() !== before;
  }

  /** The CLI process runs a non-ambient background task (shell, monitor or agent). */
  hasLiveBackgroundTask(): boolean {
    for (const record of this.tasks.values()) if (record.live) return true;
    return false;
  }

  getLiveBackgroundTasks(): readonly ProviderBackgroundTask[] {
    const live: ProviderBackgroundTask[] = [];
    for (const [id, record] of this.tasks) {
      if (!record.live) continue;
      // An agent's task id is the agent id its spawn result reports.
      // Only an agent row joins its transcript card, so only it carries the card's id.
      live.push({ id, ...record.live,
        ...(record.live.kind === 'agent' ? { agentId: id, ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}) } : {}) });
    }
    return live;
  }

  /** Background agents still running, without the notification that would end their cards. */
  getRunningBackgroundAgents(): readonly { taskId: string; sessionId: string; toolCallId?: string }[] {
    const agents: { taskId: string; sessionId: string; toolCallId?: string }[] = [];
    for (const [taskId, record] of this.tasks) {
      if (record.live?.kind !== 'agent' || record.backgrounded !== true || !record.sessionId) continue;
      agents.push({ taskId, sessionId: record.sessionId, ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}) });
    }
    return agents;
  }

  complete(message: SDKMessage, content: string | undefined): void {
    if (message.type !== 'system' || message.subtype !== 'task_notification') return;
    const record = this.tasks.get(message.task_id);
    const foreground = record?.backgrounded === false;
    if (record) {
      delete record.backgrounded;
      // A finishing task leaves the level after its notification; until then it still runs.
      if (!record.live) this.tasks.delete(message.task_id);
    }
    if (!foreground && !message.skip_transcript && content) this.pending.set(message.task_id, { content });
  }

  consume(content: unknown): string | null {
    const notification = parseClaudeTaskNotification(content);
    if (!notification) return null;
    this.pending.delete(notification.taskId);
    this.turnNotifications.delete(notification.taskId);
    return notification.content;
  }

  /** The latest native init selected a completion: the automatic turn it starts consumes a notification. */
  hasTurnNotifications(): boolean {
    return this.turnNotifications.size > 0;
  }

  takeTurnNotifications(): string[] {
    const contents: string[] = [];
    for (const [taskId, notification] of this.turnNotifications) {
      contents.push(notification.content);
      if (this.pending.get(taskId) === notification) this.pending.delete(taskId);
    }
    this.turnNotifications.clear();
    return contents;
  }

  /** Returns whether a live background task was dropped. */
  reset(): boolean {
    const hadLiveTasks = this.hasLiveBackgroundTask();
    this.pending.clear();
    this.tasks.clear();
    this.turnNotifications.clear();
    return hadLiveTasks;
  }

  #record(taskId: string): ClaudeTaskRecord {
    let record = this.tasks.get(taskId);
    if (!record) {
      record = {};
      this.tasks.set(taskId, record);
    }
    return record;
  }

  #projectionKey(): string {
    return JSON.stringify(this.getLiveBackgroundTasks());
  }
}

function getBackgroundTaskKind(taskType: string): ProviderBackgroundTaskKind {
  if (taskType === 'local_bash') return 'shell';
  if (taskType.includes('agent')) return 'agent';
  if (taskType.includes('monitor')) return 'monitor';
  if (taskType.includes('workflow')) return 'workflow';
  return 'other';
}
