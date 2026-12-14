interface RunningRefresh<T> {
  readonly contextKey?: string;
  readonly controller: AbortController;
  readonly completion: Promise<T>;
}

/**
 * Callers share native discovery until cancellation or a change of runtime context.
 * The same signal cancels native work and fences its result through the settings transaction.
 */
export class CatalogRefresh<T> {
  #current: RunningRefresh<T> | null = null;

  async run(discover: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, contextKey?: string): Promise<T> {
    let current = this.#current;
    if (!current || current.contextKey !== contextKey) {
      this.cancel();
      const controller = new AbortController();
      current = { contextKey, controller, completion: discover(controller.signal) };
      this.#current = current;
    }

    const cancel = () => {
      if (this.#current === current) this.cancel();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      return await current.completion;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (this.#current === current) this.#current = null;
    }
  }

  cancel(): void {
    const current = this.#current;
    this.#current = null;
    current?.controller.abort();
  }
}
