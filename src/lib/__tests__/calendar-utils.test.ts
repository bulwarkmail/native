import { beforeEach, describe, it, expect } from 'vitest';
import {
  parseDuration,
  parseLocalDateTime,
  eventTimeRange,
  eventsOnDay,
  normalizeAllDayDuration,
  buildAllDayDuration,
  buildEventDayIndex,
  changedCalendarFields,
  dayKey,
  getCalendarColor,
  getEventColor,
  getEventDayBounds,
  getEventStartDate,
  getEventEndDate,
  getTaskDueDate,
  timePattern,
  layoutOverlappingEvents,
  CALENDAR_COLOR_PALETTE,
  duplicateEventData,
  reopenedEdit,
  getTimedEventBoundsForDay,
  timedTextHeight,
} from '../calendar-utils';
import { timedTitleLines } from '../calendar-time-grid';
import type { CalendarEvent } from '../../api/types';
import { useSettingsStore } from '../../stores/settings-store';

function ev(partial: Partial<CalendarEvent>): CalendarEvent {
  return {
    id: 'e',
    uid: 'u',
    title: 't',
    start: '2026-04-20T09:00:00',
    calendarIds: { 'cal-1': true },
    ...partial,
  } as CalendarEvent;
}

describe('parseDuration', () => {
  it('parses hours and minutes', () => {
    expect(parseDuration('PT1H30M')).toBe((60 + 30) * 60 * 1000);
  });
  it('parses days', () => {
    expect(parseDuration('P2D')).toBe(2 * 24 * 60 * 60 * 1000);
  });
  it('parses weeks', () => {
    expect(parseDuration('P1W')).toBe(7 * 24 * 60 * 60 * 1000);
    expect(parseDuration('P1W2D')).toBe(9 * 24 * 60 * 60 * 1000);
  });
  it('parses minutes only', () => {
    expect(parseDuration('PT45M')).toBe(45 * 60 * 1000);
  });
  it('returns 0 for undefined', () => {
    expect(parseDuration(undefined)).toBe(0);
  });
  it('returns 0 for malformed', () => {
    expect(parseDuration('not-a-duration')).toBe(0);
  });
});

describe('parseLocalDateTime', () => {
  it('parses floating local time without applying timezone shift', () => {
    const d = parseLocalDateTime('2026-04-20T09:00:00');
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(3);
    expect(d.getDate()).toBe(20);
    expect(d.getHours()).toBe(9);
  });
});

describe('getEventStartDate / getEventEndDate malformed utc fallback', () => {
  // Mirrors webmail (#316): a malformed utcStart/utcEnd must fall back to the
  // floating `start` + duration instead of producing an Invalid Date, which
  // would silently drop the event from the day index and every view.
  it('falls back to start when utcStart is unparseable', () => {
    const d = getEventStartDate(ev({ utcStart: 'garbage' }));
    expect(isNaN(d.getTime())).toBe(false);
    expect(d.getHours()).toBe(9);
  });

  it('falls back to start + duration when utcEnd is unparseable', () => {
    const end = getEventEndDate(ev({ utcEnd: 'garbage', duration: 'PT1H' }));
    expect(isNaN(end.getTime())).toBe(false);
    const start = getEventStartDate(ev({}));
    expect(end.getTime() - start.getTime()).toBe(60 * 60 * 1000);
  });
});

