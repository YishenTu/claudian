import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import { AsyncQueue } from '@/utils/AsyncQueue';

/** The execution strategy owns turn admission; this channel preserves native input identity. */
export class MessageChannel implements AsyncIterable<SDKUserMessage> {
  readonly #queue = new AsyncQueue<SDKUserMessage>();

  enqueue(message: SDKUserMessage): void {
    if (!this.#queue.push(message)) throw new Error('MessageChannel is closed');
  }

  close(): void {
    this.#queue.close('discard');
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return { next: () => this.#queue.next() };
  }
}
