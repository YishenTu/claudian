import type { AccountUsageGroup, AccountUsageReport } from '@/core/providers/AccountUsage';
import type { ProviderId } from '@/core/providers/types';
import type { HiddenAccountUsage } from '@/core/types/settings';

/** Hidden beside the limits' own ids. */
export const CREDITS_ID = 'credits';

export type LimitsReport = Extract<AccountUsageReport, { kind: 'limits' }>;

/** Everything in the report the user can hide. */
export function usageItemIds(report: LimitsReport): string[] {
  return [
    ...report.groups.flatMap(group => group.limits.map(limit => limit.id)),
    ...(report.credits === null ? [] : [CREDITS_ID]),
  ];
}

/** Individually hidden limits leave every panel. A hidden provider leaves only the combined one, so it is no filter here. */
export function visibleUsage(report: LimitsReport, hidden: HiddenAccountUsage[string] | undefined): LimitsReport {
  if (!hidden || hidden === 'all') return report;
  return {
    ...report,
    groups: report.groups
      .map((group): AccountUsageGroup => ({ ...group, limits: group.limits.filter(limit => !hidden.includes(limit.id)) }))
      .filter(group => group.limits.length),
    credits: hidden.includes(CREDITS_ID) ? null : report.credits,
  };
}

export function withProviderShown(hidden: HiddenAccountUsage, providerId: ProviderId, shown: boolean): HiddenAccountUsage {
  const { [providerId]: _previous, ...others } = hidden;
  return shown ? others : { ...others, [providerId]: 'all' };
}

/** `itemIds` is everything the provider reports now, which bringing back part of a hidden provider leaves hidden. */
export function withItemsShown(
  hidden: HiddenAccountUsage,
  providerId: ProviderId,
  itemIds: readonly string[],
  changedIds: readonly string[],
  shown: boolean,
): HiddenAccountUsage {
  const current = hidden[providerId];
  const next = new Set(current === 'all' ? itemIds : current);
  for (const id of changedIds) {
    if (shown) next.delete(id);
    else next.add(id);
  }
  return next.size ? { ...hidden, [providerId]: [...next] } : withProviderShown(hidden, providerId, true);
}
