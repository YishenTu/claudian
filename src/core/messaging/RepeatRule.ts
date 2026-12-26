import { isRecord } from '@/utils/plainData';

/** In the order of `Date.getDay`. */
export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = typeof WEEKDAYS[number];

/** When a repeating task runs: at a time on some weekdays, or at an interval. */
export type RepeatRule = DailyRule | IntervalRule;

/** In the local time of the device that runs it. */
export interface DailyRule {
  /** At least one. */
  readonly days: readonly Weekday[];
  /** "HH:MM", from "00:00" to "23:59". */
  readonly time: string;
  /** The first day it may run, "YYYY-MM-DD". Absent when it may run right away. */
  readonly from?: string;
}

/** Runs day and night. */
export interface IntervalRule {
  readonly everyMinutes: number;
  /** ISO 8601 date and time of the first run, from which the others are counted. */
  readonly start: string;
}

/** A year, which keeps the next run a valid date. */
export const MAX_REPEAT_MINUTES = 365 * 24 * 60;

export function isRepeatMinutes(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_REPEAT_MINUTES;
}

export function isWeekday(value: unknown): value is Weekday {
  return (WEEKDAYS as readonly unknown[]).includes(value);
}

export function isRepeatRule(value: unknown): value is RepeatRule {
  if (!isRecord(value)) return false;
  if ('everyMinutes' in value) return isRepeatMinutes(value.everyMinutes) && typeof value.start === 'string' && !Number.isNaN(Date.parse(value.start));
  return Array.isArray(value.days) && value.days.length > 0 && value.days.every(isWeekday)
    && typeof value.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)
    && (value.from === undefined || (typeof value.from === 'string' && !Number.isNaN(startOfDay(value.from).getTime())));
}

const pad = (part: number) => String(part).padStart(2, '0');

/** The local time of day a rule keeps. */
export function timeOfDay(date: Date): string { return `${pad(date.getHours())}:${pad(date.getMinutes())}`; }

/** The local day, as "YYYY-MM-DD". */
export function dayOf(date: Date): string { return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; }

function startOfDay(day: string): Date { return new Date(`${day}T00:00`); }

/** The first run after a moment. */
export function nextRun(rule: RepeatRule, after = new Date()): Date {
  return 'days' in rule ? nextDailyRun(rule, after) : nextIntervalRun(rule, after);
}

function nextIntervalRun({ everyMinutes, start }: IntervalRule, after: Date): Date {
  const first = Date.parse(start);
  const interval = everyMinutes * 60_000;
  return new Date(first > after.getTime() ? first : first + (Math.floor((after.getTime() - first) / interval) + 1) * interval);
}

/** Each day is built anew, so the time stays the same across daylight saving changes. */
function nextDailyRun({ days, time, from }: DailyRule, after: Date): Date {
  const start = from === undefined ? after : new Date(Math.max(after.getTime(), startOfDay(from).getTime()));
  const [hours, minutes] = time.split(':').map(Number);
  for (let offset = 0; ; offset++) {
    const run = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, hours, minutes);
    if (run > after && days.includes(WEEKDAYS[run.getDay()])) return run;
  }
}
