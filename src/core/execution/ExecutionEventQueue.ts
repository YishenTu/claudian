import { AsyncQueue } from '@/utils/AsyncQueue';

/**
 * Single-consumer async queue backing a provider execution run's event stream.
 *
 * The producer pushes events and closes the queue once the run is terminal.
 * A consumer that stops iterating while the queue is still open cancels the
 * run through `onEarlyReturn`; stopping after close (for example, breaking on
 * the terminal event) must not cancel unrelated provider work.
 */
export class ExecutionEventQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  readonly #queue = new AsyncQueue<T>();

  constructor(private readonly onEarlyReturn: () => void) {}

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }

  next(): Promise<IteratorResult<T>> {
    return this.#queue.next();
  }

  return(): Promise<IteratorResult<T>> {
    if (!this.#queue.closed) this.onEarlyReturn();
    this.close();
    return Promise.resolve({ done: true, value: undefined });
  }

  push(value: T): void {
    this.#queue.push(value);
  }

  close(): void {
    this.#queue.close('drain');
  }
}
