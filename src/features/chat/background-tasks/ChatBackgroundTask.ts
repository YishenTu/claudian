import type { ProviderBackgroundTask, ProviderBackgroundTaskKind } from '@/core/execution';
import type { SubagentInfo } from '@/core/types';
import type { TranscriptAgent } from '@/features/chat/rendering/subagents/transcriptAgents';

/**
 * Who runs the task and answers for it. The bound provider session reports live tasks and stops
 * them; the transcript records agents the provider does not list, which have no Stop of their own.
 */
export type ChatBackgroundTaskOrigin =
  | { readonly kind: 'provider'; readonly taskId: string }
  | { readonly kind: 'transcript' };

/** A finished agent's outcome; `orphaned` when its record says running but nothing tracks it. */
export type FinishedAgentStatus = 'completed' | 'error' | 'cancelled' | 'orphaned';

export type ChatBackgroundTaskState =
  /** `since` is null when no source knows when the task started. */
  | { readonly phase: 'running'; readonly since: number | null }
  | { readonly phase: 'finished'; readonly status: FinishedAgentStatus };

/** One task as the session presents it. */
export interface ChatBackgroundTask {
  /** Unique across origins within one session's list; an agent keeps its key after it finishes. */
  readonly key: string;
  readonly origin: ChatBackgroundTaskOrigin;
  readonly kind: ProviderBackgroundTaskKind;
  readonly description: string;
  /** What the provider states about the work, such as an agent's type or model, worded for display. */
  readonly facts: readonly string[];
  readonly state: ChatBackgroundTaskState;
  /** The agent's latest transcript run, by run key; null for work the transcript has no run of. */
  readonly run: string | null;
  /** The transcript agent this row shows, by identity; null for work the transcript has no record of. */
  readonly agent: string | null;
}

export interface BackgroundTaskList {
  /** Live work, oldest first. Work an agent launched shows in that agent's history instead. */
  readonly running: readonly ChatBackgroundTask[];
  /** Agents that ended, newest first. Shells and monitors leave instead. */
  readonly finished: readonly ChatBackgroundTask[];
}

export const EMPTY_BACKGROUND_TASK_LIST: BackgroundTaskList = { running: [], finished: [] };

/**
 * Merges the provider's live set with the agents the transcript records. A live agent task joins
 * its transcript agent by native agent id; a transcript agent is running while the provider lists
 * it or `isTracking` says provider events can still change one of its runs.
 */
export function projectBackgroundTasks(
  tasks: readonly ProviderBackgroundTask[],
  agents: readonly TranscriptAgent[],
  isTracking: (toolCallId: string) => boolean,
): BackgroundTaskList {
  const byAgentId = new Map(agents.flatMap(agent => agent.agentId ? [[agent.agentId, agent] as const] : []));
  // Until the provider names an agent in the transcript, its live task can only point at its card.
  const byCard = new Map(agents.flatMap(agent => agent.agentId ? [] : agent.runs.map(run => [run.toolCallId, agent] as const)));
  const listed = new Set<string>();
  // Work an agent launched is the agent's own; the list shows only what the session itself started.
  const roots = tasks.filter(task => task.parentId === undefined);
  const build = (task: ProviderBackgroundTask): ChatBackgroundTask => {
    const agent = task.kind !== 'agent' ? undefined
      : (task.agentId ? byAgentId.get(task.agentId) : undefined)
        ?? (task.toolCallId ? byCard.get(task.toolCallId) : undefined);
    if (agent) listed.add(agent.identity);
    return {
      key: agent ? agentKey(agent) : `provider:${task.id}`,
      origin: { kind: 'provider', taskId: task.id },
      kind: task.kind,
      // The transcript record carries what the provider learns after launch (Codex names its agents late).
      description: agent ? agent.runs[agent.runs.length - 1].info.description : task.description,
      facts: agent?.facts.length ? agent.facts : task.agentType ? [task.agentType] : [],
      state: { phase: 'running', since: task.since },
      run: agent ? agent.runs[agent.runs.length - 1].key : null,
      agent: agent?.identity ?? null,
    };
  };
  const running = roots.map(build);
  const finished: { row: ChatBackgroundTask; position: number }[] = [];
  for (const agent of agents) {
    if (listed.has(agent.identity)) continue;
    const latest = agent.runs[agent.runs.length - 1];
    // Tracking goes by call id, which another agent may reuse; only a run still going counts.
    const tracked = agent.runs.some(run => run.info.status === 'running' && isTracking(run.toolCallId));
    const row = {
      key: agentKey(agent),
      origin: { kind: 'transcript' } as const,
      kind: 'agent' as const,
      description: latest.info.description,
      facts: agent.facts,
      run: latest.key,
      agent: agent.identity,
    };
    if (tracked) {
      running.push({ ...row, state: { phase: 'running', since: latest.info.startedAt ?? null } });
    } else {
      finished.push({ row: { ...row, state: { phase: 'finished', status: finishedAgentStatus(latest.info) } }, position: latest.position });
    }
  }
  // Oldest first across both sources; work with no known start keeps its order after the rest.
  const started = (task: ChatBackgroundTask): number => task.state.phase === 'running' ? task.state.since ?? Infinity : Infinity;
  return {
    running: running.sort((a, b) => started(a) === started(b) ? 0 : started(a) - started(b)),
    finished: finished.sort((a, b) => b.position - a.position).map(entry => entry.row),
  };
}

/** An agent nothing tracks: a record still saying running, or one history restored as orphaned, ended without a result. */
export function finishedAgentStatus(info: SubagentInfo): FinishedAgentStatus {
  return info.status === 'running' || info.asyncStatus === 'orphaned' ? 'orphaned' : info.status;
}

function agentKey(agent: TranscriptAgent): string {
  return `agent:${agent.identity}`;
}
