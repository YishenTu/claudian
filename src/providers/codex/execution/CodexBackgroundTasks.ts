import type { ProviderBackgroundTask } from '@/core/execution';

import type { CommandExecutionItem } from '../runtime/codexAppServerTypes';
import type { CodexRPCTransport } from '../runtime/CodexRPCTransport';
import { readCanonicalCommand } from '../runtime/notifications/codexItemToolProjection';

/** An owned thread as the scope tracks it: its parent, and its turn while one runs. */
export interface CodexOwnedThread {
  readonly id: string;
  readonly parentId: string | null;
  /** The running turn; null while the thread is idle. */
  readonly activeTurnId: string | null;
}

/** What the session knows about a child thread's agent from its spawn activity. */
export interface CodexAgentDescription {
  readonly cardId: string;
  readonly description: string;
  readonly since?: number;
}

export interface CodexBackgroundTasksHost {
  readonly transport: () => CodexRPCTransport | null;
  readonly threads: () => readonly CodexOwnedThread[];
  readonly describeAgent: (threadId: string) => CodexAgentDescription | undefined;
  /** The transcript card a command item is shown as, while the turn that showed it is current. */
  readonly commandCardId: (threadId: string, itemId: string) => string | undefined;
  readonly interruptThread: (threadId: string) => Promise<void>;
  readonly changed: () => void;
}

interface ListedTerminal {
  readonly itemId: string;
  readonly processId: string;
  readonly command: string;
}

/** What the start of a unified-exec session told us; the terminal list carries none of it. */
interface StartedTerminal {
  readonly threadId: string;
  readonly turnId: string;
  readonly description: string;
  readonly startedAt: number;
  cardId?: string;
}

const TERMINAL_PREFIX = 'terminal:';
const AGENT_PREFIX = 'agent:';

/**
 * The live background work of one Codex session: unified-exec sessions (background terminals)
 * on every owned thread, and child agents still running a turn. Codex sends no change signal for
 * terminals, so native activity only schedules a re-list; the lists are the level, and a response
 * that a newer refresh superseded is dropped.
 */
export class CodexBackgroundTasks {
  /** Terminals by thread, as the latest list reported them. */
  #listed = new Map<string, readonly ListedTerminal[]>();
  /** Start metadata by terminal item id; kept while the terminal is listed or not yet listed. */
  readonly #started = new Map<string, StartedTerminal>();
  #generation = 0;
  #scheduled = false;
  /** When an undated task was first seen, so its running time does not restart on every re-list. */
  #firstSeen = new Map<string, number>();
  #projection: readonly ProviderBackgroundTask[] = [];
  #projectionKey = '[]';

  constructor(private readonly host: CodexBackgroundTasksHost) {}

  get tasks(): readonly ProviderBackgroundTask[] { return this.#projection; }

  /** A live terminal dies when its thread unloads, so it must hold the thread's subscription. */
  get hasLiveTerminal(): boolean {
    for (const terminals of this.#listed.values()) if (terminals.length > 0) return true;
    return false;
  }

  /** Native activity on an owned thread, before any turn fence; changes the set or the agents. */
  observe(method: string, params: unknown): void {
    const data = params as { threadId?: string; turnId?: string; item?: { type?: string } };
    if (method === 'item/started' && data.item?.type === 'commandExecution' && data.threadId && data.turnId) {
      const item = data.item as CommandExecutionItem & { startedAtMs?: number | null };
      if (item.processId) {
        this.#started.set(item.id, {
          threadId: data.threadId,
          turnId: data.turnId,
          description: readCanonicalCommand(item),
          startedAt: item.startedAtMs ?? Date.now(),
        });
      }
    }
    const itemEdge = (method === 'item/started' || method === 'item/completed')
      && (data.item?.type === 'commandExecution' || data.item?.type === 'subAgentActivity');
    if (itemEdge || THREAD_TRIGGERS.has(method)) this.schedule();
  }

  /**
   * Names the cards of commands the session has shown. Call before a turn's router resets: a turn
   * often ends right after it leaves a shell running, before any re-list has named its card.
   */
  captureCards(): void {
    for (const [itemId, started] of this.#started) {
      started.cardId ??= this.host.commandCardId(started.threadId, itemId);
    }
  }

