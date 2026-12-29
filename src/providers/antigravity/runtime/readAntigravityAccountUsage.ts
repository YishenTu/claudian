import { runProcessProbe, WSL_PROCESS_PROBE_TIMEOUT_MS } from '@/core/process/ProcessProbe';
import type { AccountUsageGroup, AccountUsageLimit, AccountUsageReport } from '@/core/providers/AccountUsage';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { asRecord, recordOrEmpty, stringOrNull } from '@/utils/plainData';

import { resolveAntigravityLaunchSpec } from './AntigravityExecutionContext';

const WINDOW_MINUTES: Readonly<Record<string, number>> = { '5h': 5 * 60, weekly: 7 * 24 * 60 };

function toLimit(value: unknown): AccountUsageLimit[] {
  const bucket = recordOrEmpty(value);
  const id = stringOrNull(bucket.id);
  const windowMinutes = WINDOW_MINUTES[stringOrNull(bucket.window) ?? ''];
  const resetTime = stringOrNull(bucket.reset_time);
  // agy omits zero values, so a limit that still names its reset has nothing left.
  const remaining = bucket.remaining_fraction ?? (resetTime ? 0 : null);
  if (!id || !windowMinutes || typeof remaining !== 'number') return [];
  return [{
    id,
    windowMinutes,
    usedPercent: Math.min(100, Math.max(0, (1 - remaining) * 100)),
    // Until some of the limit is used, agy reports a reset one full window from now, whenever it is asked.
    resetsAt: resetTime && remaining < 1 ? Date.parse(resetTime) : null,
  }];
}

/** Decodes `agy usage --json`; null when the output is not a usage report. */
export function decodeAntigravityAccountUsage(output: string): AccountUsageReport | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  const { groups } = recordOrEmpty(asRecord(asRecord(parsed)?.command)?.data);
  if (!Array.isArray(groups)) return null;
  return {
    kind: 'limits',
    plan: null,
    groups: groups.map((value): AccountUsageGroup => {
      const group = recordOrEmpty(value);
      return { name: stringOrNull(group.name), limits: Array.isArray(group.buckets) ? group.buckets.flatMap(toLimit) : [] };
    }).filter(group => group.limits.length),
    credits: null,
  };
}

/** ACP has no usage query, and `/usage` in a chat waits for its running work, so this runs agy's own command. */
export async function readAntigravityAccountUsage(host: ProviderRuntimeHost, signal: AbortSignal): Promise<AccountUsageReport> {
  const launch = await resolveAntigravityLaunchSpec(host, ['usage', '--json']);
  const output = await runProcessProbe(
    { ...launch, cwd: launch.spawnCwd, signal },
    launch.target.method === 'wsl' ? WSL_PROCESS_PROBE_TIMEOUT_MS : undefined,
  );
  const report = output === null ? null : decodeAntigravityAccountUsage(output);
  if (!report) throw new Error('Antigravity did not report account usage.');
  return report;
}
