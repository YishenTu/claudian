import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import type { ProviderBackgroundTask, ProviderBackgroundTaskKind, ProviderNativeHistoryCheck } from '@/core/execution';

import { getAppendedNotifications } from '../history/sdkSessionRevision';
import { parseClaudeTaskNotification } from '../normalization/claudeTaskNotification';

type TaskLevelState =
  | { readonly phase: 'unseen' }
  | { readonly phase: 'live'; readonly sessionId: string; readonly task: Omit<ProviderBackgroundTask, 'id' | 'toolCallId' | 'agentId'> }
  | { readonly phase: 'left' };

/**
 * One native task as this process reported it. The fields come from independent messages in no
 * guaranteed order and have deliberately different lifetimes, so they are independent fields rather
 * than one lifecycle: `backgrounded` lives from task_started until its task_notification, `level`
 * tracks presence in `background_tasks_changed` (`unseen` before any level lists this run, `live`
 * while listed, `left` after explicitly dropped), `settled` marks that `task_notification` ended
 * the current run, and `toolCallId`/`kind`/`runId` survive as long as either needs them.
 */
interface ClaudeTaskRecord {
  /** From task_started/task_updated; decides whether a completion belongs to the transcript. */
  backgrounded?: boolean;
  /** Latest run_id observed for this task_id; late frames sorting before it cannot mutate this run. */
  runId?: string;
  /** From task_started.task_type or background_tasks_changed; prevents non-agents from matching before a level arrives. */
  kind?: ProviderBackgroundTaskKind;
  /** Set once task_notification settles the current run; cleared when a newer run starts. */
  settled?: boolean;
  toolCallId?: string;
  /** Only a task_started record identifies the task's launch position in the transcript. */
  start?: { sessionId: string; after: number };
  level: TaskLevelState;
}

interface NotificationIdentity {
  taskId: string;
  sessionId: string;
  runId: string;
}

interface PendingNotification {
  content: string;
  sessionId: string;
  runId?: string;
}

