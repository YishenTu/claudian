import type { ProviderBackgroundTask } from '@/core/execution';
import type { SubagentInfo, ToolCallInfo } from '@/core/types';
import { ACPExecutionEventNormalizer, type ACPNormalizedExecutionEvent, type ACPSessionNotification } from '@/providers/acp';

import { GROK_SUBAGENT_SPAWN_TOOL_NAMES } from '../normalization/grokLifecycleToolNames';
import { readGrokSubagentFinish, settleGrokSubagent } from '../normalization/grokSubagentNormalization';
import { createGrokToolStreamAdapter, normalizeGrokToolUpdate } from '../normalization/grokToolNormalization';

export interface GrokBackgroundWorkOptions {
  readonly onChange: () => void;
  /** A subagent's card record: the calls it runs as they stream, and its outcome once it finishes. */
  readonly onSubagentUpdated: (subagent: SubagentInfo) => void;
}

/** The calls a subagent's own session streamed, normalized apart from the conversation's. */
interface SubagentActivity {
  readonly normalizer: ACPExecutionEventNormalizer;
  readonly toolCalls: ToolCallInfo[];
}

interface WorkRow {
  readonly description: string;
  readonly kind: ProviderBackgroundTask['kind'];
  readonly agentId?: string;
  readonly agentType?: string;
  readonly since: number;
}

/**
 * Work a Grok turn left running in its process: background shells and monitors, and subagents
 * between their spawn and finish. Grok ends
 * the turn first and reports these on its own; they all die with the process.
 */
export class GrokBackgroundWork {
  /**
   * Running shell and monitor tasks, from `task_backgrounded` to `task_completed`. Grok 1.x also
   * sends `background_tasks` snapshots, which replace the whole set; Grok Build unified sends none.
   */
  #tasks = new Map<string, WorkRow>();
  readonly #subagents = new Map<string, WorkRow>();
  /** Background subagents' spawn calls by subagent id; Grok can report a call's result before the row. */
  readonly #cards = new Map<string, string>();
  /** Spawn calls still running, by call id, with their description. */
  readonly #runningSpawns = new Map<string, string>();
  /**
   * Foreground subagents' spawn calls. `subagent_spawned` names no call, so a subagent joins the one
   * running spawn with its description. Kept apart from `#cards`: those settle through the finish,
   * and a foreground spawn settles through its own result.
   */
  readonly #spawnCards = new Map<string, string>();
  /** By subagent id, from the first update of the subagent's own session to its finish. */
  readonly #activity = new Map<string, SubagentActivity>();
  /** Loads in flight: Grok replays the session's history first, including spawns a dead process never finished. */
  #replaying = 0;
  #projection: readonly ProviderBackgroundTask[] = [];

  constructor(private readonly options: GrokBackgroundWorkOptions) {}

  get tasks(): readonly ProviderBackgroundTask[] {
    return this.#projection;
  }

