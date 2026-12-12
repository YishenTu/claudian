import { randomUUID } from 'node:crypto';

import type { ProviderExecutionEvent, ProviderExecutionRun } from '@/core/execution';

export type WithoutScope<T> = T extends unknown ? Omit<T, 'scope'> : never;

export class FakeExecutionRun implements ProviderExecutionRun {
  readonly executionId = randomUUID();
  readonly turnId = randomUUID();
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  private readonly queue = new FakeEventQueue<ProviderExecutionEvent>();
  private sequence = 0;

  constructor(
    private readonly sessionInstanceId: string,
    private readonly onCancel: () => void,
  ) {
    this.events = this.queue;
  }

  emit(event: WithoutScope<ProviderExecutionEvent>): void {
    this.queue.push({ ...event, scope: this.scope() } as ProviderExecutionEvent);
  }

  finish(event: WithoutScope<ProviderExecutionEvent>): void {
    this.emit(event);
    this.queue.end();
  }

  cancel(): void {
    this.onCancel();
  }

  private scope() {
    this.sequence++;
    return this.currentScope();
  }

  currentScope() {
    return {
      executionId: this.executionId,
      kind: 'requested' as const,
      sequence: this.sequence,
      sessionInstanceId: this.sessionInstanceId,
      turnId: this.turnId,
    };
  }
}

interface WaitingReader<T> {
  resolve(result: IteratorResult<T>): void;
  reject(error: unknown): void;
}

/** An external provider can supply queued events even after termination has been reported. */
export class FakeEventQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private readonly values: T[] = [];
  private state:
    | { phase: 'open'; readers: WaitingReader<T>[] }
    | { phase: 'ended' }
    | { phase: 'failed'; error: unknown } = { phase: 'open', readers: [] };

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.values.length) return { done: false, value: this.values.shift()! };
    const state = this.state;
    if (state.phase === 'failed') throw state.error;
    if (state.phase === 'ended') return { done: true, value: undefined };
    return new Promise((resolve, reject) => state.readers.push({ resolve, reject }));
  }

  push(value: T): void {
    const reader = this.state.phase === 'open' && this.state.readers.shift();
    if (reader) reader.resolve({ done: false, value });
    else this.values.push(value);
  }

  end(): void {
    if (this.state.phase !== 'open') return;
    const { readers } = this.state;
    this.state = { phase: 'ended' };
    for (const reader of readers) reader.resolve({ done: true, value: undefined });
  }

  fail(error: unknown): void {
    const state = this.state;
    this.state = { phase: 'failed', error };
    if (state.phase === 'open') {
      for (const reader of state.readers) reader.reject(error);
    }
  }
}
