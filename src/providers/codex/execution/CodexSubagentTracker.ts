import { t } from '@/i18n/i18n';

import type { StreamChunk, SubagentInfo } from '../../../core/types';
import { applyCodexSubagentActivity } from '../normalization/codexSubagentActivity';
import type { SubAgentActivityItem, Thread, Turn } from '../runtime/codexAppServerTypes';
import { CodexNotificationRouter } from '../runtime/CodexNotificationRouter';
import { describeAutoReview, describeReviewAction, isReportedReview } from '../runtime/notifications/codexAutoReview';

interface TrackedAgent {
  info: SubagentInfo;
  parentTurnId: string;
  agentPath: string;
  nativeTurnId?: string;
  pendingInteraction?: { id: string; parentTurnId: string };
  revision: number;
  readGeneration: number;
  seen: Set<string>;
  router?: CodexNotificationRouter;
}

/** Session-owned child state. Native notifications are authoritative; reads only hydrate it. */
export class CodexSubagentTracker {
  private readonly agents = new Map<string, TrackedAgent>();

  constructor(
    private readonly publish: (info: SubagentInfo) => void,
    private readonly readThread: (id: string) => Promise<Thread>,
    private readonly workingDirectory?: () => string,
  ) {}

  threadClosed(threadId: string): void {
    const agent = this.agents.get(threadId);
    if (!agent) return;
    agent.revision++;
    agent.info = { ...agent.info, status: agent.info.status === 'running' ? 'error' : agent.info.status, completedAt: Date.now() };
    this.publish({ ...agent.info });
  }

  clear(): void { this.agents.clear(); }

  /** The spawn card and label of a child thread's agent, once its activity has been seen. */
  describe(threadId: string): { cardId: string; description: string; since?: number } | undefined {
    const info = this.agents.get(threadId)?.info;
    return info ? { cardId: info.id, description: info.description, ...(info.startedAt ? { since: info.startedAt } : {}) } : undefined;
  }

  /** The card a child's command item is shown as inside its agent's card. */
  commandCardId(threadId: string, itemId: string): string | undefined {
    return this.agents.get(threadId)?.router?.commandCardId(itemId);
  }

  seed(thread: Thread): void {
    for (const turn of thread.turns) {
      for (const item of turn.items) {
        // A child's message back to this thread targets the parent, not a new child.
        if (item.type === 'subAgentActivity' && item.agentThreadId !== thread.id) this.activity(item, turn.id, false);
      }
    }
  }

  activity(item: SubAgentActivityItem, parentTurnId: string, hydrate = true): void {
    let agent = this.agents.get(item.agentThreadId);
    if (agent?.seen.has(item.id)) return;
    if (hydrate && agent && item.kind === 'completed' && agent.parentTurnId !== parentTurnId
      && agent.pendingInteraction?.parentTurnId !== parentTurnId) return;
    if (!agent) {
      agent = {
        info: {
          id: item.id, agentId: item.agentThreadId, lifecycleSource: 'session',
          description: item.agentPath, status: 'running', mode: 'sync',
          isExpanded: false, toolCalls: [],
        },
        parentTurnId, agentPath: item.agentPath, revision: 0, readGeneration: 0, seen: new Set(),
      };
      this.agents.set(item.agentThreadId, agent);
    }
    agent.seen.add(item.id);
    if (item.kind === 'interacted') {
      agent.pendingInteraction = { id: item.id, parentTurnId };
      // An idle message starts no work. Seeded state cannot replace hydrated raw-only tools.
      if (agent.info.status !== 'running') return;
    }
    else if (item.kind === 'started') agent.parentTurnId = parentTurnId;
    else if (agent.pendingInteraction?.parentTurnId === parentTurnId && agent.parentTurnId !== parentTurnId) {
      this.beginInvocation(agent);
    }
    agent.revision += 1;
    agent.info = applyCodexSubagentActivity(item, agent.info, Date.now());
    if (hydrate) {
      this.publish({ ...agent.info });
      void this.hydrate(item.agentThreadId, agent);
    }
  }

