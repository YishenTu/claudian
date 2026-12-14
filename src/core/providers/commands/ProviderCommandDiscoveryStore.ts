import type { ProviderCommandDiscoveryResult } from './ProviderCommandDiscoveryResult';

export type ProviderCommandDiscoverySnapshot<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | ProviderCommandDiscoveryResult<T>;

export interface ProviderCommandDiscoverySource<T> {
  getSnapshot(): ProviderCommandDiscoverySnapshot<T>;
  load(): Promise<ProviderCommandDiscoveryResult<T>>;
  retry(): Promise<ProviderCommandDiscoveryResult<T>>;
  subscribe(listener: () => void): () => void;
  watch?(signal: AbortSignal): void;
}

export interface ProviderCommandDiscoveryController<T>
  extends ProviderCommandDiscoverySource<T> {
  invalidate(): void;
  dispose(): void;
}

export interface ProviderCommandDiscoveryStoreOptions {
  /** Synchronous identity of the context whose commands the consumer can display. */
  getContextKey?: () => string;
  watchChanges?(signal: AbortSignal, onChange: () => void): Promise<void>;
  /** Evicts upstream discovery state before retry observers can start a new load. */
  onBeforeRetry?: () => void;
  /** Re-resolves the deadline for each load; null delegates the bound to the loader. */
  resolveTimeoutMs?: () => number | null | undefined;
  timeoutMs?: number;
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 8_000;

function cloneResult<T>(
  result: ProviderCommandDiscoveryResult<T>,
): ProviderCommandDiscoveryResult<T> {
  if (result.status !== 'ready') {
    return result;
  }

  return {
    status: 'ready',
    items: [...result.items] as [T, ...T[]],
  };
}

type Discovery<T> =
  | { phase: 'idle' }
  | { phase: 'settled'; key: string | undefined; result: ProviderCommandDiscoveryResult<T> }
  | {
      phase: 'loading';
      key: string | undefined;
      controller: AbortController;
      promise: Promise<ProviderCommandDiscoveryResult<T>>;
      // A watch refresh keeps the current menu available.
      snapshot: ProviderCommandDiscoverySnapshot<T>;
    };

export class ProviderCommandDiscoveryStore<T>
implements ProviderCommandDiscoveryController<T> {
  private discovery: Discovery<T> = { phase: 'idle' };
  private watchLease: { readonly signal: AbortSignal; stop(): void } | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly onBeforeRetry: (() => void) | undefined;
  private readonly resolveTimeoutMs: (() => number | null | undefined) | undefined;
  private readonly timeoutMs: number;

  constructor(
    private readonly loader: (
      signal: AbortSignal,
    ) => Promise<ProviderCommandDiscoveryResult<T>>,
    private readonly options: ProviderCommandDiscoveryStoreOptions = {},
  ) {
    this.onBeforeRetry = options.onBeforeRetry;
    this.resolveTimeoutMs = options.resolveTimeoutMs;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  }

  getSnapshot(): ProviderCommandDiscoverySnapshot<T> {
    const state = this.discovery;
    if (state.phase === 'idle' || state.key !== this.options.getContextKey?.()) return { status: 'idle' };
    const snapshot = state.phase === 'settled' ? state.result : state.snapshot;
    return snapshot.status === 'ready' ? cloneResult(snapshot) : snapshot;
  }

  load(): Promise<ProviderCommandDiscoveryResult<T>> {
    return this.#load();
  }

  #load(retained?: ProviderCommandDiscoverySnapshot<T>): Promise<ProviderCommandDiscoveryResult<T>> {
    const key = this.options.getContextKey?.();
    const previous = this.discovery;
    if (previous.phase !== 'idle' && previous.key === key) {
      if (previous.phase === 'loading') return previous.promise;
      if (!retained) return Promise.resolve(cloneResult(previous.result));
    }
    if (previous.phase === 'loading') previous.controller.abort();

    const controller = new AbortController();
    const promise = this.#loadWithTimeout(controller)
      .catch((): ProviderCommandDiscoveryResult<T> => ({
        status: 'error',
        message: 'Could not load provider commands',
        retryable: true,
      }))
      .then((result): ProviderCommandDiscoveryResult<T> => {
        const current = this.options.getContextKey?.() === key;
        if (this.discovery.phase === 'loading' && this.discovery.controller === controller) {
          this.discovery = current ? { phase: 'settled', key, result: cloneResult(result) } : { phase: 'idle' };
          this.notify();
        }
        return current || result.status === 'error' ? cloneResult(result) : { status: 'empty' };
      });

    this.discovery = {
      phase: 'loading', key, controller, promise,
      snapshot: retained ?? { status: 'loading' },
    };
    if (!retained) this.notify();
    return promise;
  }

  retry(): Promise<ProviderCommandDiscoveryResult<T>> {
    this.onBeforeRetry?.();
    this.invalidate();
    return this.load();
  }

  watch(signal: AbortSignal): void {
    this.watchLease?.stop();
    if (!this.options.watchChanges || signal.aborted) return;
    const controller = new AbortController();
    const lease = {
      signal,
      stop: (): void => {
        controller.abort();
        signal.removeEventListener('abort', lease.stop);
        if (this.watchLease === lease) this.watchLease = null;
      },
    };
    this.watchLease = lease;
    signal.addEventListener('abort', lease.stop, { once: true });
    const ownedSignal = AbortSignal.any([signal, controller.signal]);
    void this.options.watchChanges?.(ownedSignal, () => {
      if (ownedSignal.aborted) return;
      const refresh = (): void => {
        if (ownedSignal.aborted) return;
        const snapshot = this.getSnapshot();
        this.onBeforeRetry?.();
        void this.#load(snapshot.status === 'idle' ? undefined : snapshot);
      };
      // A coalescing provider must finish its current read before an invalidation starts a fresh one.
      if (this.discovery.phase === 'loading') {
        void this.discovery.promise.then(() => { if (this.discovery.phase !== 'loading') refresh(); });
      } else {
        refresh();
      }
    }).catch(() => undefined);
    // A provider transition can end this operation while the menu still requests observation.
    // Keep its caller lease so explicit context invalidation can renew it until the menu closes.
  }

  dispose(): void {
    this.watchLease?.stop();
    this.listeners.clear();
    this.invalidate();
  }

  invalidate(): void {
    const signal = this.watchLease?.signal;
    if (signal) this.watch(signal);
    const previous = this.discovery;
    this.discovery = { phase: 'idle' };
    if (previous.phase === 'loading') previous.controller.abort();
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async #loadWithTimeout(
    abortController: AbortController,
  ): Promise<ProviderCommandDiscoveryResult<T>> {
    const resolvedTimeoutMs = this.resolveTimeoutMs?.();
    const timeoutMs = resolvedTimeoutMs === undefined
      ? this.timeoutMs
      : resolvedTimeoutMs;
    if (timeoutMs === null) {
      return await this.loader(abortController.signal);
    }

    let timeoutId: number | null = null;
    const timeout = new Promise<ProviderCommandDiscoveryResult<T>>(resolve => {
      timeoutId = window.setTimeout(() => {
        resolve({
          status: 'error',
          message: 'Provider command discovery timed out',
          retryable: true,
        });
        abortController.abort();
      }, timeoutMs);
    });

    try {
      return await Promise.race([this.loader(abortController.signal), timeout]);
    } finally {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // One consumer must not prevent other discovery observers from updating.
      }
    }
  }
}