  /** Thread membership or state changed. */
  schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    // Coalesces a burst of notifications, and lets the session's routers show the card first.
    queueMicrotask(() => {
      this.#scheduled = false;
      void this.#refresh();
    });
  }

  async stop(taskId: string): Promise<void> {
    const transport = this.host.transport();
    if (!transport) throw new Error('Codex is not running.');
    if (taskId.startsWith(AGENT_PREFIX)) {
      await this.host.interruptThread(taskId.slice(AGENT_PREFIX.length));
    } else {
      const terminal = parseTerminalId(taskId);
      if (!terminal) throw new Error('Unknown Codex background task.');
      // `terminated` is no liveness signal; the re-list decides what remains.
      await transport.request('thread/backgroundTerminals/terminate', terminal);
    }
    this.schedule();
  }

  /** The attachment is gone: its threads, their terminals and any pending reads with it. */
  reset(): void {
    this.#generation++;
    this.#listed = new Map();
    this.#started.clear();
    this.#firstSeen.clear();
    this.#publish();
  }

  async #refresh(): Promise<void> {
    const generation = ++this.#generation;
    const transport = this.host.transport();
    const threads = this.host.threads();
    if (!transport) {
      this.#listed = new Map();
      this.#publish();
      return;
    }
    const listed = new Map<string, readonly ListedTerminal[]>();
    await Promise.all(threads.map(async thread => {
      try {
        listed.set(thread.id, await listTerminals(transport, thread.id));
      } catch {
        // A failed read keeps the last answer; an unloaded thread leaves the owned set on closure.
        listed.set(thread.id, this.#listed.get(thread.id) ?? []);
      }
    }));
    if (generation !== this.#generation) return;
    this.#listed = listed;
    const live = new Set([...listed.values()].flatMap(terminals => terminals.map(terminal => terminal.itemId)));
    for (const itemId of this.#started.keys()) {
      // A start the list has not caught up with stays until its turn is over.
      const started = this.#started.get(itemId)!;
      const turnRunning = threads.some(thread => thread.activeTurnId === started.turnId);
      if (!live.has(itemId) && !turnRunning) this.#started.delete(itemId);
    }
    this.#publish();
  }

  #publish(): void {
    const threads = this.host.threads();
    const byId = new Map(threads.map(thread => [thread.id, thread]));
    const agentTasks: ProviderBackgroundTask[] = [];
    for (const thread of threads) {
      if (thread.parentId === null || thread.activeTurnId === null) continue;
      const agent = this.host.describeAgent(thread.id);
      agentTasks.push({
        id: `${AGENT_PREFIX}${thread.id}`,
        kind: 'agent',
        description: agent?.description ?? thread.id,
        ...(parentAgent(thread, byId) ? { parentId: `${AGENT_PREFIX}${thread.parentId}` } : {}),
        ...(agent ? { toolCallId: agent.cardId } : {}),
        since: agent?.since ?? this.#seen(`${AGENT_PREFIX}${thread.id}`),
      });
    }
    const terminalTasks: ProviderBackgroundTask[] = [];
    for (const [threadId, terminals] of this.#listed) {
      const thread = byId.get(threadId);
      if (!thread) continue;
      for (const terminal of terminals) {
        const started = this.#started.get(terminal.itemId);
        if (started) started.cardId ??= this.host.commandCardId(threadId, terminal.itemId);
        // A command the running turn is still waiting on is that turn's work, not background work.
        if (started && thread.activeTurnId === started.turnId) continue;
        const cardId = started?.cardId ?? (thread.parentId !== null ? this.host.describeAgent(threadId)?.cardId : undefined);
        const id = `${TERMINAL_PREFIX}${threadId}:${terminal.processId}`;
        terminalTasks.push({
          id,
          kind: 'shell',
          description: started?.description ?? terminal.command,
          ...(thread.parentId !== null && thread.activeTurnId !== null ? { parentId: `${AGENT_PREFIX}${threadId}` } : {}),
          ...(cardId ? { toolCallId: cardId } : {}),
          since: started?.startedAt ?? this.#seen(id),
        });
      }
    }
    const projection = [...agentTasks, ...terminalTasks];
    const ids = new Set(projection.map(task => task.id));
    for (const id of this.#firstSeen.keys()) if (!ids.has(id)) this.#firstSeen.delete(id);
    this.#projection = projection;
    const key = JSON.stringify(projection);
    if (key === this.#projectionKey) return;
    this.#projectionKey = key;
    this.host.changed();
  }

  #seen(id: string): number {
    let since = this.#firstSeen.get(id);
    if (since === undefined) {
      since = Date.now();
      this.#firstSeen.set(id, since);
    }
    return since;
  }
}

/** Thread changes that can add or remove a terminal or a running agent. */
const THREAD_TRIGGERS = new Set(['turn/started', 'turn/completed', 'thread/status/changed', 'thread/closed', 'thread/started']);

function parentAgent(thread: CodexOwnedThread, byId: ReadonlyMap<string, CodexOwnedThread>): boolean {
  const parent = thread.parentId ? byId.get(thread.parentId) : undefined;
  return !!parent && parent.parentId !== null && parent.activeTurnId !== null;
}

function parseTerminalId(taskId: string): { threadId: string; processId: string } | null {
  if (!taskId.startsWith(TERMINAL_PREFIX)) return null;
  const rest = taskId.slice(TERMINAL_PREFIX.length);
  const separator = rest.lastIndexOf(':');
  return separator > 0 ? { threadId: rest.slice(0, separator), processId: rest.slice(separator + 1) } : null;
}

async function listTerminals(transport: CodexRPCTransport, threadId: string): Promise<ListedTerminal[]> {
  const terminals: ListedTerminal[] = [];
  let cursor: string | null = null;
  do {
    const page: { data: ListedTerminal[]; nextCursor: string | null } = await transport.request(
      'thread/backgroundTerminals/list', { threadId, ...(cursor ? { cursor } : {}) }, 5_000,
    );
    terminals.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return terminals;
}
