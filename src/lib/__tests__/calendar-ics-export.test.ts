import { describe, it, expect } from 'vitest';
import type { CalendarEvent } from '../../api/types';
import { eventToICS, getMeetingLink, icsFilename } from '../calendar-ics-export';

const event: CalendarEvent = {
  id: 'ev1',
  uid: 'uid-1',
  title: 'Team sync; weekly',
  description: 'Line 1\nLine 2',
  calendarIds: { 'cal-1': true },
  start: '2026-03-02T09:00:00',
  timeZone: 'Europe/Berlin',
  utcEnd: '2026-03-02T08:30:00Z',
  duration: 'PT30M',
  status: 'confirmed',
  organizerCalendarAddress: 'mailto:alice@example.com',
  participants: {
    a: { calendarAddress: 'mailto:alice@example.com', name: 'Alice' },
    b: { calendarAddress: 'mailto:bob@example.com', name: 'Bob', roles: { attendee: true }, expectReply: true },
  },
  recurrenceRules: [{ frequency: 'weekly', interval: 2, byDay: [{ day: 'mo' }] }],
  alerts: { r1: { trigger: { '@type': 'OffsetTrigger', offset: '-PT15M' }, action: 'display' } },
  virtualLocations: { v: { uri: 'https://meet.example.com/abc' } },
};

