import type { ProviderId } from '../types/provider';

/** One plan limit: an allowance that resets when its window ends. */
export interface AccountUsageLimit {
  /** Stable within the provider; saved when the user hides the limit. */
  readonly id: string;
  /** What the limit covers in the provider's own words, such as one model. Omitted when it covers its whole group. */
  readonly scope?: string;
  readonly windowMinutes: number;
  /** 0–100. */
  readonly usedPercent: number;
  /** Epoch milliseconds; null when the provider reports no reset. */
  readonly resetsAt: number | null;
}

export interface AccountUsageGroup {
  /** The provider's name for models sharing these limits; null when it has only one group. */
  readonly name: string | null;
  readonly limits: readonly AccountUsageLimit[];
}

export type AccountUsageReport =
  | {
    readonly kind: 'limits';
    /** The provider's raw plan name. */
    readonly plan: string | null;
    readonly groups: readonly AccountUsageGroup[];
    /** Purchased credits left; null when the account has none. */
    readonly credits: number | 'unlimited' | null;
  }
  /** No plan account is signed in, such as with an API key, so there are no limits to report. */
  | { readonly kind: 'no-plan' };

/** Reads the signed-in account's plan usage without running a model. */
export interface ProviderAccountUsageReader {
  read(signal: AbortSignal): Promise<AccountUsageReport>;
}

export interface AccountUsageSnapshot {
  readonly report: AccountUsageReport;
  readonly readAt: number;
}

/** `snapshot` is the last report of the same account, kept on show while a newer one loads or after it fails. */
export type AccountUsageState =
  | { readonly phase: 'unread'; readonly snapshot: null }
  | { readonly phase: 'loading' | 'failed'; readonly snapshot: AccountUsageSnapshot | null }
  | { readonly phase: 'ready'; readonly snapshot: AccountUsageSnapshot };

/** Plan usage of the enabled providers that report it. */
export interface AccountUsage {
  /** In display order. */
  getProviderIds(): ProviderId[];
  getState(providerId: ProviderId): AccountUsageState;
  /** Starts a read unless one is running or, without `force`, the last report is recent. */
  refresh(providerId: ProviderId, options?: { force?: boolean }): void;
  onChanged(listener: () => void): () => void;
}