describe('getTaskDueDate', () => {
  it('reads a timed due as wall time in the task zone', () => {
    const d = getTaskDueDate({ due: '2026-07-01T17:00:00', timeZone: 'Europe/Berlin' });
    expect(d?.toISOString()).toBe('2026-07-01T15:00:00.000Z');
    const winter = getTaskDueDate({ due: '2026-01-15T17:00:00', timeZone: 'Europe/Berlin' });
    expect(winter?.toISOString()).toBe('2026-01-15T16:00:00.000Z');
  });

  it('reads a floating due in the calendar time zone, like a floating event', () => {
    // Default setting: the device zone.
    expect(getTaskDueDate({ due: '2026-07-01T17:00:00' })?.getTime())
      .toBe(new Date('2026-07-01T17:00:00').getTime());
    useSettingsStore.setState({ calendarTimeZone: 'America/New_York' });
    try {
      expect(getTaskDueDate({ due: '2026-07-01T17:00:00' })?.toISOString())
        .toBe('2026-07-01T21:00:00.000Z');
      expect(getTaskDueDate({ due: '2026-07-01T17:00:00', timeZone: null })?.toISOString())
        .toBe('2026-07-01T21:00:00.000Z');
      // A due with its own zone keeps it.
      expect(getTaskDueDate({ due: '2026-07-01T17:00:00', timeZone: 'Europe/Berlin' })?.toISOString())
        .toBe('2026-07-01T15:00:00.000Z');
      // Dates stay dates.
      expect(getTaskDueDate({ due: '2026-07-01T00:00:00', showWithoutTime: true })?.getTime())
        .toBe(new Date('2026-07-01T00:00:00').getTime());
    } finally {
      useSettingsStore.setState({ calendarTimeZone: 'auto' });
    }
  });

  it('keeps date-only and all-day dues as calendar dates', () => {
    expect(getTaskDueDate({ due: '2026-07-01', timeZone: 'Europe/Berlin' })?.getTime())
      .toBe(new Date('2026-07-01T00:00:00').getTime());
    expect(getTaskDueDate({ due: '2026-07-01T00:00:00', timeZone: 'Europe/Berlin', showWithoutTime: true })?.getTime())
      .toBe(new Date('2026-07-01T00:00:00').getTime());
  });

  it('falls back to wall time for an unknown zone and returns null without a valid due', () => {
    expect(getTaskDueDate({ due: '2026-07-01T17:00:00', timeZone: 'Mars/Olympus' })?.getTime())
      .toBe(new Date('2026-07-01T17:00:00').getTime());
    expect(getTaskDueDate({ due: null })).toBeNull();
    expect(getTaskDueDate({ due: 'garbage', timeZone: 'Europe/Berlin' })).toBeNull();
  });
});

describe('timePattern', () => {
  it('maps 12h to an am/pm pattern and 24h (or undefined) to HH:mm', () => {
    expect(timePattern('12h')).toBe('h:mm a');
    expect(timePattern('24h')).toBe('HH:mm');
    expect(timePattern(undefined)).toBe('HH:mm');
  });
});

describe('eventTimeRange', () => {
  it('returns start, end, allDay for a timed event with utcStart/utcEnd', () => {
    const range = eventTimeRange(ev({
      utcStart: '2026-04-20T09:00:00Z',
      utcEnd: '2026-04-20T10:00:00Z',
      duration: 'PT1H',
    }));
    expect(range.allDay).toBe(false);
    expect(range.end.getTime() - range.start.getTime()).toBe(60 * 60 * 1000);
  });

  it('falls back to start + duration when utcEnd missing', () => {
    const range = eventTimeRange(ev({ duration: 'PT2H' }));
    expect(range.end.getTime() - range.start.getTime()).toBe(2 * 60 * 60 * 1000);
  });

  it('marks allDay when showWithoutTime', () => {
    const range = eventTimeRange(ev({ showWithoutTime: true, duration: 'P1D' }));
    expect(range.allDay).toBe(true);
  });
});

describe('eventsOnDay', () => {
  it('returns events that start on the given day', () => {
    const day = new Date(2026, 3, 20);
    const events = [
      ev({ id: 'a', start: '2026-04-20T09:00:00', duration: 'PT1H' }),
      ev({ id: 'b', start: '2026-04-21T09:00:00', duration: 'PT1H' }),
    ];
    const result = eventsOnDay(events, day);
    expect(result.map((e) => e.id)).toEqual(['a']);
  });

  it('returns multi-day events overlapping the given day', () => {
    const day = new Date(2026, 3, 21);
    const events = [
      ev({
        id: 'multi',
        start: '2026-04-20T00:00:00',
        showWithoutTime: true,
        duration: 'P3D',
      }),
    ];
    const result = eventsOnDay(events, day);
    expect(result.map((e) => e.id)).toEqual(['multi']);
  });

  it('does not return events that start exactly at midnight of the next day', () => {
    const day = new Date(2026, 3, 20);
    const events = [
      ev({
        id: 'edge',
        start: '2026-04-21T00:00:00',
        duration: 'PT1H',
      }),
    ];
    expect(eventsOnDay(events, day)).toHaveLength(0);
  });
});

