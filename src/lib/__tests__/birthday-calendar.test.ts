import { describe, expect, it } from 'vitest';
import type { AnniversaryDate, ContactCard } from '../../api/types';
import { generateBirthdayEvents } from '../birthday-calendar';

const born = (date: AnniversaryDate): ContactCard => ({
  id: 'c1',
  addressBookIds: { b: true },
  name: { full: 'Ada' },
  anniversaries: { a: { kind: 'birth', date } },
}) as ContactCard;

function inZone<T>(zone: string, run: () => T): T {
  const tz = process.env.TZ;
  process.env.TZ = zone;
  try {
    return run();
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
}

describe('birthdays in the calendar', () => {
  // West of UTC, where the point in time is still the evening before, and
  // east of it, also on days the clocks have changed since.
  it.each(['America/New_York', 'Europe/Berlin', 'Pacific/Auckland'])('keeps the day of a date stored as a point in time, in %s', (zone) => {
    inZone(zone, () => {
      const events = (date: AnniversaryDate) =>
        generateBirthdayEvents([born(date)], '2027-01-01T00:00:00', '2027-12-31T23:59:59').map((e) => [e.start, e.title]);
      const at = (utc: string): AnniversaryDate => ({ '@type': 'Timestamp', utc });
      expect(events(at('1990-05-10T00:00:00Z'))).toEqual([['2027-05-10T00:00:00', 'Ada (37)']]);
      expect(events(at('1990-01-01T00:00:00Z'))).toEqual([['2027-01-01T00:00:00', 'Ada (37)']]);
      expect(events(at('1990-12-31T23:00:00Z'))).toEqual([['2027-12-31T00:00:00', 'Ada (37)']]);
      expect(events('1990-05-10T00:00:00Z')).toEqual([['2027-05-10T00:00:00', 'Ada (37)']]);
      expect(events('1990-05-10')).toEqual([['2027-05-10T00:00:00', 'Ada (37)']]);
    });
  });
});
