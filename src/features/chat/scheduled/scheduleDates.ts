import type { RepeatRule } from '@/core/messaging/RepeatRule';
import { formatRepeatDays, formatRepeatInterval } from '@/features/chat/utils/repeatText';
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

/** The day something arrived or was sent: "Today", "Yesterday" or "Dec 28", with the year once it is over. */
export function formatPastDay(date: Date): string {
  const days = daysFromToday(date);
  if (days === 0) return t('chat.scheduled.today');
  if (days === -1) {
    const yesterday = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' }).format(-1, 'day');
    return yesterday.charAt(0).toLocaleUpperCase(getLocale()) + yesterday.slice(1);
  }
  const isThisYear = date.getFullYear() === new Date().getFullYear();
  return formatDate(date, { month: 'short', day: 'numeric', ...(!isThisYear && { year: 'numeric' }) });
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

/** "Weekdays at 09:00", "Mon, Wed, and Fri at 09:00", "Every 2 hours". */
export function formatRepeat(rule: RepeatRule): string {
  if ('everyMinutes' in rule) return formatRepeatInterval(rule.everyMinutes);
  const { days, time } = rule;
  return t('chat.scheduled.when', { day: formatRepeatDays(days), time });
}

/** "Next run Friday, Jan 1". */
export function formatNextRun(date: Date): string {
  return t('chat.scheduled.nextRun', { day: formatDate(date, { weekday: 'long', month: 'short', day: 'numeric' }) });
}

/** "in 21 hours", in the largest unit that stays informative. */
export function formatTimeUntil(date: Date): string {
  const minutes = Math.max(1, Math.round((date.getTime() - Date.now()) / MINUTE));
  const [value, unit] = minutes < 60 ? [minutes, 'minute'] as const
    : minutes < 48 * 60 ? [Math.round(minutes / 60), 'hour'] as const
      : [Math.round(minutes / (24 * 60)), 'day'] as const;
  return new Intl.RelativeTimeFormat(getLocale(), { numeric: 'always' }).format(value, unit);
}