describe('normalizeAllDayDuration', () => {
  it('rounds up to whole days', () => {
    expect(normalizeAllDayDuration('PT25H')).toBe('P2D');
  });
  it('returns at least P1D', () => {
    expect(normalizeAllDayDuration('PT1H')).toBe('P1D');
  });
  it('keeps the length of a stay counted in weeks', () => {
    expect(normalizeAllDayDuration('P2W')).toBe('P14D');
  });
  it('returns undefined when input undefined', () => {
    expect(normalizeAllDayDuration(undefined)).toBe(undefined);
  });
});

describe('buildAllDayDuration', () => {
  it('builds a one-day duration when same day', () => {
    const start = new Date(2026, 3, 20);
    expect(buildAllDayDuration(start, start)).toBe('P1D');
  });
  it('builds a multi-day duration inclusive of end', () => {
    const start = new Date(2026, 3, 20);
    const end = new Date(2026, 3, 22);
    expect(buildAllDayDuration(start, end)).toBe('P3D');
  });
});

describe('getCalendarColor', () => {
  it('uses provided color when present', () => {
    expect(getCalendarColor({ id: 'x', color: '#ff0000' })).toBe('#ff0000');
  });

  it('falls back to a deterministic palette color', () => {
    const a = getCalendarColor({ id: 'cal-1' });
    const b = getCalendarColor({ id: 'cal-1' });
    expect(a).toBe(b);
    expect(CALENDAR_COLOR_PALETTE).toContain(a);
  });

  it('returns the first palette color when undefined', () => {
    expect(getCalendarColor(undefined)).toBe(CALENDAR_COLOR_PALETTE[0]);
  });
});

describe('getEventColor', () => {
  it('prefers an explicit event color over a shared calendar local override', () => {
    const cal = { id: 'shared:c1', name: 'Team', color: '#10b981', colorIsLocalOverride: true } as never;
    expect(getEventColor({ calendarIds: { 'shared:c1': true }, color: '#ef4444' }, [cal])).toBe('#ef4444');
    expect(getEventColor({ calendarIds: { 'shared:c1': true } }, [cal])).toBe('#10b981');
  });

  it('takes the calendar\'s color for an event whose own is no color', () => {
    const cal = { id: 'c1', name: 'Team', color: '#10b981' } as never;
    expect(getEventColor({ calendarIds: { c1: true }, color: 'custom' }, [cal])).toBe('#10b981');
    expect(getEventColor({ calendarIds: { c1: true }, color: 'tomato' }, [cal])).toBe('tomato');
    expect(getEventColor({ calendarIds: { c1: true }, color: 'hsl(10, 50%, 50%)' }, [cal])).toBe('hsl(10, 50%, 50%)');
  });
});

describe('layoutOverlappingEvents', () => {
  it('packs non-overlapping events into the same column', () => {
    const day = new Date(2026, 3, 20);
    const events = [
      ev({
        id: 'a', start: '2026-04-20T09:00:00',
        utcStart: '2026-04-20T09:00:00Z', utcEnd: '2026-04-20T10:00:00Z',
        duration: 'PT1H',
      }),
      ev({
        id: 'b', start: '2026-04-20T10:00:00',
        utcStart: '2026-04-20T10:00:00Z', utcEnd: '2026-04-20T11:00:00Z',
        duration: 'PT1H',
      }),
    ];
    const layout = layoutOverlappingEvents(events, day);
    expect(layout).toHaveLength(2);
    expect(layout[0].column).toBe(0);
    expect(layout[1].column).toBe(0);
    expect(layout[0].totalColumns).toBe(1);
  });

  it('places overlapping events into separate columns', () => {
    const day = new Date(2026, 3, 20);
    const events = [
      ev({
        id: 'a', start: '2026-04-20T09:00:00',
        utcStart: '2026-04-20T09:00:00Z', utcEnd: '2026-04-20T11:00:00Z',
        duration: 'PT2H',
      }),
      ev({
        id: 'b', start: '2026-04-20T10:00:00',
        utcStart: '2026-04-20T10:00:00Z', utcEnd: '2026-04-20T12:00:00Z',
        duration: 'PT2H',
      }),
    ];
    const layout = layoutOverlappingEvents(events, day);
    expect(layout).toHaveLength(2);
    const cols = layout.map((l) => l.column).sort();
    expect(cols).toEqual([0, 1]);
    expect(layout[0].totalColumns).toBe(2);
  });

  it('skips all-day events', () => {
    const day = new Date(2026, 3, 20);
    const events = [
      ev({ id: 'all', showWithoutTime: true, duration: 'P1D' }),
    ];
    expect(layoutOverlappingEvents(events, day)).toHaveLength(0);
  });
});

