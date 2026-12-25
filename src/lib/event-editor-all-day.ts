import { isSameDay } from 'date-fns';

export interface TimeSpan {
  start: Date;
  end: Date;
}

/**
 * The times an all-day form (`days`, `end` being its last day) gets when
 * All-day is switched off. `before` has the times the form had when it was
 * switched on: they come back, on the days the form shows now. An event that
 * was all-day from the start has none and takes the time of `now`, for an
 * hour on its last day.
 */
export function timesWithoutAllDay(days: TimeSpan, before: TimeSpan | null, now: Date): TimeSpan {
  if (before && isSameDay(days.start, before.start) && isSameDay(days.end, before.end)) return before;
  const at = (day: Date, clock: Date) => {
    const date = new Date(day);
    date.setHours(clock.getHours(), clock.getMinutes(), 0, 0);
    return date;
  };
  if (!before) return { start: at(days.start, now), end: new Date(at(days.end, now).getTime() + 60 * 60_000) };
  const start = at(days.start, before.start);
  const end = at(days.end, before.end);
  if (end > start) return { start, end };
  // A night that now starts and ends on one day keeps its length.
  const length = Math.max(before.end.getTime() - before.start.getTime(), 15 * 60_000);
  return { start, end: new Date(start.getTime() + length) };
}