/** Bridges completion edges to transcript boundaries, including SDK turns without user echoes. */
export class ClaudeTaskNotificationQueue {
  private readonly tasks = new Map<string, ClaudeTaskRecord>();
  /** Main-thread assistant message ids this process reported, in transcript order. */
  private readonly checkpoints = new Map<string, number>();
  private readonly pending = new Map<string, PendingNotification>();
  private turnNotifications = new Map<string, PendingNotification>();
  /** Only overlapping reads can still see a consumed prompt. Never retain the task output for them. */
  private readonly historyChecks = new Set<NotificationIdentity[]>();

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
      if (!advanceRun(record, message.run_id)) return false;
      // Older CLIs omit run_id; a new task_started still opens a fresh run on that task_id.
      if (!message.run_id) {
        delete record.settled;
        if (record.level.phase === 'left') record.level = { phase: 'unseen' };
      }
      if (message.is_backgrounded !== undefined) record.backgrounded = message.is_backgrounded;
      if (message.task_type) record.kind = getBackgroundTaskKind(message.task_type);
      if (message.tool_use_id) record.toolCallId = message.tool_use_id;
      record.start = { sessionId: message.session_id, after: this.checkpoints.size };
    } else if (message.subtype === 'task_updated' && message.patch.is_backgrounded !== undefined) {
      const record = this.#record(message.task_id);
      if (!advanceRun(record, message.run_id)) return false;
      record.backgrounded = message.patch.is_backgrounded;
    } else if (message.subtype === 'background_tasks_changed') {
      // A level signal: replacing the set keeps a missed task_notification from leaving a task running.
      const now = Date.now();
      const level = new Map(message.tasks.filter(task => !task.ambient).map(task => [task.task_id, task]));
      for (const [id, record] of this.tasks) {
        if (level.has(id) || record.level.phase !== 'live') continue;
        // A task that left the level stopped running; its completion routing waits for its notification.
        record.level = { phase: 'left' };
        if (record.backgrounded === undefined) this.tasks.delete(id);
      }
      for (const [id, task] of level) {
        const record = this.#record(id);
        if (!advanceRun(record, task.run_id)) continue;
        const kind = getBackgroundTaskKind(task.task_type);
        record.kind = kind;
        record.level = {
          phase: 'live',
          sessionId: message.session_id,
          task: {
            kind,
            description: task.description,
            ...(task.subagent_type ? { agentType: task.subagent_type } : {}),
            ...(task.parent_task_id ? { parentId: task.parent_task_id } : {}),
            since: record.level.phase === 'live' ? record.level.task.since : now,
          },
        };
      }
    } else {
      return false;
    }
    return this.#projectionKey() !== before;
  }

  /** Records a main-thread assistant message, a point the transcript can be resumed or forked at. */
  observeCheckpoint(uuid: string): void {
    this.checkpoints.set(uuid, this.checkpoints.size);
  }

  /** The CLI process runs a non-ambient background task (shell, monitor or agent). */
  hasLiveBackgroundTask(): boolean {
    for (const record of this.tasks.values()) if (record.level.phase === 'live') return true;
    return false;
  }

  /**
   * A live task was launched in the transcript up to `checkpoint`. A checkpoint this process never reported precedes
   * all of its tasks; a task whose start was not reported counts as launched there.
   */
  hasLiveBackgroundTaskWithin(checkpoint: string): boolean {
    const position = this.checkpoints.get(checkpoint);
    if (position === undefined) return false;
    for (const record of this.tasks.values()) {
      if (record.level.phase === 'live' && (!record.start || record.start.after <= position + 1)) return true;
    }
    return false;
  }

  /**
   * Execution status of `taskId` as a background agent:
   * - `'live'`: running backgrounded agent (or live agent in level not marked foreground).
   * - `'ended'`: settled, dropped from level, or non-agent task (stops ancestor inheritance).
   * - `'unknown'`: untracked or active foreground child (may still inherit a live background ancestor).
   */
  getBackgroundAgentStatus(taskId: string): 'live' | 'ended' | 'unknown' {
    const record = this.tasks.get(taskId);
    if (!record) return 'unknown';
    if (record.kind !== undefined && record.kind !== 'agent') return 'ended';
    if (record.settled || record.level.phase === 'left') return 'ended';
    if (record.backgrounded === false) return 'unknown';
    return record.backgrounded === true || record.level.phase === 'live' ? 'live' : 'unknown';
  }

  /** Background-agent status for the spawning `toolCallId`. */
  getBackgroundAgentStatusForTool(toolCallId: string): 'live' | 'ended' | 'unknown' {
    let sawEnded = false;
    for (const [taskId, record] of this.tasks) {
      if (record.toolCallId !== toolCallId) continue;
      const status = this.getBackgroundAgentStatus(taskId);
      if (status === 'live') return 'live';
      if (status === 'ended') sawEnded = true;
    }
    return sawEnded ? 'ended' : 'unknown';
  }

  getLiveBackgroundTasks(): readonly ProviderBackgroundTask[] {
    const live: ProviderBackgroundTask[] = [];
    for (const [id, record] of this.tasks) {
      if (record.level.phase !== 'live') continue;
      // An agent's task id is the agent id its spawn result reports.
      // Only an agent row joins its transcript card, so only it carries the card's id.
      live.push({ id, ...record.level.task,
        ...(record.level.task.kind === 'agent' ? { agentId: id, ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}) } : {}) });
    }
    return live;
  }

  /** Background agents still running, without the notification that would end their cards. */
  getRunningBackgroundAgents(): readonly { taskId: string; sessionId: string; toolCallId?: string }[] {
    const agents: { taskId: string; sessionId: string; toolCallId?: string }[] = [];
    for (const [taskId, record] of this.tasks) {
      if (record.level.phase !== 'live' || record.level.task.kind !== 'agent' || record.backgrounded !== true || !record.start?.sessionId) continue;
      agents.push({ taskId, sessionId: record.start.sessionId, ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}) });
    }
    return agents;
  }

  /** Returns false when the notification belonged to a superseded run_id. */
  complete(message: SDKMessage, content: string | undefined): boolean {
    if (message.type !== 'system' || message.subtype !== 'task_notification') return true;
    const record = this.tasks.get(message.task_id);
    const late = record !== undefined && isLateRun(record, message.run_id);
    const foreground = !late && record?.backgrounded === false;
    if (record && !late) {
      delete record.backgrounded;
      record.settled = true;
      // A finishing task leaves the level after its notification; until then it still runs.
      if (record.level.phase !== 'live') this.tasks.delete(message.task_id);
    }
    if (!foreground && !message.skip_transcript && content) {
      this.pending.set(message.task_id, { content, sessionId: message.session_id, runId: message.run_id });
    }
    return !late;
  }

  beginNativeHistoryCheck(): ProviderNativeHistoryCheck {
    const consumed: NotificationIdentity[] = [];
    this.historyChecks.add(consumed);
    return {
      classify: (previous, current, write) => {
        if (!this.historyChecks.has(consumed)) return 'external';
        // Requested and automatic replies are not notification-only appends.
        const notifications = getAppendedNotifications(previous, current);
        if (!notifications) return write ? 'unknown' : 'external';
        let result: 'local' | 'pending' = 'local';
        for (const { kind, taskId, sessionId, runId } of notifications) {
          const task = this.tasks.get(taskId);
          // Interim events have no completion edge. The live Monitor itself proves ownership.
          if (kind === 'event') {
            if (task?.level.phase !== 'live' || task.level.sessionId !== sessionId || task.level.task.kind !== 'monitor'
              || task.settled || (runId !== undefined && task.runId !== runId)) return 'external';
            continue;
          }
          const pending = this.pending.get(taskId);
          if (pending?.sessionId === sessionId && pending.runId === runId) continue;
          if (consumed.some(item => item.taskId === taskId && item.sessionId === sessionId && item.runId === runId)) continue;
          // A file append can precede its completion event. Still check every older group.
          if (task?.start?.sessionId !== sessionId || task.runId !== runId || task.settled || task.backgrounded === false) {
            return 'external';
          }
          result = 'pending';
        }
        return result;
      },
      dispose: () => this.historyChecks.delete(consumed),
    };
  }

  #consumePending(taskId: string): void {
    const pending = this.pending.get(taskId);
    if (pending?.runId) {
      for (const check of this.historyChecks) check.push({ taskId, sessionId: pending.sessionId, runId: pending.runId });
    }
    this.pending.delete(taskId);
  }

  consume(content: unknown): string | null {
    const notification = parseClaudeTaskNotification(content);
    if (!notification) return null;
    this.#consumePending(notification.taskId);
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
      if (this.pending.get(taskId) === notification) this.#consumePending(taskId);
    }
    this.turnNotifications.clear();
    return contents;
  }

  /** Returns whether a live background task was dropped. */
  reset(): boolean {
    const hadLiveTasks = this.hasLiveBackgroundTask();
    this.historyChecks.clear();
    this.pending.clear();
    this.tasks.clear();
    this.checkpoints.clear();
    this.turnNotifications.clear();
    return hadLiveTasks;
  }

  #record(taskId: string): ClaudeTaskRecord {
    let record = this.tasks.get(taskId);
    if (!record) {
      record = { level: { phase: 'unseen' } };
      this.tasks.set(taskId, record);
    }
    return record;
  }

  #projectionKey(): string {
    return JSON.stringify(this.getLiveBackgroundTasks());
  }
}

function isLateRun(record: ClaudeTaskRecord, runId: string | undefined): boolean {
  return Boolean(runId && record.runId && runId < record.runId);
}

/** Rejects frames from an earlier run; resets per-run state when a resumed task opens a newer run. */
function advanceRun(record: ClaudeTaskRecord, runId: string | undefined): boolean {
  if (isLateRun(record, runId)) return false;
  if (runId && record.runId !== runId) {
    if (record.runId !== undefined) {
      delete record.settled;
      delete record.backgrounded;
      if (record.level.phase === 'left') record.level = { phase: 'unseen' };
    }
    record.runId = runId;
  }
  return true;
}

function getBackgroundTaskKind(taskType: string): ProviderBackgroundTaskKind {
  if (taskType === 'local_bash') return 'shell';
  if (taskType.includes('agent')) return 'agent';
  if (taskType.includes('monitor')) return 'monitor';
  if (taskType.includes('workflow')) return 'workflow';
  return 'other';
}