describe('eventToICS', () => {
  it('serialises a timed event with zone, organizer, attendees, rule and alarm', () => {
    const ics = eventToICS(event);
    expect(ics).toContain('BEGIN:VCALENDAR\r\n');
    expect(ics).toContain('UID:uid-1');
    expect(ics).toContain('DTSTART;TZID=Europe/Berlin:20260302T090000');
    expect(ics).toContain('DURATION:PT30M');
    expect(eventToICS({ ...event, recurrenceRules: undefined })).toContain('DTEND:20260302T083000Z');
    expect(ics).toContain('SUMMARY:Team sync\\; weekly');
    expect(ics).toContain('DESCRIPTION:Line 1\\nLine 2');
    expect(ics).toContain('ORGANIZER;CN=Alice:mailto:alice@example.com');
    expect(ics).toContain('ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.com');
    expect(ics).not.toContain('ATTENDEE;CN=Alice');
    expect(ics).toContain('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO');
    expect(ics).toContain('BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M');
    expect(ics).toContain('URL:https://meet.example.com/abc');
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
  });

  it('writes all-day events as DATE values with a duration', () => {
    const ics = eventToICS({ ...event, showWithoutTime: true, start: '2026-03-02T00:00:00', duration: 'P2D', utcEnd: undefined });
    expect(ics).toContain('DTSTART;VALUE=DATE:20260302');
    expect(ics).toContain('DURATION:P2D');
    expect(ics).not.toContain('DTEND');
  });

  it('writes the end of a series in UTC, as a date when all-day, and as it is without a zone', () => {
    const until = (change: Partial<CalendarEvent>) => /UNTIL=([^;\r]+)/.exec(eventToICS({
      ...event, recurrenceRules: [{ frequency: 'weekly', until: '2026-10-30T23:59:59' }], ...change,
    }))?.[1];
    expect(until({ timeZone: 'America/New_York' })).toBe('20261031T035959Z');
    expect(until({ showWithoutTime: true, timeZone: null })).toBe('20261030');
    expect(until({ timeZone: null })).toBe('20261030T235959');
  });

  it('folds long lines at 75 octets', () => {
    const ics = eventToICS({ ...event, description: 'x'.repeat(200) });
    const long = ics.split('\r\n').filter((l) => l.length > 75);
    expect(long).toHaveLength(0);
  });

  it('folds by octets between characters, so umlauts and emoji survive', () => {
    const utf8 = new TextEncoder();
    const text = 'Grüße 🎉 '.repeat(30);
    const ics = eventToICS({ ...event, description: text });
    const lines = ics.split('\r\n');
    expect(lines.every((l) => utf8.encode(l).length <= 75)).toBe(true);
    // Unfolded, the description reads back whole: no emoji cut in half.
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).toContain(`DESCRIPTION:${text}`);
    expect(unfolded).not.toContain('�');
    expect(lines.some((l) => /[\uD800-\uDBFF]$/.test(l))).toBe(false);
  });

  it('quotes a name holding a colon, semicolon or comma, and writes no blank one', () => {
    const ics = eventToICS({
      ...event,
      participants: {
        a: { calendarAddress: 'mailto:alice@example.com', name: 'Ops: Alice' },
        b: { calendarAddress: 'mailto:bob@example.com', name: 'Smith, Bob "BB"', roles: { attendee: true } },
        c: { calendarAddress: 'mailto:carol@example.com', name: ' ', roles: { attendee: true } },
      },
    });
    expect(ics).toContain('ORGANIZER;CN="Ops: Alice":mailto:alice@example.com');
    expect(ics).toContain('ATTENDEE;CN="Smith, Bob \'BB\'";PARTSTAT=NEEDS-ACTION:mailto:bob@example.com');
    expect(ics).toContain('ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:carol@example.com');
  });

  it('writes a changed occurrence of a series as an event with RECURRENCE-ID', () => {
    const ics = eventToICS({
      ...event,
      recurrenceRules: [{ frequency: 'weekly' }],
      recurrenceOverrides: {
        '2026-03-09T09:00:00': { start: '2026-03-09T11:00:00' },
        '2026-03-12T09:00:00': {},
      },
    });
    const [series, moved, ...others] = ics.split('BEGIN:VEVENT').slice(1);

    expect(others).toEqual([]);
    expect(series).toContain('DTSTART;TZID=Europe/Berlin:20260302T090000\r\n');
    expect(series).toContain('RRULE:FREQ=WEEKLY\r\n');
    // An occurrence the rule doesn't give is an added date.
    expect(series.match(/^RDATE.*$/gm)).toEqual(['RDATE;TZID=Europe/Berlin:20260312T090000']);
    expect(moved).toContain('UID:uid-1\r\n');
    expect(moved).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20260309T090000\r\n');
    expect(moved).toContain('DTSTART;TZID=Europe/Berlin:20260309T110000\r\n');
    expect(moved).toContain('DURATION:PT30M\r\n');
    expect(moved).not.toContain('RRULE');
  });

  it('writes every part of the rule', () => {
    const rule = (parts: object) => eventToICS({ ...event, recurrenceRules: [{ frequency: 'monthly', ...parts }] })
      .replace(/\r\n /g, '').match(/^RRULE:.*$/m)?.[0];
    const weekdays = ['mo', 'tu', 'we', 'th', 'fr'].map((day) => ({ day }));

    expect(rule({ byDay: weekdays, bySetPosition: [-1] })).toBe('RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1');
    expect(rule({ frequency: 'yearly', byYearDay: [1, -1], byWeekNo: [20], firstDayOfWeek: 'su' }))
      .toBe('RRULE:FREQ=YEARLY;BYYEARDAY=1,-1;BYWEEKNO=20;WKST=SU');
  });

  it('exports privacy CLASS, participant ROLE, single validated URL, and EXDATE (#1986)', () => {
    const ics = eventToICS({
      ...event,
      privacy: 'private',
      participants: {
        a: { calendarAddress: 'mailto:alice@example.com', name: 'Alice', roles: { owner: true } },
        b: { calendarAddress: 'mailto:bob@example.com', name: 'Bob', roles: { optional: true } },
        c: { calendarAddress: 'mailto:carol@example.com', name: 'Carol', roles: { chair: true } },
        d: { calendarAddress: 'mailto:dave@example.com', name: 'Dave', roles: { informational: true } },
      },
      virtualLocations: {
        v1: { uri: 'Join here: https://meet.example.com/room.' },
        v2: { uri: 'https://second.example.com/ignored' },
      },
      recurrenceOverrides: {
        '2026-03-16T09:00:00': { excluded: true } as Partial<CalendarEvent>,
      },
    });
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).toContain('CLASS:PRIVATE');
    expect(eventToICS({ ...event, privacy: 'secret' })).toContain('CLASS:CONFIDENTIAL\r\n');
    expect(unfolded).toContain('ATTENDEE;CN=Bob;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:bob@example.com');
    expect(unfolded).toContain('ATTENDEE;CN=Carol;ROLE=CHAIR;PARTSTAT=NEEDS-ACTION:mailto:carol@example.com');
    expect(unfolded).toContain('ATTENDEE;CN=Dave;ROLE=NON-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:dave@example.com');
    expect(unfolded).toContain('URL:https://meet.example.com/room\r\n');
    expect(unfolded).not.toContain('second.example.com');
    expect(unfolded).toContain('EXDATE;TZID=Europe/Berlin:20260316T090000');
  });
});

describe('helpers', () => {
  it('builds a safe filename and finds the meeting link', () => {
    expect(icsFilename(event)).toBe('Team-sync-weekly.ics');
    expect(icsFilename({ ...event, title: '' })).toBe('event.ics');
    expect(getMeetingLink(event)).toBe('https://meet.example.com/abc');
    expect(getMeetingLink({ virtualLocations: undefined })).toBeNull();
  });
});