  /**
   * Activity a child thread records about another agent. Only its own descendants are its
   * subagents; messages to its parent or siblings target agents this tracker already owns.
   */
  childActivity(sourceThreadId: string, item: SubAgentActivityItem, turnId: string): void {
    const source = this.agents.get(sourceThreadId);
    if (source && item.agentPath.startsWith(`${source.agentPath}/`)) this.activity(item, turnId);
  }

  turnStarted(threadId: string, turnId: string): boolean {
    const agent = this.agents.get(threadId);
    if (!agent) return false;
    if (agent.seen.has(`turn:${turnId}`)) return true;
    agent.seen.add(`turn:${turnId}`);
    this.beginInvocation(agent);
    agent.nativeTurnId = turnId;
    agent.revision += 1;
    agent.router = undefined;
    agent.info = { ...agent.info, status: 'running', toolCalls: [], result: undefined, startedAt: Date.now(), completedAt: undefined };
    this.publish({ ...agent.info });
    void this.hydrate(threadId, agent);
    return true;
  }

  private beginInvocation(agent: TrackedAgent): void {
    const pending = agent.pendingInteraction;
    if (!pending) return;
    agent.parentTurnId = pending.parentTurnId;
    agent.pendingInteraction = undefined;
    agent.nativeTurnId = undefined;
    agent.router = undefined;
    agent.info = {
      id: pending.id, agentId: agent.info.agentId, lifecycleSource: 'session',
      description: agent.info.description, mode: 'sync', isExpanded: false,
      status: 'running', toolCalls: [], startedAt: Date.now(),
    };
  }

  turnCompleted(threadId: string, turn: Turn): boolean {
    const agent = this.agents.get(threadId);
    if (!agent) return false;
    if (agent.nativeTurnId && agent.nativeTurnId !== turn.id) return true;
    agent.nativeTurnId = turn.id;
    agent.revision += 1;
    this.replayTurn(agent, turn);
    agent.info = { ...agent.info, ...getCodexChildTurnOutcome(turn) };
    this.publish({ ...agent.info });
    return true;
  }

  handleNotification(threadId: string, turnId: string, method: string, params: unknown): boolean {
    const agent = this.agents.get(threadId);
    if (!agent) return false;
    if (agent.nativeTurnId && agent.nativeTurnId !== turnId) return true;
    agent.nativeTurnId = turnId;
    this.routerFor(agent).handleNotification(method, params);
    return true;
  }

  private routerFor(agent: TrackedAgent): CodexNotificationRouter {
    return agent.router ??= new CodexNotificationRouter(
      chunk => this.applyToolChunk(agent, chunk), this.workingDirectory?.(), true, (phase, event) => {
        const id = `auto-review:${event.reviewId}`;
        if (phase === 'completed' && !isReportedReview(event)) {
          this.removeTool(agent, id);
          return;
        }
        const action = describeReviewAction(event.action);
        const description = phase === 'completed' ? action : t('chat.approval.review.inProgress', { action });
        this.applyToolChunk(agent, { type: 'tool_use', id, name: 'auto_review', input: { description } });
        if (phase === 'completed') {
          this.applyToolChunk(agent, { type: 'tool_result', id, content: describeAutoReview(event, false), isError: true });
        }
      },
    );
  }

  private removeTool(agent: TrackedAgent, id: string): void {
    const tools = agent.info.toolCalls.filter(tool => tool.id !== id);
    if (tools.length === agent.info.toolCalls.length) return;
    agent.revision += 1;
    agent.info = { ...agent.info, toolCalls: tools };
    this.publish({ ...agent.info });
  }

