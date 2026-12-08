import { randomUUID } from 'node:crypto';

import type { ProviderExecutionEvent, ProviderExecutionRun } from '@/core/execution';

export type WithoutScope<T> = T extends unknown ? Omit<T, 'scope'> : never;

export class FakeExecutionRun implements ProviderExecutionRun {
  readonly executionId = randomUUID();
  readonly turnId = randomUUID();
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  private readonly queue = new EventQueue<ProviderExecutionEvent>();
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
    this.queue.close();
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

class EventQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private closed = false;
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ done: false, value });
    if (this.closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise(resolve => this.waiters.push(resolve));
  }

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }
}
