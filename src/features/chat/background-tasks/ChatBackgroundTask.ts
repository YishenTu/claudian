import type { ProviderBackgroundTask, ProviderBackgroundTaskKind } from '@/core/execution';

/**
 * Who runs the task and answers for it. Only the bound provider session reports tasks today;
 * other sources (another Claudian session reached by session messaging, Claudian's own agents)
 * join as further variants, each stopped and located through its own owner.
 */
export type ChatBackgroundTaskOrigin = { readonly kind: 'provider'; readonly taskId: string };

/** One live task as the session presents it, nested under the live task that launched it. */
export interface ChatBackgroundTask {
  /** Unique across origins within one session's list. */
  readonly key: string;
  readonly origin: ChatBackgroundTaskOrigin;
  readonly kind: ProviderBackgroundTaskKind;
  readonly description: string;
  readonly agentType?: string;
  readonly since: number;
  /** Transcript tool card that launched the task; null when the source cannot name one. */
  readonly toolCallId: string | null;
  readonly children: readonly ChatBackgroundTask[];
}

/** Nests a provider's live set by `parentId`, oldest first; a task whose parent is not live stays top level. */
export function projectProviderBackgroundTasks(tasks: readonly ProviderBackgroundTask[]): ChatBackgroundTask[] {
  const ids = new Set(tasks.map(task => task.id));
  const children = new Map<string, ProviderBackgroundTask[]>();
  const roots: ProviderBackgroundTask[] = [];
  for (const task of [...tasks].sort((a, b) => a.since - b.since)) {
    const parentId = task.parentId !== undefined && ids.has(task.parentId) ? task.parentId : null;
    if (parentId === null) roots.push(task);
    else children.set(parentId, [...children.get(parentId) ?? [], task]);
  }
  const build = (task: ProviderBackgroundTask): ChatBackgroundTask => ({
    key: `provider:${task.id}`,
    origin: { kind: 'provider', taskId: task.id },
    kind: task.kind,
    description: task.description,
    ...(task.agentType ? { agentType: task.agentType } : {}),
    since: task.since,
    toolCallId: task.toolCallId ?? null,
    children: (children.get(task.id) ?? []).map(build),
  });
  return roots.map(build);
}

/** Counts every task in the tree, nested ones included. */
export function countBackgroundTasks(tasks: readonly ChatBackgroundTask[]): number {
  return tasks.reduce((total, task) => total + 1 + countBackgroundTasks(task.children), 0);
}
