import type { AccountUsageGroup, AccountUsageLimit, AccountUsageReport } from '@/core/providers/AccountUsage';
import { isPositiveFiniteNumber } from '@/utils/plainData';

import type { CodexAppServerRuntime } from './CodexAppServerRuntime';

interface CodexRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  /** Epoch seconds. */
  resetsAt: number | null;
}

interface CodexRateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  planType: string | null;
}

interface CodexRateLimits {
  rateLimits: CodexRateLimitSnapshot;
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshot> | null;
}

/** The limit every model shares unless it has its own. */
const MAIN_LIMIT_ID = 'codex';

function toGroup(limitId: string, snapshot: CodexRateLimitSnapshot): AccountUsageGroup {
  const limits = [snapshot.primary, snapshot.secondary].flatMap((window): AccountUsageLimit[] => (
    window && isPositiveFiniteNumber(window.windowDurationMins) ? [{
      id: `${limitId}:${window.windowDurationMins}`,
      windowMinutes: window.windowDurationMins,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt === null ? null : window.resetsAt * 1000,
    }] : []
  ));
  return { name: limitId === MAIN_LIMIT_ID ? null : snapshot.limitName ?? limitId, limits };
}

function toCredits(credits: CodexRateLimitSnapshot['credits']): number | 'unlimited' | null {
  if (credits?.unlimited) return 'unlimited';
  const balance = Number.parseFloat(credits?.balance ?? '');
  return credits?.hasCredits && Number.isFinite(balance) ? balance : null;
}

/** Reads plan usage from the shared app-server. Codex rejects the limits request without a ChatGPT account. */
export async function readCodexAccountUsage(
  runtime: Pick<CodexAppServerRuntime, 'acquire'>,
  signal: AbortSignal,
): Promise<AccountUsageReport> {
  const lease = await runtime.acquire({ readiness: 'initialized', signal });
  try {
    const { transport } = lease.connection;
    const { account } = await transport.request<{ account: { type: string } | null }>('account/read', {}, undefined, signal);
    if (account?.type !== 'chatgpt') return { kind: 'no-plan' };
    const { rateLimits, rateLimitsByLimitId } = await transport.request<CodexRateLimits>('account/rateLimits/read', {}, undefined, signal);
    const snapshots = Object.entries(rateLimitsByLimitId ?? {});
    if (!snapshots.length) snapshots.push([rateLimits.limitId ?? MAIN_LIMIT_ID, rateLimits]);
    // The main limit leads; the rest keep Codex's order.
    snapshots.sort(([a], [b]) => Number(b === MAIN_LIMIT_ID) - Number(a === MAIN_LIMIT_ID));
    return {
      kind: 'limits',
      plan: rateLimits.planType,
      groups: snapshots.map(([id, snapshot]) => toGroup(id, snapshot)).filter(group => group.limits.length),
      credits: toCredits(rateLimits.credits),
    };
  } finally {
    await lease.release();
  }
}
