import { type Weekday, WEEKDAYS } from '@/core/messaging/RepeatRule';
import { countForm, getLocale, t } from '@/i18n/i18n';

/** The days as the editor lists them. */
export const WEEK: readonly Weekday[] = [...WEEKDAYS.slice(1), 'sun'];

export function formatWeekday(day: Weekday, weekday: 'long' | 'short'): string {
  // January 7, 2024 was a Sunday.
  return new Intl.DateTimeFormat(getLocale(), { weekday }).format(new Date(2024, 0, 7 + WEEKDAYS.indexOf(day)));
}

/** An interval in the largest unit that keeps it a whole number. */
export function splitInterval(minutes: number): { readonly unit: 'hours' | 'minutes'; readonly count: number } {
  return minutes % 60 === 0 ? { unit: 'hours', count: minutes / 60 } : { unit: 'minutes', count: minutes };
}

/** "Every hour", "Every 2 hours", "Every 90 minutes". */
export function formatRepeatInterval(minutes: number): string {
  const { unit, count } = splitInterval(minutes);
  if (count === 1) return t(unit === 'hours' ? 'chat.scheduled.everyHour' : 'chat.scheduled.everyMinute');
  return t(`chat.scheduled.${unit === 'hours' ? 'everyHours' : 'everyMinutes'}.${countForm(count)}`, { count });
}

/** "Weekdays", "Every Monday", "Mon, Wed, and Fri". */
export function formatRepeatDays(days: readonly Weekday[]): string {
  const chosen = WEEK.filter(day => days.includes(day));
  const isAllOf = (group: readonly Weekday[]) => chosen.length === group.length && group.every(day => chosen.includes(day));
  if (isAllOf(WEEK)) return t('chat.scheduled.everyDay');
  if (isAllOf(WEEK.slice(0, 5))) return t('chat.scheduled.weekdays');
  if (isAllOf(WEEK.slice(5))) return t('chat.scheduled.weekends');
  if (chosen.length === 1) return t('chat.scheduled.weekly', { day: formatWeekday(chosen[0], 'long') });
  return new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(chosen.map(day => formatWeekday(day, 'short')));
}