// #149: events spread over free columns and over events they do not hide the
// text of, instead of every event of a cluster getting an equal share.
describe('layoutOverlappingEvents widths', () => {
  const day = new Date(2026, 3, 20);
  // Floating times, so the test reads the same in any time zone.
  const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
  const at = (id: string, from: string, to: string) => ev({
    id,
    start: `2026-04-20T${from}:00`,
    duration: `PT${minutes(to) - minutes(from)}M`,
  });
  // id -> [left, right] in hundredths of the day column.
  const frames = (events: CalendarEvent[]) => Object.fromEntries(
    layoutOverlappingEvents(events, day).map((l) => [
      l.event.id,
      [Math.round(l.left * 100), Math.round((l.left + l.width) * 100)],
    ]),
  );

  it('gives a lone event the whole column', () => {
    expect(frames([at('a', '09:00', '10:00')])).toEqual({ a: [0, 100] });
  });

  it('keeps events that start together side by side', () => {
    expect(frames([at('a', '09:00', '10:00'), at('b', '09:00', '10:00')]))
      .toEqual({ a: [0, 50], b: [50, 100] });
  });

  it('keeps an event beside one whose start time it would cover', () => {
    // 30 minutes clears a title, not the time under it.
    expect(frames([at('a', '09:00', '10:00'), at('b', '09:30', '10:30')]))
      .toEqual({ a: [0, 50], b: [50, 100] });
  });

  it('draws a later event over a long one, set in from its edge', () => {
    expect(frames([at('a', '09:00', '12:00'), at('b', '10:00', '11:00')]))
      .toEqual({ a: [0, 100], b: [13, 100] });
  });

  it('lets a short event be covered once its title is clear', () => {
    expect(frames([at('a', '09:00', '09:40'), at('b', '09:30', '10:30')]))
      .toEqual({ a: [0, 100], b: [13, 100] });
  });

  it('sets each further event in from the ones under it', () => {
    expect(frames([
      at('a', '09:00', '13:00'),
      at('b', '10:00', '12:00'),
      at('c', '11:00', '12:00'),
    ])).toEqual({ a: [0, 100], b: [8, 100], c: [17, 100] });
  });

  it('spreads an event into a column that is free while it runs', () => {
    // c cannot be drawn over a (it would cover its time), but b has ended.
    expect(frames([
      at('a', '09:00', '11:00'),
      at('b', '09:00', '09:30'),
      at('c', '09:30', '10:30'),
    ])).toEqual({ a: [0, 50], b: [50, 100], c: [50, 100] });
    expect(frames([
      at('a', '09:00', '10:00'),
      at('b', '09:00', '10:00'),
      at('c', '09:00', '12:00'),
      at('d', '10:00', '11:00'),
    ])).toMatchObject({ d: [8, 100] });
  });

  it('counts the room a short block is drawn in, not only its length', () => {
    // A block is never drawn under 25 minutes tall.
    expect(frames([at('a', '09:00', '10:00'), at('z', '09:00', '09:00')]))
      .toEqual({ a: [0, 50], z: [50, 100] });
    // y ends at 9:00 but is drawn until 9:20: z stays out of its column.
    expect(frames([
      at('x', '08:50', '11:00'),
      at('w', '08:50', '09:00'),
      at('y', '08:55', '09:00'),
      at('z', '09:00', '10:00'),
    ])).toMatchObject({ y: [67, 100], z: [33, 67] });
  });

  it('lays out the example from the issue', () => {
    const got = frames([
      at('a', '04:00', '08:00'),
      at('b', '04:00', '07:45'),
      at('c', '04:00', '05:00'),
      at('d', '04:00', '05:00'),
      at('e', '04:45', '05:45'),
      at('f', '05:00', '06:00'),
      at('g', '05:45', '06:45'),
      at('h', '06:45', '07:45'),
    ]);
    // Four start together and stay side by side; the short ones end at 5.
    expect(got).toMatchObject({ a: [0, 20], b: [20, 40], c: [40, 60], d: [60, 100] });
    // 4:45 lies over the 4-5 event beside it; 5-6 would cover its title, so they stay apart.
    expect(got.e).toEqual([65, 100]);
    expect(got.f).toEqual([25, 60]);
    // The later ones lie over the long two, each set in from what it covers.
    expect(got.g).toEqual([30, 100]);
    expect(got.h).toEqual([25, 100]);
  });

  it('never makes an event narrower than its column, and returns later starts last', () => {
    const events = [
      at('a', '08:00', '12:00'), at('b', '08:15', '09:00'), at('c', '08:50', '10:10'),
      at('d', '09:00', '09:20'), at('e', '09:10', '11:00'), at('f', '09:40', '10:00'),
      at('g', '10:00', '12:30'), at('h', '10:05', '10:35'), at('i', '11:15', '12:00'),
    ];
    const layout = layoutOverlappingEvents(events, day);
    expect(layout).toHaveLength(events.length);
    layout.forEach((l, i) => {
      expect(l.left).toBeLessThanOrEqual(l.column / l.totalColumns + 1e-9);
      expect(l.left + l.width).toBeGreaterThanOrEqual((l.column + 1) / l.totalColumns - 1e-9);
      expect(l.left + l.width).toBeLessThanOrEqual(1 + 1e-9);
      if (i > 0) expect(l.startMinutes).toBeGreaterThanOrEqual(layout[i - 1].startMinutes);
    });
    // Where two blocks share ground, the one on top starts below the other's text.
    for (const under of layout) {
      for (const over of layout) {
        if (under === over || over.startMinutes < under.startMinutes) continue;
        // One after the other in a column, as before: a short block's
        // minimum height can reach into the next.
        if (under.column === over.column) continue;
        const shareTime = over.startMinutes < Math.max(under.endMinutes, under.startMinutes + 25);
        const shareWidth = over.left < under.left + under.width - 1e-9
          && under.left < over.left + over.width - 1e-9;
        if (!shareTime || !shareWidth) continue;
        const clear = under.endMinutes - under.startMinutes >= 45 ? 45 : 30;
        expect(over.startMinutes - under.startMinutes).toBeGreaterThanOrEqual(clear);
      }
    }
  });

  it('keeps a wrapping title above the event drawn over it (#126)', () => {
    const [a, b] = layoutOverlappingEvents([at('a', '09:00', '12:00'), at('b', '10:00', '11:00')], day);
    expect(a.coveredFromMinutes).toBe(600);
    expect(b.coveredFromMinutes).toBeNull();
    // 48 px an hour: a three-hour block has room for eight lines, the hour
    // above b for two and the time under them.
    const height = 3 * 48 - 1;
    expect(timedTitleLines(timedTextHeight(a, height, 48), true)).toBe(2);
    expect(timedTextHeight(b, 47, 48)).toBe(47);
    // Side by side, nothing lies over either.
    const pair = layoutOverlappingEvents([at('c', '09:00', '10:00'), at('d', '09:30', '10:30')], day);
    expect(pair.map((l) => l.coveredFromMinutes)).toEqual([null, null]);
  });

  it('leaves more room above an event drawn over another at a bigger system text size', () => {
    const events = [at('a', '09:00', '10:30'), at('b', '09:45', '10:45')];
    const framesAt = (fontScale: number) => layoutOverlappingEvents(events, day, fontScale)
      .map((l) => [Math.round(l.left * 100), Math.round((l.left + l.width) * 100)]);
    expect(framesAt(1)).toEqual([[0, 100], [13, 100]]);
    // The title and time take 40 px at 1.3, more than the 36 px of 45 minutes.
    expect(framesAt(1.3)).toEqual([[0, 50], [50, 100]]);
  });
});

