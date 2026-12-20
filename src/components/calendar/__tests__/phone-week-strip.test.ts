import { describe, expect, it } from 'vitest';
import type { CalendarEvent } from '../../../api/types';
import { WEEK_STRIP_DOTS, weekStripDots } from '../PhoneWeekStrip';

function makeEvent(id: string, start: string, duration = 'PT1H', showWithoutTime = false): CalendarEvent {
  return {
    id,
    title: id,
    start,
    duration,
    showWithoutTime,
    calendarIds: { cal1: true },
  } as unknown as CalendarEvent;
}

describe('weekStripDots', () => {
  const weekStart = new Date(2026, 11, 14); // Mon Dec 14, 2026

  it('caps dots per day at WEEK_STRIP_DOTS and keeps order and hollow flag', () => {
    const events = [
      makeEvent('e1', '2026-12-15T09:00:00'),
      makeEvent('e2', '2026-12-15T10:00:00'),
      makeEvent('e3', '2026-12-15T11:00:00'),
      makeEvent('e4', '2026-12-15T12:00:00'),
    ];
    const dots = weekStripDots(weekStart, events, (ev) => ({
      color: ev.id === 'e2' ? '#ff0000' : '#0000ff',
      hollow: ev.id === 'e2',
    }));

    expect(dots.get('2026-12-15')).toHaveLength(WEEK_STRIP_DOTS);
    expect(dots.get('2026-12-15')).toEqual([
      { color: '#0000ff', hollow: false },
      { color: '#ff0000', hollow: true },
      { color: '#0000ff', hollow: false },
    ]);
    expect(dots.get('2026-12-14')).toEqual([]);
  });

  it('spans multi-day events across each day in the week', () => {
    const events = [makeEvent('span', '2026-12-13T00:00:00', 'P4D', true)];
    const dots = weekStripDots(weekStart, events, () => ({ color: '#22c55e', hollow: false }));

    expect(dots.get('2026-12-14')).toEqual([{ color: '#22c55e', hollow: false }]);
    expect(dots.get('2026-12-15')).toEqual([{ color: '#22c55e', hollow: false }]);
    expect(dots.get('2026-12-16')).toEqual([{ color: '#22c55e', hollow: false }]);
    expect(dots.get('2026-12-17')).toEqual([]);
  });

  it('ignores events outside the week and malformed start dates', () => {
    const events = [
      makeEvent('before', '2026-12-10T09:00:00'),
      makeEvent('after', '2026-12-21T00:00:00'),
      makeEvent('bad', 'not-a-date'),
    ];
    const dots = weekStripDots(weekStart, events, () => ({ color: '#000000', hollow: false }));

    for (const dayDots of dots.values()) {
      expect(dayDots).toEqual([]);
    }
  });
});
