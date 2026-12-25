import { afterEach, describe, expect, it } from 'vitest';
import { dayEnd, dayStart, localDay } from '../calendar-day';

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe('a calendar day of the search filters', () => {
  it('is the day on the device, not the UTC one', () => {
    process.env.TZ = 'America/New_York';
    expect(localDay(new Date('2026-12-11T02:00:00Z'))).toBe('2026-12-10');
    process.env.TZ = 'Asia/Tokyo';
    expect(localDay(new Date('2026-12-09T23:00:00Z'))).toBe('2026-12-10');
  });

  it('runs from local midnight to the end of the same day', () => {
    process.env.TZ = 'America/New_York';
    expect(dayStart('2026-12-10')?.toISOString()).toBe('2026-12-10T05:00:00.000Z');
    expect(dayEnd('2026-12-10')?.toISOString()).toBe('2026-12-11T04:59:59.999Z');
    process.env.TZ = 'Asia/Tokyo';
    expect(dayStart('2026-12-10')?.toISOString()).toBe('2026-12-09T15:00:00.000Z');
    expect(dayEnd('2026-12-10')?.toISOString()).toBe('2026-12-10T14:59:59.999Z');
  });

  it('is nothing for text that is no date', () => {
    expect(dayStart('soon')).toBeNull();
    expect(dayEnd('soon')).toBeNull();
  });
});
