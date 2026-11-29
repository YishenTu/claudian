/**
 * Work a Grok turn left running in its process: background shells and monitors, as the latest
 * `background_tasks` snapshot lists them, and subagents between their spawn and finish. Grok ends
 * the turn first and reports these on its own; they all die with the process.
 */
export class GrokBackgroundWork {
  /** Running shell and monitor task ids; each snapshot replaces the whole set. */
  #tasks = new Set<string>();
  readonly #subagents = new Set<string>();

  get alive(): boolean {
    return this.#tasks.size > 0 || this.#subagents.size > 0;
  }

  /** A native update of the owning session. */
  observe(update: unknown): void {
    const data = update as { sessionUpdate?: unknown; tasks?: unknown; subagent_id?: unknown };
    if (data.sessionUpdate === 'background_tasks' && Array.isArray(data.tasks)) {
      this.#tasks = new Set(data.tasks.flatMap(task => {
        const row = task as { task_id?: unknown; status?: unknown };
        return typeof row.task_id === 'string' && row.status === 'running' ? [row.task_id] : [];
      }));
    } else if (data.sessionUpdate === 'subagent_spawned' && typeof data.subagent_id === 'string') {
      this.#subagents.add(data.subagent_id);
    } else if (data.sessionUpdate === 'subagent_finished' && typeof data.subagent_id === 'string') {
      this.#subagents.delete(data.subagent_id);
    }
  }
}