  /** A native update of the owning session. */
  observe(update: unknown): void {
    const data = update as Record<string, unknown>;
    if (data.sessionUpdate === 'tool_call' && typeof data.toolCallId === 'string') {
      const input = data.rawInput as Record<string, unknown> | undefined;
      const description = readText(input?.description);
      if (typeof data.title === 'string' && (GROK_SUBAGENT_SPAWN_TOOL_NAMES as readonly string[]).includes(data.title) && description) {
        this.#runningSpawns.set(data.toolCallId, description);
      }
    } else if (data.sessionUpdate === 'tool_call_update' && typeof data.toolCallId === 'string') {
      if (data.status === 'completed' || data.status === 'failed') this.#runningSpawns.delete(data.toolCallId);
      const id = readSpawnedSubagentId(data.rawOutput);
      if (!id) return;
      this.#cards.set(id, data.toolCallId);
    } else if (data.sessionUpdate === 'task_backgrounded' && typeof data.task_id === 'string') {
      // A load replays the starts of tasks that ended with their process.
      if (this.#replaying > 0 || this.#tasks.has(data.task_id)) return;
      this.#tasks = new Map(this.#tasks).set(data.task_id, {
        description: readText(data.description) ?? readText(data.command) ?? data.task_id,
        kind: data.monitor_description === undefined ? 'shell' : 'monitor',
        since: Date.now(),
      });
    } else if (data.sessionUpdate === 'task_completed') {
      const snapshot = data.task_snapshot as Record<string, unknown> | undefined;
      if (typeof snapshot?.task_id !== 'string' || !this.#tasks.has(snapshot.task_id)) return;
      this.#tasks = new Map(this.#tasks);
      this.#tasks.delete(snapshot.task_id);
    } else if (data.sessionUpdate === 'background_tasks' && Array.isArray(data.tasks)) {
      // Grok 1.x also sends a live snapshot, including once a load has replayed the history; it replaces the set.
      const previous = this.#tasks;
      this.#tasks = new Map(data.tasks.flatMap(task => {
        const row = task as Record<string, unknown>;
        if (typeof row.task_id !== 'string' || row.status !== 'running') return [];
        const started = typeof row.started_at === 'string' ? Date.parse(row.started_at) : Number.NaN;
        return [[row.task_id, {
          description: readText(row.description) ?? readText(row.display_command) ?? readText(row.command) ?? row.task_id,
          kind: row.kind === 'monitor' ? 'monitor' : 'shell',
          since: Number.isFinite(started) ? started : previous.get(row.task_id)?.since ?? Date.now(),
        } satisfies WorkRow]];
      }));
    } else if (this.#replaying > 0 || typeof data.subagent_id !== 'string') {
      return;
    } else if (data.sessionUpdate === 'subagent_spawned') {
      const agentType = readText(data.subagent_type);
      const description = readText(data.description);
      const spawns = [...this.#runningSpawns].filter(([, spawn]) => spawn === description);
      if (spawns.length === 1 && !this.#cards.has(data.subagent_id)) {
        this.#spawnCards.set(data.subagent_id, spawns[0][0]);
        this.#runningSpawns.delete(spawns[0][0]);
      }
      this.#subagents.set(data.subagent_id, {
        description: description ?? data.subagent_id,
        kind: 'agent',
        agentId: data.subagent_id,
        ...(agentType ? { agentType } : {}),
        since: Date.now(),
      });
    } else if (data.sessionUpdate === 'subagent_finished') {
      const finish = readGrokSubagentFinish(data);
      const record = this.#record(data.subagent_id);
      const activity = this.#activity.get(data.subagent_id);
      activity?.normalizer.dispose();
      this.#activity.delete(data.subagent_id);
      this.#subagents.delete(data.subagent_id);
      this.#cards.delete(data.subagent_id);
      this.#spawnCards.delete(data.subagent_id);
      // A background subagent's card settles here: Grok reads a result in a later turn, if ever, and a stopped
      // subagent wakes no turn. A foreground one settles through its call's result, unless it showed its calls.
      if (finish && record && (record.mode === 'async' || activity)) {
        const settled = settleGrokSubagent(record, finish);
        this.options.onSubagentUpdated(record.mode === 'async' ? settled : { ...settled, asyncStatus: undefined });
      }
    } else {
      return;
    }
    this.#publish();
  }

  /**
   * An update of a running subagent's own session (its id is the subagent's), which Grok streams to the client too;
   * false for any other session. Its calls go to the card of the call that spawned it, as other providers show them.
   */
  observeSubagentSession(subagentId: string, update: ACPSessionNotification['update']): boolean {
    const record = this.#record(subagentId);
    if (!record) return false;
    let activity = this.#activity.get(subagentId);
    if (!activity) {
      activity = {
        normalizer: new ACPExecutionEventNormalizer({
          // Only the calls are read; the card gives them their place.
          scope: { kind: 'background', sessionInstanceId: subagentId, turnId: subagentId },
          toolStreamAdapter: createGrokToolStreamAdapter(),
        }),
        toolCalls: [],
      };
      this.#activity.set(subagentId, activity);
    }
    // The subagent's calls are Grok's tools, as the main agent's are.
    const normalized = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
      ? normalizeGrokToolUpdate(update)
      : update;
    let changed = false;
    for (const event of activity.normalizer.normalize(normalized).events) changed = applyToolEvent(activity.toolCalls, event) || changed;
    if (changed) {
      this.options.onSubagentUpdated({ ...record, toolCalls: activity.toolCalls.map(tool => ({ ...tool })) });
    }
    return true;
  }

  /** A running subagent's card record, when a spawn call shows it. */
  #record(subagentId: string): SubagentInfo | null {
    const row = this.#subagents.get(subagentId);
    const background = this.#cards.get(subagentId);
    const toolCallId = background ?? this.#spawnCards.get(subagentId);
    if (!row || !toolCallId) return null;
    // Omits the prompt: the card keeps the one its spawn call carries.
    return {
      agentId: subagentId, description: row.description, id: toolCallId, isExpanded: false, lifecycleSource: 'session',
      status: 'running', toolCalls: (this.#activity.get(subagentId)?.toolCalls ?? []).map(tool => ({ ...tool })),
      ...(background ? { asyncStatus: 'running', mode: 'async' } : { mode: 'sync' }),
    };
  }

  /** The process ended, and its work with it; true when rows were listed. */
  clear(): boolean {
    const listed = this.#projection.length > 0;
    this.#tasks = new Map();
    this.#subagents.clear();
    this.#cards.clear();
    this.#runningSpawns.clear();
    this.#spawnCards.clear();
    for (const activity of this.#activity.values()) activity.normalizer.dispose();
    this.#activity.clear();
    this.#projection = [];
    return listed;
  }

  async whileReplaying<T>(load: Promise<T>): Promise<T> {
    this.#replaying += 1;
    try {
      return await load;
    } finally {
      this.#replaying -= 1;
    }
  }

  #publish(): void {
    const next = [
      ...[...this.#tasks].map(([id, row]): ProviderBackgroundTask => ({ ...row, id })),
      ...[...this.#subagents].map(([id, row]): ProviderBackgroundTask => {
        const toolCallId = this.#cards.get(id) ?? this.#spawnCards.get(id);
        return { ...row, id, ...(toolCallId ? { toolCallId } : {}) };
      }),
    ];
    if (JSON.stringify(next) === JSON.stringify(this.#projection)) return;
    this.#projection = next;
    this.options.onChange();
  }
}

/** The background subagent id a spawn call's result names. */
function readSpawnedSubagentId(rawOutput: unknown): string | undefined {
  if (!rawOutput || typeof rawOutput !== 'object') return undefined;
  const output = rawOutput as Record<string, unknown>;
  // `spawn_subagent` answers in text: "Subagent started in background.\nsubagent_id: <id>".
  if (output.type !== 'Text' || typeof output.text !== 'string') return undefined;
  return /^Subagent started in background\.$/m.test(output.text) ? /^subagent_id: (\S+)$/m.exec(output.text)?.[1] : undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Folds one normalized event into the calls; false when it is no call's. */
function applyToolEvent(tools: ToolCallInfo[], event: ACPNormalizedExecutionEvent): boolean {
  if (event.type !== 'tool_started' && event.type !== 'tool_output' && event.type !== 'tool_completed') return false;
  const index = tools.findIndex(tool => tool.id === event.toolCallId);
  const previous: ToolCallInfo | undefined = tools[index];
  let next: ToolCallInfo;
  if (event.type === 'tool_started') {
    const providerPayload = event.providerPayload ?? previous?.providerPayload;
    next = {
      ...previous, id: event.toolCallId, input: { ...event.input }, name: event.name, status: previous?.status ?? 'running',
      ...(providerPayload ? { providerPayload } : {}),
    };
  } else if (!previous) {
    return false;
  } else if (event.type === 'tool_output') {
    next = { ...previous, result: (previous.result ?? '') + event.content };
  } else {
    next = {
      ...previous,
      result: event.content ?? previous.result,
      status: event.isError ? 'error' : 'completed',
      ...(event.providerPayload ? { providerPayload: { ...previous.providerPayload, ...event.providerPayload } } : {}),
    };
  }
  if (index < 0) tools.push(next);
  else tools[index] = next;
  return true;
}
