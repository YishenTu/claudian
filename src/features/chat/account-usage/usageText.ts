import type { AccountUsageLimit } from '@/core/providers/AccountUsage';
import { getLocale, t } from '@/i18n/i18n';

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

export function limitLabel({ scope, windowMinutes }: AccountUsageLimit): string {
  if (windowMinutes === WEEK) return scope ? t('chat.accountUsage.weeklyScoped', { scope }) : t('chat.accountUsage.weekly');
  const window = windowMinutes % DAY === 0
    ? t('chat.accountUsage.days', { count: windowMinutes / DAY })
    : t('chat.accountUsage.hours', { count: Math.round(windowMinutes / HOUR) });
  return scope ? `${scope} · ${window}` : window;
}

export function formatPercent(percent: number): string {
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

/** "2d 9h", "1h 49m" or "12m". */
export function formatTimeLeft(milliseconds: number): string {
  const minutes = Math.max(1, Math.round(milliseconds / 60_000));
  if (minutes < HOUR) return t('chat.accountUsage.minutesLeft', { minutes });
  if (minutes < DAY) return t('chat.accountUsage.hoursLeft', { hours: Math.floor(minutes / HOUR), minutes: minutes % HOUR });
  return t('chat.accountUsage.daysLeft', { days: Math.floor(minutes / DAY), hours: Math.floor((minutes % DAY) / HOUR) });
}

export function formatUpdated(readAt: number, now: number): string {
  const minutes = Math.floor((now - readAt) / 60_000);
  if (minutes < 1) return t('chat.accountUsage.updatedNow');
  const [value, unit] = minutes < HOUR ? [minutes, 'minute'] as const : [Math.floor(minutes / HOUR), 'hour'] as const;
  const time = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'always', style: 'short' }).format(-value, unit);
  return t('chat.accountUsage.updated', { time });
}

/** Providers report plan names as lowercase identifiers. */
export function formatPlan(plan: string): string {
  const words = plan.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatCredits(credits: number | 'unlimited'): string {
  if (credits === 'unlimited') return t('chat.accountUsage.creditsUnlimited');
  const amount = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 0 }).format(Math.floor(credits));
  return t('chat.accountUsage.creditsLeft', { amount });
}
