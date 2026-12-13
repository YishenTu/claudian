import type { ProviderId } from '@/core/providers/types';
import type { SubagentInfo, ToolCallInfo } from '@/core/types';
import type { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';

export interface SubagentHistoryRecoveryRequest {
  readonly providerId: ProviderId;
  readonly providerSessionId: string;
  readonly subagentId: string;
}

export interface AsyncSubagentHistoryRecoveryDeps {
  subagentManager: SubagentManager;
  getProviderId: () => ProviderId;
  getProviderSessionId: () => string | null;
  loadSubagentToolCalls: (
    request: SubagentHistoryRecoveryRequest,
  ) => Promise<ToolCallInfo[] | undefined>;
  loadSubagentFinalResult: (
    request: SubagentHistoryRecoveryRequest,
  ) => Promise<string | null | undefined>;
  enqueueBackgroundWork: (work: () => Promise<void>) => Promise<void> | null;
  persistConversation: () => Promise<void>;
  onWorkChanged?: () => void;
}

const ASYNC_SUBAGENT_RESULT_RETRY_DELAYS_MS = [
  200,
  600,
  1500,
] as const;

/**
 * Recovers a finished async subagent's nested tools and final result from provider history,
 * retrying the final result while the transcript catches up. Every await revalidates that the
 * same provider session still owns the subagent.
 */
export class AsyncSubagentHistoryRecovery {
  // A retired owner can no longer accept history reads or retries.
  private timers: Set<number> | null = new Set();

  constructor(private readonly deps: AsyncSubagentHistoryRecoveryDeps) {}

  get hasPendingWork(): boolean { return !!this.timers?.size; }

  dispose(): void {
    if (!this.timers) return;
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers = null;
  }

  async recover(subagent: SubagentInfo | undefined, providerSessionId?: string): Promise<void> {
    if (!this.timers || !this.#canRecover(subagent)) return;
    const ownerSessionId = providerSessionId ?? this.deps.getProviderSessionId();
    if (!ownerSessionId) return;
    await this.#hydrate(subagent, {
      providerId: this.deps.getProviderId(),
      providerSessionId: ownerSessionId,
      subagentId: subagent.agentId,
    }, 0);
  }

  async #hydrate(subagent: SubagentInfo, request: SubagentHistoryRecoveryRequest, attempt: number): Promise<void> {
    if (!this.#canRecover(subagent) || !this.#owns(subagent, request)) return;
    let changed = false;
    if (attempt === 0 && !subagent.toolCalls?.length) {
      const tools = await this.deps.loadSubagentToolCalls(request);
      if (tools === undefined || !this.#owns(subagent, request)) return;
      if (tools.length > 0) {
        this.deps.subagentManager.applyRecoveredData(subagent, { toolCalls: tools });
        changed = true;
      }
    }

    const result = await this.deps.loadSubagentFinalResult(request);
    if (!this.#owns(subagent, request)) return;
    if (result?.trim() && result !== subagent.result) {
      this.deps.subagentManager.applyRecoveredData(subagent, { result });
      changed = true;
    }
    if (changed) {
      this.deps.subagentManager.refreshAsyncSubagent(subagent);
      // The stream persists the initial attempt. A later history read owns its own write.
      if (attempt > 0) await this.deps.persistConversation();
    }
    // Undefined means this provider has no recovery service. An empty result may still arrive.
    if (result === undefined || result?.trim()) return;
    const delay = ASYNC_SUBAGENT_RESULT_RETRY_DELAYS_MS[attempt];
    if (delay === undefined || !this.timers) return;
    const timer = window.setTimeout(() => {
      this.timers?.delete(timer);
      const work = () => this.#hydrate(subagent, request, attempt + 1);
      void this.deps.enqueueBackgroundWork(work)?.catch(() => undefined);
      this.deps.onWorkChanged?.();
    }, delay);
    this.timers.add(timer);
  }

  #canRecover(
    subagent: SubagentInfo | undefined,
  ): subagent is SubagentInfo & { agentId: string } {
    if (!subagent || subagent.mode !== 'async' || !subagent.agentId) return false;
    const status = subagent.asyncStatus ?? subagent.status;
    return status === 'completed' || status === 'error' || status === 'cancelled';
  }

  #owns(subagent: SubagentInfo, request: SubagentHistoryRecoveryRequest): boolean {
    return this.timers !== null
      && this.deps.getProviderId() === request.providerId
      && this.deps.getProviderSessionId() === request.providerSessionId
      && this.deps.subagentManager.getByTaskId(subagent.id) === subagent;
  }
}