// Stalwart 1.0 accepts a calendar colour only as #rgb, #rrggbb or a CSS name
// (groupware/src/calendar/color.rs). The edit sheet sent the colour with
// every rename, so a calendar another client coloured with Apple's 8-digit
// hex could not be renamed.
describe('changedCalendarFields', () => {
  const apple = { id: 'c1', name: 'Home', color: '#FF2968FF', description: 'Family' };

  it('sends only the new name of a calendar whose colour came from another client', () => {
    expect(changedCalendarFields(apple, { name: 'House', color: '#FF2968FF', description: 'Family' })).toEqual({ name: 'House' });
  });

  it('sends a colour the user picked, and clears an emptied description', () => {
    expect(changedCalendarFields(apple, { name: 'Home', color: '#3b82f6', description: '' })).toEqual({
      color: '#3b82f6',
      description: null,
    });
  });

  it('compares with the colour the editor showed for a calendar without one', () => {
    const plain = { id: 'c2', name: 'Work' };
    expect(changedCalendarFields(plain, { name: 'Work', color: getCalendarColor(plain).toUpperCase(), description: '' })).toEqual({});
  });
});

describe('reopenedEdit', () => {
  it('puts the unsaved edits over the event and drops cleared fields', () => {
    const event = {
      id: 'e1', title: 'Team sync', start: '2026-10-19T10:00:00', duration: 'PT30M',
      locations: { l: { '@type': 'Location', name: 'Room 2' } },
    } as unknown as CalendarEvent;
    const reopened = reopenedEdit(event, { title: 'Team sync (moved)', start: '2026-10-19T11:00:00', locations: null });
    expect(reopened.id).toBe('e1');
    expect(reopened.title).toBe('Team sync (moved)');
    expect(reopened.start).toBe('2026-10-19T11:00:00');
    expect(reopened.duration).toBe('PT30M');
    expect('locations' in reopened).toBe(false);
  });

  it('shows the time the user set, not the stored one', () => {
    const event = ev({
      start: '2026-10-19T10:00:00', duration: 'PT1H', timeZone: 'UTC',
      utcStart: '2026-10-19T10:00:00Z', utcEnd: '2026-10-19T11:00:00Z',
    });
    const at = (e: CalendarEvent) => [getEventStartDate(e).getTime(), getEventEndDate(e).getTime()];
    const [start, end] = at(event);
    expect(at(reopenedEdit(event, { start: '2026-10-19T12:00:00', duration: 'PT2H', timeZone: 'UTC' })))
      .toEqual([start + 2 * 3_600_000, end + 3 * 3_600_000]);
    expect(at(reopenedEdit(event, { start: event.start, duration: event.duration, title: 'New' }))).toEqual([start, end]);
  });
});

