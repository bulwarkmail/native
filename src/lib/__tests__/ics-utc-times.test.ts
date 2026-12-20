import { describe, expect, it } from 'vitest';
import { extractUtcEventTimings, reconcileIcsUtcTimes } from '../ics-utc-times';

describe('reconcileIcsUtcTimes', () => {
  it('keeps UTC Z-suffixed DTSTART/DTEND in Etc/UTC and computes duration', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-TIMEZONE:America/Toronto',
      'BEGIN:VEVENT',
      'UID:evt-utc-1',
      'DTSTART:20261226T000000Z',
      'DTEND:20261226T013000Z',
      'SUMMARY:UTC Event',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:evt-local-2',
      'DTSTART;TZID=Europe/Berlin:20261226T100000',
      'DTEND;TZID=Europe/Berlin:20261226T110000',
      'SUMMARY:Berlin Event',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const { byUid } = extractUtcEventTimings(ics);
    expect(byUid.get('evt-utc-1')).toEqual({
      start: '2026-12-26T00:00:00',
      duration: 'PT1H30M',
    });
    expect(byUid.has('evt-local-2')).toBe(false);

    const out = reconcileIcsUtcTimes([
      { uid: 'evt-utc-1', start: '2026-12-25T19:00:00', timeZone: 'America/Toronto', showWithoutTime: true },
      { uid: 'evt-local-2', start: '2026-12-26T10:00:00', timeZone: 'Europe/Berlin', showWithoutTime: false },
    ], ics);

    expect(out[0]).toEqual({
      uid: 'evt-utc-1',
      start: '2026-12-26T00:00:00',
      timeZone: 'Etc/UTC',
      showWithoutTime: false,
      duration: 'PT1H30M',
    });
    expect(out[1]).toEqual({
      uid: 'evt-local-2',
      start: '2026-12-26T10:00:00',
      timeZone: 'Europe/Berlin',
      showWithoutTime: false,
    });
  });

  it('skips recurrence overrides and all-day VALUE=DATE events', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:all-day',
      'DTSTART;VALUE=DATE:20261226',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:override',
      'RECURRENCE-ID:20261226T100000Z',
      'DTSTART:20261226T120000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(extractUtcEventTimings(ics).byUid.size).toBe(0);
  });
});
