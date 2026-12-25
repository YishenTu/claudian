import { randomUUID } from 'node:crypto';

import type { DeviceListFile } from '@/core/messaging/DeviceListFile';
import { isScheduledTask, type LaterRecipient, type SavedMessage } from '@/core/messaging/MailboxFile';
import type { RepeatingTask } from '@/core/messaging/RepeatingTask';
import { nextRun, type RepeatRule } from '@/core/messaging/RepeatRule';
import { ScheduledMessageGoneError, type ScheduledMessages } from '@/features/chat/session-messaging/ScheduledMessages';

/** A task as the user sees it. `at` is when it runs next; a paused one has no next run. */
export type ListedTask = SavedMessage & LaterRecipient & { readonly title: string } & (
  | { readonly at: string; readonly repeat?: RepeatRule }
  | { readonly at: null; readonly repeat: RepeatRule }
);

/** What the user writes: a prompt for later, to an existing session or a new one. */
export type ScheduledPromptDraft = LaterRecipient & {
  readonly title: string;
  readonly text: string;
} & ({ readonly at: string; readonly repeat?: undefined } | { readonly repeat: RepeatRule });

/**
 * The tasks waiting for their time on this device: what the user scheduled, or had an agent schedule. A message a
 * session sends itself or another for later is that agent's own work and is not among them.
 */
export interface ScheduledPrompts {
  /** The first due first, then the paused ones. Throws while a file cannot be read. */
  list(): ListedTask[];
  /** Adds a prompt, or changes one. Rejects when its recipient is unavailable. */
  save(draft: ScheduledPromptDraft, id?: string): Promise<void>;
  /** A repeating task runs once more and keeps its schedule. */
  sendNow(id: string): void;
  /** Applies to repeating tasks. */
  setPaused(id: string, paused: boolean): void;
  remove(id: string): void;
}

/**
 * Owns the user's tasks. One that runs once is just its timed message. A repeating one is a plan in its own file that
 * keeps one timed message, its next run, among `runs`.
 */
export class ScheduledTasks {
  constructor(
    private readonly getPlans: () => DeviceListFile<RepeatingTask>,
    private readonly runs: ScheduledMessages,
    private readonly onChanged: () => void,
  ) {}

  list(): ListedTask[] {
    const runs = this.runs.list();
    const once = runs.filter(isScheduledTask).filter(({ taskId }) => taskId === undefined);
    const repeating = this.getPlans().read().map(({ paused, ...task }): ListedTask => (paused ? { ...task, at: null } : {
      ...task, at: runs.find(({ taskId }) => taskId === task.id)?.at ?? nextRun(task.repeat).toISOString(),
    }));
    const order = ({ at }: ListedTask) => (at === null ? Infinity : Date.parse(at));
    return [...once, ...repeating].sort((a, b) => (order(a) === order(b) ? 0 : order(a) - order(b)));
  }

  /** Adds a task, or changes one, and returns when it runs next. */
  save(draft: ScheduledPromptDraft, id?: string): string | null {
    const { title, text } = draft;
    const to = 'recipientId' in draft ? { recipientId: draft.recipientId } : { newSession: draft.newSession };
    const plan = id === undefined ? undefined : this.findPlan(id);
    const content = { title, message: { sender: { kind: 'user' as const }, text }, ...to };
    const wasOnce = id !== undefined && !plan;
    // Refuses one that was sent or removed meanwhile.
    if (wasOnce) this.runs.get(id);
    if (!draft.repeat) {
      if (plan) this.remove(plan.id);
      this.runs.add({ id: wasOnce ? id : randomUUID(), at: draft.at, ...content });
      return draft.at;
    }
    const task: RepeatingTask = { id: plan?.id ?? randomUUID(), ...content, repeat: draft.repeat, ...(plan?.paused ? { paused: true } : {}) };
    this.getPlans().save(task);
    if (wasOnce) this.runs.remove(id);
    return this.planRun(task);
  }

  sendNow(id: string): void {
    const plan = this.findPlan(id);
    if (!plan) return this.runs.sendNow(id);
    const { id: _id, repeat: _repeat, paused: _paused, ...content } = plan;
    this.runs.add({ ...content, id: randomUUID(), at: new Date().toISOString() });
  }

  setPaused(id: string, paused: boolean): void {
    const plan = this.findPlan(id);
    if (!plan) throw new ScheduledMessageGoneError();
    const { paused: _paused, ...active } = plan;
    const task: RepeatingTask = paused ? { ...active, paused: true } : active;
    this.getPlans().save(task);
    this.planRun(task);
  }

  remove(id: string): void {
    if (!this.findPlan(id)) return this.runs.remove(id);
    this.getPlans().remove([id]);
    this.dropRun(id);
  }

  /** Gives every repeating task without a next run one: after a run, or when Claudian closed before it could. */
  planMissingRuns(after?: Date): void {
    const planned = new Set(this.runs.list().map(({ taskId }) => taskId));
    for (const task of this.getPlans().read()) {
      if (!task.paused && !planned.has(task.id)) this.planRun(task, after);
    }
  }

  private findPlan(id: string): RepeatingTask | undefined {
    return this.getPlans().read().find(task => task.id === id);
  }

  /** Replaces the task's next run. One being sent is no longer among `runs` and stays as it is. */
  private planRun({ id, repeat, paused, ...content }: RepeatingTask, after?: Date): string | null {
    if (paused) {
      this.dropRun(id);
      return null;
    }
    const at = nextRun(repeat, after).toISOString();
    this.runs.add({ ...content, id: this.findRun(id)?.id ?? randomUUID(), taskId: id, at });
    return at;
  }

  private dropRun(taskId: string): void {
    const run = this.findRun(taskId);
    if (run) this.runs.remove(run.id);
    else this.onChanged();
  }

  private findRun(taskId: string) {
    return this.runs.list().find(run => run.taskId === taskId);
  }
}
