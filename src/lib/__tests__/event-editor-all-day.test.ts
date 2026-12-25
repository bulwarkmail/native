import { describe, expect, it } from 'vitest';
import { timesWithoutAllDay } from '../event-editor-all-day';

describe('switching All-day off', () => {
  const day = (date: number, hour = 0, minute = 0) => new Date(2026, 10, date, hour, minute);
  const now = day(20, 14, 30);

  it('gives back the times from before it was switched on', () => {
    const before = { start: day(2, 10), end: day(2, 11) };
    expect(timesWithoutAllDay({ start: day(2), end: day(2) }, before, now)).toEqual(before);
    // On the days chosen meanwhile.
    expect(timesWithoutAllDay({ start: day(3), end: day(4) }, before, now)).toEqual({ start: day(3, 10), end: day(4, 11) });
  });

  it('keeps the length of a night that now starts and ends on one day', () => {
    const before = { start: day(2, 22), end: day(3, 2) };
    expect(timesWithoutAllDay({ start: day(5), end: day(5) }, before, now)).toEqual({ start: day(5, 22), end: day(6, 2) });
  });

  it('gives an event that was all-day a time and an hour', () => {
    expect(timesWithoutAllDay({ start: day(2), end: day(2) }, null, now)).toEqual({ start: day(2, 14, 30), end: day(2, 15, 30) });
    expect(timesWithoutAllDay({ start: day(2), end: day(4) }, null, now)).toEqual({ start: day(2, 14, 30), end: day(4, 15, 30) });
  });
});
