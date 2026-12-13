interface RefreshRequest {
  readonly contextKey?: string;
  readonly transitionOwner: boolean;
}

interface RunningRefresh<T> extends RefreshRequest {
  readonly controller: AbortController;
  readonly completion: Promise<T>;
}

/**
 * One publishable discovery per catalog. A transition owner can replace an ordinary probe.
 * The same signal cancels native work and fences its result through the settings transaction.
 */
export class CatalogRefresh<T> {
  #current: RunningRefresh<T> | null = null;

  async run(request: RefreshRequest, discover: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let current = this.#current;
    if (!current || current.contextKey !== request.contextKey || (request.transitionOwner && !current.transitionOwner)) {
      this.cancel();
      const controller = new AbortController();
      current = { ...request, controller, completion: discover(controller.signal) };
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
