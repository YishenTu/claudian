import { testDate } from '@test/helpers/testClock';

import { isRepeatRule, nextRun, WEEKDAYS } from '@/core/messaging/RepeatRule';

const today = testDate();
const at = (days: number, hours: number, minutes = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hours, minutes);
const dayOf = (date: Date) => WEEKDAYS[date.getDay()];

it('runs at its time on the next of its days, never at the moment it counts from', () => {
  const rule = { days: [dayOf(at(0, 9)), dayOf(at(2, 9))], time: '09:00' };
  expect(nextRun(rule, at(0, 8, 59))).toEqual(at(0, 9));
  expect(nextRun(rule, at(0, 9))).toEqual(at(2, 9));
  expect(nextRun(rule, at(2, 9))).toEqual(at(7, 9));
});

it('runs first on its first day, whatever moment it counts from', () => {
  const day = at(14, 0);
  const from = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')).join('-');
  const rule = { days: WEEKDAYS, time: '00:00', from };
  expect(nextRun(rule, at(0, 8))).toEqual(at(14, 0));
  expect(nextRun(rule, at(14, 0))).toEqual(at(15, 0));
});

it('keeps its local time all year, across clock changes', () => {
  let run = at(0, 0);
  for (let day = 0; day < 366; day++) {
    run = nextRun({ days: WEEKDAYS, time: '09:30' }, run);
    expect(run).toEqual(at(day, 9, 30));
  }
});

it('runs at its interval from its start, through the night', () => {
  const rule = { everyMinutes: 300, start: at(1, 14).toISOString() };
  expect(nextRun(rule, at(0, 8))).toEqual(at(1, 14));
  const next = (after: Date) => (nextRun(rule, after).getTime() - at(1, 14).getTime()) / 3_600_000;
  const later = (hours: number) => new Date(at(1, 14).getTime() + hours * 3_600_000);
  expect(next(later(0))).toBe(5);
  expect(next(later(4.9))).toBe(5);
  // Its rhythm outlasts a long break.
  expect(next(later(501))).toBe(505);
  expect(nextRun({ ...rule, everyMinutes: 10 }, later(0.25))).toEqual(later(20 / 60));
});

it.each([
  [{ days: [], time: '09:00' }], [{ days: ['someday'], time: '09:00' }], [{ days: ['mon'], time: '24:00' }], [{ days: ['mon'] }], [{ days: ['mon'], time: '09:00', from: 'soon' }], [null],
  [{ everyMinutes: 0, start: at(0, 9).toISOString() }], [{ everyMinutes: 1.5, start: at(0, 9).toISOString() }], [{ everyMinutes: 1e12, start: at(0, 9).toISOString() }],
  [{ everyMinutes: 2 }], [{ everyMinutes: 2, start: 'soon' }],
])('refuses the saved rule %j, which could never run', (rule) => {
  expect(isRepeatRule(rule)).toBe(false);
});
