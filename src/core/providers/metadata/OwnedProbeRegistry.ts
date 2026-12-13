import { AsyncDisposal } from '@/utils/AsyncDisposal';

import { throwIfAborted, toAbortError } from '../../../utils/abort';

export interface OwnedProbeRegistryOptions<TResource> {
  readonly abortMessage?: string;
  readonly dispose: (resource: TResource) => Promise<void> | void;
  readonly unavailableError?: () => Error;
}

export interface OwnedProbeOperation<TResource, TResult> {
  readonly create: (signal: AbortSignal) => Promise<TResource> | TResource;
  readonly initialize?: (
    resource: TResource,
    signal: AbortSignal,
  ) => Promise<void> | void;
  readonly query: (
    resource: TResource,
    signal: AbortSignal,
  ) => Promise<TResult>;
}

interface ActiveProbe<TResource> {
  state:
    | { phase: 'creating' }
    | { phase: 'owned'; resource: TResource }
    | { phase: 'releasing'; promise: Promise<void> };
  readonly completion: Promise<void>;
  readonly controller: AbortController;
  resolveCompletion(): void;
}

const DEFAULT_ABORT_MESSAGE = 'Provider metadata probe aborted';

export class OwnedProbeRegistry<TResource> {
  private readonly abortMessage: string;
  private readonly activeProbes = new Set<ActiveProbe<TResource>>();
  private readonly disposal = new AsyncDisposal();

  constructor(private readonly options: OwnedProbeRegistryOptions<TResource>) {
    this.abortMessage = options.abortMessage ?? DEFAULT_ABORT_MESSAGE;
  }

  async run<TResult>(
    operation: OwnedProbeOperation<TResource, TResult>,
    callerSignal?: AbortSignal,
  ): Promise<TResult> {
    if (this.disposal.started) throw this.#createUnavailableError();
    throwIfAborted(callerSignal, this.abortMessage);

    let resolveCompletion!: () => void;
    const entry: ActiveProbe<TResource> = {
      state: { phase: 'creating' },
      completion: new Promise(resolve => { resolveCompletion = resolve; }),
      controller: new AbortController(),
      resolveCompletion: () => resolveCompletion(),
    };
    const onAbort = (): void => {
      entry.controller.abort(toAbortError(callerSignal!, this.abortMessage));
      void this.#cleanupProbe(entry);
    };
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    this.activeProbes.add(entry);
    if (callerSignal?.aborted) onAbort();

    try {
      entry.controller.signal.throwIfAborted();
      const created = operation.create(entry.controller.signal);
      const resource = isPromiseLike<TResource>(created) ? await created : created;
      entry.state = { phase: 'owned', resource };
      entry.controller.signal.throwIfAborted();
      const initialization = operation.initialize?.(resource, entry.controller.signal);
      if (initialization) await initialization;
      entry.controller.signal.throwIfAborted();
      const query = operation.query(resource, entry.controller.signal);
      const result = await query;
      entry.controller.signal.throwIfAborted();
      return result;
    } finally {
      callerSignal?.removeEventListener('abort', onAbort);
      await this.#cleanupProbe(entry);
      this.activeProbes.delete(entry);
      entry.resolveCompletion();
    }
  }

  async quiesce(): Promise<void> {
    const active = [...this.activeProbes];
    for (const entry of active) entry.controller.abort();
    await Promise.all(active.map(entry => this.#cleanupProbe(entry)));
    await Promise.all(active.map(entry => entry.completion));
  }

  dispose(): Promise<void> {
    return this.disposal.run(() => this.quiesce());
  }

  #cleanupProbe(entry: ActiveProbe<TResource>): Promise<void> {
    const state = entry.state;
    if (state.phase === 'creating') return Promise.resolve();
    if (state.phase === 'releasing') return state.promise;
    const promise = Promise.resolve()
      .then(() => this.options.dispose(state.resource))
      .catch(() => undefined);
    entry.state = { phase: 'releasing', promise };
    return promise;
  }

  #createUnavailableError(): Error {
    return this.options.unavailableError?.()
      ?? new Error('Provider metadata probe registry is disposed.');
  }
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T>)?.then === 'function';
}
