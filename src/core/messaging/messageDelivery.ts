/** How a message reaches a recipient; omitted means queue. */
export type MessageSendMode = 'steer' | 'interrupt';

/** `started` and `queued` report mailbox admission, never provider acceptance or completion. */
export type MessageDeliveryStatus = 'started' | 'queued';

/**
 * A send's outcome: mailbox admission, or `steered` (accepted into the running turn), `uncertain`
 * (a steer that may have arrived; never resent), `interrupted` (running work stopped; any message is
 * next) or `idle` (an interrupt without a message found nothing running).
 */
export type MessageSendStatus = MessageDeliveryStatus | 'steered' | 'uncertain' | 'interrupted' | 'idle';

export interface UndeliveredMessageCount {
  readonly sessionId: string;
  count: number;
}
