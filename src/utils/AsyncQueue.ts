type Reader<T> = (result: IteratorResult<T>) => void;

/** A FIFO can have queued values or waiting reads, never both. Only a draining close keeps queued values. */
export class AsyncQueue<T> {
  #state:
    | { phase: 'open' | 'closed'; values: T[] }
    | { phase: 'waiting'; readers: Reader<T>[] } = { phase: 'open', values: [] };

  get closed(): boolean {
    return this.#state.phase === 'closed';
  }

  push(value: T): boolean {
    const state = this.#state;
    if (state.phase === 'closed') return false;
    if (state.phase === 'waiting') {
      const read = state.readers.shift()!;
      if (!state.readers.length) this.#state = { phase: 'open', values: [] };
      read({ value, done: false });
    } else {
      state.values.push(value);
    }
    return true;
  }

  next(): Promise<IteratorResult<T>> {
    const state = this.#state;
    if (state.phase === 'waiting') return new Promise(resolve => state.readers.push(resolve));
    if (state.values.length) return Promise.resolve({ value: state.values.shift()!, done: false });
    if (state.phase === 'closed') return Promise.resolve({ value: undefined, done: true });
    return new Promise(resolve => { this.#state = { phase: 'waiting', readers: [resolve] }; });
  }

  close(mode: 'discard' | 'drain'): void {
    const state = this.#state;
    if (state.phase === 'closed') return;
    const values = state.phase === 'open' && mode === 'drain' ? state.values : [];
    this.#state = { phase: 'closed', values };
    if (state.phase === 'waiting') {
      for (const read of state.readers) read({ value: undefined, done: true });
    }
  }
}
