import type { ProviderBackgroundTask } from '@/core/execution';

/** How Grok stops a row: shells and monitors are tasks, subagents are not. */
export type GrokBackgroundWorkKind = 'task' | 'subagent';

/** A subagent's end, which settles its launching card. */
export interface GrokSubagentSettlement {
  readonly result?: string;
  readonly status: 'completed' | 'error';
  readonly subagentId: string;
  readonly toolCallId?: string;
}

export interface GrokBackgroundWorkOptions {
  readonly onChange: () => void;
  readonly onSubagentSettled: (settlement: GrokSubagentSettlement) => void;
}

interface WorkRow {
  readonly description: string;
  readonly kind: ProviderBackgroundTask['kind'];
  readonly agentType?: string;
  readonly since: number;
}

/**
 * Work a Grok turn left running in its process: background shells and monitors, as the latest
 * `background_tasks` snapshot lists them, and subagents between their spawn and finish. Grok ends
 * the turn first and reports these on its own; they all die with the process.
 */
export class GrokBackgroundWork {
  /** Running shell and monitor tasks; each snapshot replaces the whole set. */
  #tasks = new Map<string, WorkRow>();
  readonly #subagents = new Map<string, WorkRow>();
  /** Launching tool calls by task or subagent id; Grok can report a call's result before the row. */
  readonly #cards = new Map<string, string>();
  /** Loads in flight: Grok replays the session's history first, including spawns a dead process never finished. */
  #replaying = 0;
  #projection: readonly ProviderBackgroundTask[] = [];

  constructor(private readonly options: GrokBackgroundWorkOptions) {}

  get tasks(): readonly ProviderBackgroundTask[] {
    return this.#projection;
  }

  kindOf(id: string): GrokBackgroundWorkKind | undefined {
    return this.#tasks.has(id) ? 'task' : this.#subagents.has(id) ? 'subagent' : undefined;
  }

  /** A native update of the owning session. */
  observe(update: unknown): void {
    const data = update as Record<string, unknown>;
    if (data.sessionUpdate === 'tool_call_update' && typeof data.toolCallId === 'string') {
      const id = readLaunchedId(data.rawOutput);
      if (!id) return;
      this.#cards.set(id, data.toolCallId);
    } else if (data.sessionUpdate === 'background_tasks' && Array.isArray(data.tasks)) {
      // Grok sends a live snapshot once a load has replayed the history.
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
      for (const id of previous.keys()) if (!this.#tasks.has(id)) this.#cards.delete(id);
    } else if (this.#replaying > 0 || typeof data.subagent_id !== 'string') {
      return;
    } else if (data.sessionUpdate === 'subagent_spawned') {
      const agentType = readText(data.subagent_type);
      this.#subagents.set(data.subagent_id, {
        description: readText(data.description) ?? data.subagent_id,
        kind: 'agent',
        ...(agentType ? { agentType } : {}),
        since: Date.now(),
      });
    } else if (data.sessionUpdate === 'subagent_finished') {
      const toolCallId = this.#cards.get(data.subagent_id);
      this.#subagents.delete(data.subagent_id);
      this.#cards.delete(data.subagent_id);
      // Grok reads a result in a later turn, if ever: a stopped subagent wakes no turn.
      const result = data.status === 'completed' ? readText(data.output) : undefined;
      this.options.onSubagentSettled({
        ...(result ? { result } : {}),
        status: data.status === 'completed' ? 'completed' : 'error',
        subagentId: data.subagent_id,
        ...(toolCallId ? { toolCallId } : {}),
      });
    } else {
      return;
    }
    this.#publish();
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
    const next = [...this.#tasks, ...this.#subagents].map(([id, row]): ProviderBackgroundTask => {
      const toolCallId = this.#cards.get(id);
      return { ...row, id, ...(toolCallId ? { toolCallId } : {}) };
    });
    if (JSON.stringify(next) === JSON.stringify(this.#projection)) return;
    this.#projection = next;
    this.options.onChange();
  }
}

/** The task or subagent id a launching call's result names. */
function readLaunchedId(rawOutput: unknown): string | undefined {
  if (!rawOutput || typeof rawOutput !== 'object') return undefined;
  const output = rawOutput as Record<string, unknown>;
  if (output.type === 'BackgroundTaskStarted') return readText(output.task_id);
  if (output.type === 'Monitor') return readText(output.taskId);
  // `spawn_subagent` answers in text: "Subagent started in background.\nsubagent_id: <id>".
  if (output.type !== 'Text' || typeof output.text !== 'string') return undefined;
  return /^Subagent started in background\.$/m.test(output.text) ? /^subagent_id: (\S+)$/m.exec(output.text)?.[1] : undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
