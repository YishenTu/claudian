import { randomUUID } from 'node:crypto';

import type { ProviderBackgroundTurnCompletionReason, ProviderSessionEvent } from '@/core/execution';
import {
  ACPExecutionEventNormalizer,
  type ACPNormalizedUpdate,
  type ACPSessionNotification,
  type ACPToolStreamAdapter,
  buildACPUsageInfo,
} from '@/providers/acp';

import { nameGrokReplyAfterPrompt } from '../history/GrokHistoryStore';
import type { GrokHookNotice } from '../normalization/GrokHookNotice';

export interface GrokWakeTurnOptions {
  readonly notify: (event: ProviderSessionEvent) => void;
  readonly providerSessionId: string | undefined;
  readonly sessionInstanceId: string;
  readonly toolStreamAdapter: ACPToolStreamAdapter;
}

/**
 * A turn Grok starts on its own once background work completes, under a prompt id it chose
 * (`task-completed-<taskId>`, with a `#<uuid>` suffix on Grok Build unified). It ends on Grok's `turn_completed`
 * for that id.
 */
export class GrokWakeTurn {
  readonly turnId = randomUUID();
  readonly #closed = new AbortController();
  readonly #normalizer: ACPExecutionEventNormalizer;
  /** Calls this turn streamed; Grok omits the prompt id on a call's first progress update. */
  readonly #toolCallIds = new Set<string>();
  /** The reply's id, once Grok names the reminder that opens the turn: the id a load restores the reply under. */
  #replyId: string | undefined;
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

  /** Names the reply after the hidden reminder Grok Build unified opens the turn with. */
  nameReplyAfterPrompt(promptMessageId: string): void {
    this.#replyId ??= nameGrokReplyAfterPrompt(promptMessageId);
  }

  /** Shows what Grok was told to start the turn, as other providers show their task notifications. */
  showTaskNotification(content: string): void {
    if (this.signal.aborted) return;
    this.options.notify({ content, scope: this.#nextScope(), type: 'task_notification' });
  }

  /** Shows what a hook reported during the turn. */
  showNotice(notice: GrokHookNotice): void {
    if (this.signal.aborted) return;
    this.options.notify({ ...notice, scope: this.#nextScope(), type: 'notice' });
  }

  handleUpdate(update: ACPSessionNotification['update']): ACPNormalizedUpdate | undefined {
    if (this.signal.aborted) return undefined;
    if (update.sessionUpdate === 'tool_call') this.#toolCallIds.add(update.toolCallId);
    if (update.sessionUpdate === 'agent_message_chunk' && this.#replyId) update = { ...update, messageId: this.#replyId };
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
