import type { AccountUsage, AccountUsageReport, AccountUsageState } from '@/core/providers/AccountUsage';
import type { ProviderId } from '@/core/providers/types';

/** Plan usage whose reads a test settles itself. */
export class AccountUsageFake implements AccountUsage {
  readonly refreshes: Array<{ providerId: ProviderId; force: boolean }> = [];
  readonly #states = new Map<ProviderId, AccountUsageState>();
  readonly #listeners = new Set<() => void>();

  constructor(private readonly providerIds: readonly ProviderId[] = []) {}

  get listenerCount(): number { return this.#listeners.size; }
  getProviderIds(): ProviderId[] { return [...this.providerIds]; }
  getState(providerId: ProviderId): AccountUsageState { return this.#states.get(providerId) ?? { phase: 'unread', snapshot: null }; }

  refresh(providerId: ProviderId, options: { force?: boolean } = {}): void {
    this.refreshes.push({ providerId, force: options.force ?? false });
    const state = this.getState(providerId);
    if (state.phase === 'loading' || (state.phase === 'ready' && !options.force)) return;
    this.publish(providerId, { phase: 'loading', snapshot: state.snapshot });
  }

  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  publish(providerId: ProviderId, state: AccountUsageState): void {
    this.#states.set(providerId, state);
    for (const listener of [...this.#listeners]) listener();
  }

  report(providerId: ProviderId, report: AccountUsageReport, readAt = Date.now()): void {
    this.publish(providerId, { phase: 'ready', snapshot: { report, readAt } });
  }
}
