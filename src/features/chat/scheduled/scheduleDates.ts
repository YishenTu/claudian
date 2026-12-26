import { type RepeatRule, type Weekday, WEEKDAYS } from '@/core/messaging/RepeatRule';
import { getLocale, t } from '@/i18n/i18n';

const MINUTE = 60_000;

/** A local calendar day, `offset` days from the one `date` is in. */
export function localDay(date: Date, offset = 0): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}

/** Calendar days from today; daylight saving can make a day an hour longer or shorter. */
function daysFromToday(date: Date): number {
  return Math.round((localDay(date).getTime() - localDay(new Date()).getTime()) / (24 * 60 * MINUTE));
}

/** The date at a time of day, given in minutes after midnight. */
export function atMinutes(date: Date, minutes: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, minutes);
}

export function minutesOf(date: Date): number {
  return date.getHours() * 60 + date.getMinutes();
}

export function formatDate(date: Date, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(getLocale(), options).format(date);
}

export function formatTime(date: Date): string {
  return formatDate(date, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

/** The day a list groups by: "Today", "Tomorrow" or "Mon, Dec 28". */
export function formatDayHeading(date: Date): string {
  const days = daysFromToday(date);
  if (days === 0) return t('chat.scheduled.today');
  if (days === 1) return t('chat.scheduled.tomorrow');
  return formatDate(date, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** "Tomorrow, Dec 26 at 09:00". */
export function formatSendTime(date: Date): string {
  const days = daysFromToday(date);
  const short = () => formatDate(date, { month: 'short', day: 'numeric' });
  const day = days === 0 ? t('chat.scheduled.todayDate', { date: short() })
    : days === 1 ? t('chat.scheduled.tomorrowDate', { date: short() })
      : formatDate(date, { weekday: 'long', month: 'short', day: 'numeric' });
  return t('chat.scheduled.when', { day, time: formatTime(date) });
}

/** The days as the editor lists them. */
export const WEEK: readonly Weekday[] = [...WEEKDAYS.slice(1), 'sun'];

export function formatWeekday(day: Weekday, weekday: 'long' | 'short'): string {
  // January 7, 2024 was a Sunday.
  return formatDate(new Date(2024, 0, 7 + WEEKDAYS.indexOf(day)), { weekday });
}

/** "Weekdays at 09:00", "Mon, Wed, and Fri at 09:00". */
export function formatRepeat({ days, time }: RepeatRule): string {
  const chosen = WEEK.filter(day => days.includes(day));
  const isAllOf = (group: readonly Weekday[]) => chosen.length === group.length && group.every(day => chosen.includes(day));
  const day = isAllOf(WEEK) ? t('chat.scheduled.everyDay')
    : isAllOf(WEEK.slice(0, 5)) ? t('chat.scheduled.weekdays')
      : isAllOf(WEEK.slice(5)) ? t('chat.scheduled.weekends')
        : chosen.length === 1 ? t('chat.scheduled.weekly', { day: formatWeekday(chosen[0], 'long') })
          : new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(chosen.map(item => formatWeekday(item, 'short')));
  return t('chat.scheduled.when', { day, time });
}

/** "in 21 hours", in the largest unit that stays informative. */
export function formatTimeUntil(date: Date): string {
  const minutes = Math.max(1, Math.round((date.getTime() - Date.now()) / MINUTE));
  const [value, unit] = minutes < 60 ? [minutes, 'minute'] as const
    : minutes < 48 * 60 ? [Math.round(minutes / 60), 'hour'] as const
      : [Math.round(minutes / (24 * 60)), 'day'] as const;
  return new Intl.RelativeTimeFormat(getLocale(), { numeric: 'always' }).format(value, unit);
}