  private applyToolChunk(agent: TrackedAgent, chunk: StreamChunk): void {
    if (chunk.type !== 'tool_use' && chunk.type !== 'tool_result' && chunk.type !== 'tool_output') return;
    const tools = [...agent.info.toolCalls];
    const index = tools.findIndex(tool => tool.id === chunk.id);
    if (chunk.type === 'tool_use') {
      const previous = tools[index];
      const tool = { ...previous, id: chunk.id, name: chunk.name, input: chunk.input,
        status: previous?.status ?? 'running' as const, providerPayload: chunk.providerPayload ?? previous?.providerPayload };
      if (index < 0) tools.push(tool);
      else tools[index] = tool;
    } else {
      if (index < 0) return;
      tools[index] = { ...tools[index], result: chunk.type === 'tool_output' ? (tools[index].result ?? '') + chunk.content : chunk.content,
        ...(chunk.type === 'tool_result' ? { status: chunk.isError ? 'error' as const : 'completed' as const,
          webSearchResults: chunk.resultDetails?.webSearchResults ?? tools[index].webSearchResults,
          providerPayload: { ...tools[index].providerPayload, ...chunk.providerPayload } } : {}) };
    }
    agent.revision += 1;
    agent.info = { ...agent.info, toolCalls: tools };
    this.publish({ ...agent.info });
  }

  private replayTurn(agent: TrackedAgent, turn: Turn): void {
    const router = this.routerFor(agent);
    for (const item of turn.items) {
      router.handleNotification('status' in item && item.status === 'inProgress' ? 'item/started' : 'item/completed', {
        threadId: agent.info.agentId, turnId: turn.id, item,
      });
    }
    if (turn.status !== 'inProgress') router.handleNotification('turn/completed', { threadId: agent.info.agentId, turn });
  }

  private async hydrate(threadId: string, agent: TrackedAgent): Promise<void> {
    const revision = agent.revision;
    const readGeneration = ++agent.readGeneration;
    try {
      const thread = await this.readThread(threadId);
      if (this.agents.get(threadId) !== agent || agent.readGeneration !== readGeneration || thread.id !== threadId) return;
      const details = [thread.agentRole, thread.model, thread.reasoningEffort].filter(Boolean);
      const label = thread.agentNickname ?? agent.agentPath;
      const turn = thread.turns.at(-1);
      const currentLifecycle = agent.revision === revision;
      if (currentLifecycle && turn?.status === 'inProgress') {
        agent.nativeTurnId = turn.id;
      }
      const canHydrateTurn = currentLifecycle && turn && (!agent.nativeTurnId || agent.nativeTurnId === turn.id)
        && (agent.info.status !== 'running' || turn.status === 'inProgress');
      if (canHydrateTurn) this.replayTurn(agent, turn);
      agent.info = {
        ...agent.info,
        description: details.length ? `${label} (${details.join(', ')})` : label,
        ...(canHydrateTurn ? getCodexChildTurnOutcome(turn) : {}),
      };
      this.publish({ ...agent.info });
    } catch {
      // A child can finish before it becomes readable. Preserve the native lifecycle state.
    }
  }
}

export function getCodexChildTurnOutcome(turn: Turn): Pick<SubagentInfo, 'status' | 'result'> {
  const finalText = turn.items.filter(item => item.type === 'agentMessage'
    && item.phase === 'final_answer').map(item => item.type === 'agentMessage' ? item.text : '').join('\n\n');
  // Native clients also accept an unphased last message when the turn completed.
  const unphased = turn.status === 'completed'
    ? turn.items.filter(item => item.type === 'agentMessage' && item.phase == null).at(-1)
    : undefined;
  const result = finalText || (unphased?.type === 'agentMessage' ? unphased.text : undefined);
  return {
    // Codex reports a child turn any stop ended as interrupted: the agent's own Stop or the main Stop.
    status: turn.status === 'inProgress' ? 'running' : turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'cancelled' : 'error',
    result: result || turn.error?.message || undefined,
  };
}
