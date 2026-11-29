import type { ProviderBackgroundTask, ProviderBackgroundTaskKind } from '@/core/execution';

import type { OpencodeServerLease } from '../http/OpencodeServerService';

export interface OpencodeBackgroundJobsHost {
  readonly client: () => OpencodeServerLease | null;
  readonly rootSessionId: () => string | null;
  /** The transcript card of the spawn that launched a child session, if this session saw it. */
  readonly spawnCardId: (childSessionId: string) => string | undefined;
  readonly changed: () => void;
}

/** A row of OpenCode's experimental job list; only the fields presentation reads. */
interface NativeJob {
  readonly id: string;
  readonly kind: string;
  readonly sessionID: string;
  readonly title?: string;
  readonly description?: string;
  readonly command?: string;
  readonly agent?: string;
  readonly childSessionID?: string;
  readonly shellID?: string;
  readonly time?: { readonly started?: number };
}

/**
 * The live background jobs of one OpenCode session tree: subagents and shells that outlive the run
 * that started them. OpenCode lists them (`/api/experimental/job`) and announces each change, so a
 * change only schedules a re-list. Its rows outlive the server process that ran them, still marked
 * running, so rows that started before the current process are dropped.
 */
export class OpencodeBackgroundJobs {
  /** Shell cards by shell id; a background shell's tool call completes long before the shell does. */
  readonly #shellCards = new Map<string, string>();
  #generation = 0;
  #scheduled = false;
  #projection: readonly ProviderBackgroundTask[] = [];
  #projectionKey = '[]';

  constructor(private readonly host: OpencodeBackgroundJobsHost) {}

  get tasks(): readonly ProviderBackgroundTask[] { return this.#projection; }

  /** Native events reach every subscriber of the server; job changes carry no session to filter by. */
  observe(type: string): void {
    if (type === 'experimental.job.updated') this.schedule();
  }

  /** A tool card of this session runs a shell; it stays that shell's card after the call returns. */
  noteShellCard(shellId: string, cardId: string): void {
    if (this.#shellCards.get(shellId) === cardId) return;
    this.#shellCards.set(shellId, cardId);
    this.schedule();
  }

  schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      void this.#refresh();
    });
  }

  async stop(taskId: string): Promise<void> {
    const client = this.host.client();
    if (!client) throw new Error('OpenCode is not running.');
    await client.request(`/api/experimental/job/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' });
    this.schedule();
  }

  reset(): void {
    this.#generation++;
    this.#shellCards.clear();
    this.#publish([]);
  }

  async #refresh(): Promise<void> {
    const generation = ++this.#generation;
    const client = this.host.client();
    const root = this.host.rootSessionId();
    if (!client || !root) {
      this.#publish([]);
      return;
    }
    let jobs: NativeJob[];
    try {
      const query = `sessionID=${encodeURIComponent(root)}&descendants=true&status=running`;
      const response = await client.request<{ data?: unknown }>(`/api/experimental/job?${query}`);
      jobs = Array.isArray(response?.data) ? response.data.filter(isNativeJob) : [];
    } catch {
      // A server without the experimental route, or a failed read, keeps the last answer.
      return;
    }
    if (generation !== this.#generation) return;
    const startedAt = client.serverStartedAt;
    this.#publish(jobs.filter(job => startedAt === null || (job.time?.started ?? startedAt) >= startedAt));
  }

  #publish(jobs: readonly NativeJob[]): void {
    const ids = new Set(jobs.map(job => job.id));
    const childJobs = new Map(jobs.flatMap(job => job.childSessionID ? [[job.childSessionID, job.id] as const] : []));
    const live = new Set(jobs.flatMap(job => job.shellID ? [job.shellID] : []));
    for (const shellId of this.#shellCards.keys()) if (!live.has(shellId)) this.#shellCards.delete(shellId);
    this.#projection = jobs.map(job => {
      const parentId = childJobs.get(job.sessionID);
      // A child session's shell has no card of this session's own; its subagent's card shows it.
      const cardId = job.childSessionID
        ? this.host.spawnCardId(job.childSessionID)
        : (job.shellID ? this.#shellCards.get(job.shellID) : undefined) ?? this.host.spawnCardId(job.sessionID);
      return {
        id: job.id,
        kind: jobKind(job.kind),
        description: job.description || job.command || job.title || job.kind,
        ...(job.agent ? { agentType: job.agent } : {}),
        ...(parentId && parentId !== job.id && ids.has(parentId) ? { parentId } : {}),
        ...(cardId ? { toolCallId: cardId } : {}),
        since: job.time?.started ?? Date.now(),
      };
    });
    const key = JSON.stringify(this.#projection.map(({ since: _since, ...task }) => task));
    if (key === this.#projectionKey) return;
    this.#projectionKey = key;
    this.host.changed();
  }
}

function jobKind(kind: string): ProviderBackgroundTaskKind {
  if (kind === 'subagent') return 'agent';
  if (kind === 'shell') return 'shell';
  return 'other';
}

function isNativeJob(value: unknown): value is NativeJob {
  if (!value || typeof value !== 'object') return false;
  const job = value as Record<string, unknown>;
  return typeof job.id === 'string' && typeof job.kind === 'string' && typeof job.sessionID === 'string';
}