describe('duplicateEventData', () => {
  const event = ev({
    privacy: 'private', color: '#3b82f6', categories: { work: true }, keywords: { plan: true },
    alerts: { a: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT15M' }, action: 'display' } },
  } as Partial<CalendarEvent>);

  it('keeps the privacy, colour, categories and reminders of the event', () => {
    expect(duplicateEventData(event)).toMatchObject({
      title: 't', start: '2026-04-21T09:00:00', privacy: 'private', color: '#3b82f6',
      categories: { work: true }, keywords: { plan: true }, alerts: event.alerts,
    });
  });

  it('puts the copy on the default reminders when the event uses them', () => {
    const copy = duplicateEventData({ ...event, useDefaultAlerts: true });
    expect(copy.useDefaultAlerts).toBe(true);
    expect(copy).not.toHaveProperty('alerts');
  });

  it('never makes a public copy of a private event in a calendar shared with the user', () => {
    expect(duplicateEventData({ ...event, isShared: true }).privacy).toBe('private');
    expect(duplicateEventData({ ...event, isShared: true, privacy: 'public' })).not.toHaveProperty('privacy');
  });
});

describe('getTimedEventBoundsForDay on DST change days', () => {
  it('places events by wall-clock time, not elapsed time since midnight', () => {
    const tz = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    try {
      // 2026-10-25 has 25 hours in Berlin; 12:51 CET is 13h51m after midnight.
      const fallBack = ev({
        start: '2026-10-25T12:51:00',
        timeZone: 'Europe/Berlin',
        utcStart: '2026-10-25T11:51:00Z',
        utcEnd: '2026-10-25T12:16:00Z',
        duration: 'PT25M',
      });
      expect(getTimedEventBoundsForDay(fallBack, new Date(2026, 9, 25))).toMatchObject({
        startMinutes: 12 * 60 + 51,
        endMinutes: 13 * 60 + 16,
      });

      // 2026-03-29 has 23 hours; 09:00 CEST is 8h after midnight.
      const springForward = ev({
        start: '2026-03-29T09:00:00',
        timeZone: 'Europe/Berlin',
        utcStart: '2026-03-29T07:00:00Z',
        utcEnd: '2026-03-29T08:00:00Z',
        duration: 'PT1H',
      });
      expect(getTimedEventBoundsForDay(springForward, new Date(2026, 2, 29))).toMatchObject({
        startMinutes: 9 * 60,
        endMinutes: 10 * 60,
      });
    } finally {
      process.env.TZ = tz;
    }
  });
});

describe('all-day events across a clock change', () => {
  const days = (event: CalendarEvent) => [...buildEventDayIndex([event]).keys()];
  const allDay = (start: string, duration: string) =>
    ev({ start: `${start}T00:00:00`, showWithoutTime: true, timeZone: null, duration });

  // The clocks change on 28 March and 31 October 2027 in Berlin, on 14 March
  // and 7 November in New York, on 4 April and 26 September in Auckland, and
  // at midnight on 5 September in Santiago.
  it.each([
    ['Europe/Berlin', '2027-03-28', 'P1D', ['2027-03-28']],
    ['Europe/Berlin', '2027-03-27', 'P2D', ['2027-03-27', '2027-03-28']],
    ['Europe/Berlin', '2027-10-31', 'P1D', ['2027-10-31']],
    ['Europe/Berlin', '2027-10-30', 'P2D', ['2027-10-30', '2027-10-31']],
    ['America/New_York', '2027-03-14', 'P1D', ['2027-03-14']],
    ['America/New_York', '2027-03-13', 'P2D', ['2027-03-13', '2027-03-14']],
    ['America/New_York', '2027-11-07', 'P1D', ['2027-11-07']],
    ['Pacific/Auckland', '2027-04-04', 'P1D', ['2027-04-04']],
    ['Pacific/Auckland', '2027-04-03', 'P2D', ['2027-04-03', '2027-04-04']],
    ['Pacific/Auckland', '2027-09-26', 'P1D', ['2027-09-26']],
    ['Pacific/Auckland', '2027-09-23', 'P1W', [
      '2027-09-23', '2027-09-24', '2027-09-25', '2027-09-26', '2027-09-27', '2027-09-28', '2027-09-29',
    ]],
    ['America/Santiago', '2027-09-05', 'P1D', ['2027-09-05']],
    ['America/Santiago', '2027-09-04', 'P1D', ['2027-09-04']],
  ])('covers its own days only, in %s from %s for %s', (zone, start, duration, expected) => {
    const tz = process.env.TZ;
    process.env.TZ = zone;
    try {
      const event = allDay(start, duration);
      expect(days(event)).toEqual(expected);
      expect(dayKey(getEventDayBounds(event).endDay)).toBe(expected[expected.length - 1]);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});

describe('events without a length', () => {
  // Made in each test: the ones above change the device's zone.
  let day: Date;
  let before: Date;
  let after: Date;
  beforeEach(() => {
    day = new Date(2026, 3, 20);
    before = new Date(2026, 3, 19);
    after = new Date(2026, 3, 21);
  });

  it('gives an all-day event without a duration its one day', () => {
    const event = ev({ start: '2026-04-20T00:00:00', showWithoutTime: true, timeZone: null });
    expect([...buildEventDayIndex([event]).keys()]).toEqual(['2026-04-20']);
    expect(eventsOnDay([event], day)).toHaveLength(1);
    expect(eventsOnDay([event], after)).toHaveLength(0);
  });

  it('keeps an event that starts and ends at midnight on the day it starts', () => {
    const event = ev({ start: '2026-04-20T00:00:00', duration: 'PT0S' });
    expect([...buildEventDayIndex([event]).keys()]).toEqual(['2026-04-20']);
    expect(eventsOnDay([event], day)).toHaveLength(1);
    expect(eventsOnDay([event], before)).toHaveLength(0);
    expect(getTimedEventBoundsForDay(event, day)).toMatchObject({ startMinutes: 0, endMinutes: 0 });
    expect(getTimedEventBoundsForDay(event, before)).toBeNull();
  });

  it('does not carry an event that ends at midnight into the next day', () => {
    const event = ev({ start: '2026-04-19T22:00:00', duration: 'PT2H' });
    expect([...buildEventDayIndex([event]).keys()]).toEqual(['2026-04-19']);
    expect(getTimedEventBoundsForDay(event, day)).toBeNull();
  });
});

describe('getEventEndDate', () => {
  // #837: Stalwart stores a DTEND equal to DTSTART as no duration and ends
  // the event at 23:59:59 of its day.
  it('ends a timed event without a duration at its start, whatever utcEnd says', () => {
    const zero = ev({ start: '2026-03-02T09:00:00', utcStart: '2026-03-02T09:00:00Z', utcEnd: '2026-03-02T23:59:59Z' });
    delete (zero as Partial<CalendarEvent>).duration;
    expect(getEventEndDate(zero).getTime()).toBe(getEventStartDate(zero).getTime());
  });
});
