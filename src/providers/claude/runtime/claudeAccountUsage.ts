import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';

import type { AccountUsageLimit, AccountUsageReport } from '@/core/providers/AccountUsage';

type PlanLimits = NonNullable<SDKControlGetUsageResponse['rate_limits']>;
type PlanWindow = NonNullable<PlanLimits['five_hour']>;

const FIVE_HOURS = 5 * 60;
const WEEK = 7 * 24 * 60;

/** Maps Claude Code's plan limits; the API is experimental, so a window it stops reporting is left out. */
export function toClaudeAccountUsage(usage: SDKControlGetUsageResponse): AccountUsageReport {
  if (!usage.rate_limits_available) return { kind: 'no-plan' };
  const plan = usage.rate_limits;
  if (!plan) throw new Error('Claude Code could not read plan usage.');
  const limits = new Map<string, AccountUsageLimit>();
  const add = (id: string, windowMinutes: number, window: PlanWindow | null | undefined, scope?: string): void => {
    if (typeof window?.utilization !== 'number' || limits.has(id)) return;
    limits.set(id, {
      id,
      ...(scope ? { scope } : {}),
      windowMinutes,
      usedPercent: window.utilization,
      resetsAt: window.resets_at ? Date.parse(window.resets_at) : null,
    });
  };
  add('five-hour', FIVE_HOURS, plan.five_hour);
  add('weekly', WEEK, plan.seven_day);
  const addModel = (name: string, window: PlanWindow | null | undefined): void => {
    add(`weekly:${name.toLowerCase()}`, WEEK, window, name);
  };
  for (const model of plan.model_scoped ?? []) addModel(model.display_name, model);
  addModel('Opus', plan.seven_day_opus);
  addModel('Sonnet', plan.seven_day_sonnet);
  return { kind: 'limits', plan: usage.subscription_type, groups: [{ name: null, limits: [...limits.values()] }], credits: null };
}
