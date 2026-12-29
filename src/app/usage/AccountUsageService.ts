import type { ProviderExecutionLifecycleRegistry } from '../../core/execution';
import type { AccountUsage, AccountUsageSnapshot, AccountUsageState, ProviderAccountUsageReader } from '../../core/providers/AccountUsage';
import type { ProviderId } from '../../core/types/provider';

/** Reopening a panel within this time shows the last report instead of launching the provider's CLI again. */
const RECENT_MS = 60_000;

const UNREAD: AccountUsageState = { phase: 'unread', snapshot: null };

/**
 * A running read is owned by its loading state, so the two start and end together. `runtimeKey` names the runtime
 * the snapshot came from: another CLI, environment or execution target can mean another account.
 */
type OwnedState = { readonly runtimeKey: string } & (
  | { readonly phase: 'loading'; readonly snapshot: AccountUsageSnapshot | null; readonly controller: AbortController; readonly settled: Promise<void> }
  | { readonly phase: 'failed'; readonly snapshot: AccountUsageSnapshot | null }
  | { readonly phase: 'ready'; readonly snapshot: AccountUsageSnapshot }
);

export interface AccountUsageServiceDeps {
  /** Enabled providers that report usage, in display order. */
  getProviderIds(): ProviderId[];
  getReader(providerId: ProviderId): Promise<ProviderAccountUsageReader | null>;
  executionLifecycle: Pick<ProviderExecutionLifecycleRegistry, 'getProviderCacheKey'>;
}

/** Owns each provider's last usage report and its one running read, shared by every panel. */
export class AccountUsageService implements AccountUsage {
  readonly #states = new Map<ProviderId, OwnedState>();
  readonly #listeners = new Set<() => void>();
  #disposed = false;

  constructor(private readonly deps: AccountUsageServiceDeps) {}

  getProviderIds(): ProviderId[] {
    return this.deps.getProviderIds();
  }

  getState(providerId: ProviderId): AccountUsageState {
    const state = this.#states.get(providerId);
    if (!state) return UNREAD;
    if (state.runtimeKey === this.#runtimeKey(providerId)) return state;
    return state.phase === 'loading' ? { phase: 'loading', snapshot: null } : UNREAD;
  }

  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  refresh(providerId: ProviderId, options: { force?: boolean } = {}): void {
    const state = this.getState(providerId);
    if (this.#disposed || state.phase === 'loading') return;
    if (!options.force && state.phase === 'ready' && Date.now() - state.snapshot.readAt < RECENT_MS) return;
    const { snapshot } = state;
    const controller = new AbortController();
    const settled = this.#read(providerId, controller.signal).then(next => this.#set(providerId, next));
    this.#set(providerId, { phase: 'loading', snapshot, runtimeKey: this.#runtimeKey(providerId), controller, settled });
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#listeners.clear();
    await Promise.all([...this.#states.values()].flatMap(state => {
      if (state.phase !== 'loading') return [];
      state.controller.abort();
      return [state.settled];
    }));
  }

  async #read(providerId: ProviderId, signal: AbortSignal): Promise<OwnedState> {
    let runtimeKey: string | null = null;
    try {
      const reader = await this.deps.getReader(providerId);
      signal.throwIfAborted();
      if (!reader) throw new Error(`Provider "${providerId}" does not report account usage.`);
      // Taken once the provider is initialized, because initialization is itself a transition.
      runtimeKey = this.#runtimeKey(providerId);
      const report = await reader.read(signal);
      return { phase: 'ready', snapshot: { report, readAt: Date.now() }, runtimeKey };
    } catch {
      return { phase: 'failed', snapshot: this.getState(providerId).snapshot, runtimeKey: runtimeKey ?? this.#runtimeKey(providerId) };
    }
  }

  #runtimeKey(providerId: ProviderId): string {
    return this.deps.executionLifecycle.getProviderCacheKey(providerId);
  }

  #set(providerId: ProviderId, state: OwnedState): void {
    this.#states.set(providerId, state);
    for (const listener of [...this.#listeners]) listener();
  }
}
