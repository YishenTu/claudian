import { randomUUID } from 'node:crypto';

import type { ProviderBackgroundTurnCompletionReason, ProviderSessionEvent } from '@/core/execution';
import {
  ACPExecutionEventNormalizer,
  type ACPNormalizedUpdate,
  type ACPSessionNotification,
  type ACPToolStreamAdapter,
  buildACPUsageInfo,
} from '@/providers/acp';

export interface GrokWakeTurnOptions {
  readonly notify: (event: ProviderSessionEvent) => void;
  readonly providerSessionId: string | undefined;
  readonly sessionInstanceId: string;
  readonly toolStreamAdapter: ACPToolStreamAdapter;
}

/**
 * A turn Grok starts on its own once background work completes, under a prompt id it chose
 * (`task-completed-<taskId>`). It ends on Grok's `turn_completed` for that id.
 */
export class GrokWakeTurn {
  readonly turnId = randomUUID();
  readonly #closed = new AbortController();
  readonly #normalizer: ACPExecutionEventNormalizer;
  /** Calls this turn streamed; Grok omits the prompt id on a call's first progress update. */
  readonly #toolCallIds = new Set<string>();
  #sequence = 0;

  constructor(readonly promptId: string, private readonly options: GrokWakeTurnOptions) {
    this.#normalizer = new ACPExecutionEventNormalizer({
      mapUsage: usage => buildACPUsageInfo({ contextWindow: usage }),
      scope: { kind: 'background', sessionInstanceId: options.sessionInstanceId, turnId: this.turnId },
      toolStreamAdapter: options.toolStreamAdapter,
    });
    options.notify({ providerSessionId: options.providerSessionId, scope: this.#nextScope(), type: 'background_turn_started' });
  }

  /** Aborts once the turn has closed, dismissing approvals and questions it still shows. */
  get signal(): AbortSignal {
    return this.#closed.signal;
  }

  ownsToolCall(toolCallId: string): boolean {
    return this.#toolCallIds.has(toolCallId);
  }

  handleUpdate(update: ACPSessionNotification['update']): ACPNormalizedUpdate | undefined {
    if (this.signal.aborted) return undefined;
    if (update.sessionUpdate === 'tool_call') this.#toolCallIds.add(update.toolCallId);
    const { events, metadata } = this.#normalizer.normalize(update);
    // The turn's start and completion share its sequence, so it numbers the normalized events itself.
    for (const event of events) this.options.notify({ ...event, scope: this.#nextScope() });
    return metadata;
  }

  close(reason: ProviderBackgroundTurnCompletionReason): void {
    if (this.signal.aborted) return;
    this.#closed.abort();
    this.#normalizer.dispose();
    this.options.notify({
      providerSessionId: this.options.providerSessionId,
      reason,
      scope: this.#nextScope(),
      type: 'background_turn_completed',
    });
  }

  #nextScope() {
    return { kind: 'background' as const, sequence: ++this.#sequence, sessionInstanceId: this.options.sessionInstanceId, turnId: this.turnId };
  }
}
