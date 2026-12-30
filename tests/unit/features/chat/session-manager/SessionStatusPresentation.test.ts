import { testDate } from '@test/helpers/testClock';

import { formatSessionDate } from '@/features/chat/session-manager/SessionStatusPresentation';
import { setLocale } from '@/i18n/i18n';

describe('formatSessionDate', () => {
  afterEach(() => {
    setLocale('en');
  });

  it('should return time format for today', () => {
    const now = testDate();

    expect(formatSessionDate(now.getTime(), now)).toMatch(/^\d{2}:\d{2}$/);
  });

  it('should return month/day format for a past date', () => {
    const now = testDate();
    const pastDate = testDate({ days: -400 });
    const result = formatSessionDate(pastDate.getTime(), now);

    expect(result).toContain(String(pastDate.getDate()));
    expect(result).not.toMatch(/^\d{2}:\d{2}$/);
  });

  it('should return month/day format for yesterday', () => {
    const now = testDate();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);

    expect(formatSessionDate(yesterday.getTime(), now)).not.toMatch(/^\d{2}:\d{2}$/);
  });

  it('formats dates in the UI language when the system uses another one', () => {
    setLocale('de');
    const past = testDate({ days: -400 });

    expect(formatSessionDate(past.getTime(), testDate()))
      .toBe(past.toLocaleDateString('de', { month: 'short', day: 'numeric' }));
  });
});
