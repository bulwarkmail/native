import { addDays, format, isAfter } from 'date-fns';
import type { CalendarEvent } from '../api/types';
import { getEventStartDate } from './calendar-utils';
import { timePattern, type TimeFormat } from './time-pattern';

/** How far ahead a contact's upcoming events are looked for. */
export const EVENT_LOOKAHEAD_DAYS = 365;
const EVENT_LIMIT = 5;

function eventInvolvesContact(event: CalendarEvent, addresses: Set<string>): boolean {
  if (event.participants) {
    for (const p of Object.values(event.participants)) {
      const addr = p.email?.trim().toLowerCase();
      if (addr && addresses.has(addr)) return true;
      if (p.sendTo) {
        for (const target of Object.values(p.sendTo)) {
          const m = typeof target === 'string' ? target.match(/mailto:(.+)/i) : null;
          if (m && addresses.has(m[1].trim().toLowerCase())) return true;
        }
      }
    }
  }
  return false;
}

/** The next events with one of `addresses` after the display date `now`, soonest first. */
export function pickUpcomingEvents(events: CalendarEvent[], addresses: string[], now: Date): CalendarEvent[] {
  const wanted = new Set(addresses);
  const horizon = addDays(now, EVENT_LOOKAHEAD_DAYS);
  return events
    .filter((event) => eventInvolvesContact(event, wanted))
    .map((event) => ({ event, start: getEventStartDate(event) }))
    .filter(({ start }) => isAfter(start, now) && !isAfter(start, horizon))
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .slice(0, EVENT_LIMIT)
    .map(({ event }) => event);
}

/** A contact's event time in the calendar's time zone and the 12- or 24-hour setting (#1616); an all-day event says so. */
export function formatContactEventTime(
  event: Pick<CalendarEvent, 'start' | 'utcStart' | 'timeZone' | 'showWithoutTime'>,
  timeFormat: TimeFormat,
  allDayLabel: string,
): string {
  if (event.showWithoutTime) return allDayLabel;
  const d = getEventStartDate(event);
  return isNaN(d.getTime()) ? '' : format(d, timePattern(timeFormat));
}
