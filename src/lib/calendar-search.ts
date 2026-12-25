import { format, parseISO } from 'date-fns';
import type { CalendarEvent } from '../api/types';
import { getEventEndDate, getEventStartDate } from './calendar-utils';
import { expandRecurringEvents } from './recurrence-expansion';
import { isServerRecurrenceInstance, parseDurationSeconds } from './recurrence-instances';

// Event search in the calendar (webmail components/calendar/calendar-search
// and hooks/use-calendar-event-search): the loaded events answer at once,
// the server's CalendarEvent/query `text` filter adds the rest.

/** The words of a search, lower case; every one has to match. */
export function searchTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).map((w) => w.trim()).filter(Boolean);
}

/** The CalendarEvent/query filter for the words: one `text` condition each. */
export function searchFilter(terms: string[]): Record<string, unknown> | null {
  if (terms.length === 0) return null;
  if (terms.length === 1) return { text: terms[0] };
  return { operator: 'AND', conditions: terms.map((text) => ({ text })) };
}

/** What a search looks at: title, description, places and participants. */
function eventFields(event: CalendarEvent): string[] {
  const fields = [event.title ?? '', event.description ?? ''];
  for (const location of Object.values(event.locations ?? {})) if (location?.name) fields.push(location.name);
  for (const p of Object.values(event.participants ?? {})) {
    if (p.name) fields.push(p.name);
    if (p.email) fields.push(p.email);
    if (p.calendarAddress) fields.push(p.calendarAddress.replace(/^mailto:/i, ''));
  }
  return fields.map((f) => f.toLowerCase());
}

/** Whether every word of the search is in one of the event's fields. */
export function eventMatches(event: CalendarEvent, terms: string[]): boolean {
  if (terms.length === 0) return false;
  const fields = eventFields(event);
  return terms.every((term) => fields.some((field) => field.includes(term)));
}

export interface EventSearchResults {
  /** Still to come or going on, soonest first. */
  upcoming: CalendarEvent[];
  /** Over, latest first. */
  past: CalendarEvent[];
}

// One row per event: a series found as loaded occurrences and as the
// server's base event shows once. An occurrence renamed on its own keeps a
// row of its own.
const seriesKey = (event: CalendarEvent) =>
  `${event.accountId ?? ''} ${event.uid || event.originalId || event.id} ${event.title ?? ''}`;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The occurrence of a stored series a search shows: the one going on at `now`
 * or the next to come, else the last. Looks ahead step by step, as far as a
 * rule can pause (a yearly one on 29 February skips up to seven years).
 */
function shownOccurrence(series: CalendarEvent, now: number): CalendarEvent | null {
  const ends = (event: CalendarEvent) => getEventEndDate(event).getTime();
  const starts = (event: CalendarEvent) => getEventStartDate(event).getTime();
  const between = (from: number, to: number) => {
    const local = (ms: number) => format(new Date(ms), "yyyy-MM-dd'T'HH:mm:ss");
    return expandRecurringEvents([series], local(from), local(to)).filter((event) => !Number.isNaN(starts(event)));
  };
  // A day more on each side covers the zones.
  const from = now - (parseDurationSeconds(series.duration) ?? 0) * 1000 - 2 * DAY_MS;
  const interval = Math.max(1, ...(series.recurrenceRules ?? []).map((rule) => rule.interval ?? 1));
  for (const days of [40, 400, 366 * 8 * interval]) {
    const next = between(from, Math.min(now + days * DAY_MS, Date.UTC(9998, 0)))
      .filter((event) => ends(event) >= now)
      .sort((a, b) => starts(a) - starts(b))[0];
    if (next) return next;
  }
  // Over: back from its end, a year at a time (one expansion holds 500 occurrences).
  const untils = (series.recurrenceRules ?? []).map((rule) => (rule.until ? parseISO(rule.until).getTime() : now));
  const first = parseISO(series.start).getTime() - 2 * DAY_MS;
  for (let to = Math.min(now, Math.max(...untils)) + 2 * DAY_MS; to > first; to -= 366 * DAY_MS) {
    const last = between(to - 366 * DAY_MS, to).sort((a, b) => starts(b) - starts(a))[0];
    if (last) return last;
  }
  return null;
}

/**
 * The rows of a search: of a series' loaded occurrences the next one to
 * come, else the last; the server's events add what the loaded window
 * lacks, a series the occurrence it has next. Tasks and events without a start are left out.
 */
export function orderSearchResults(
  local: CalendarEvent[],
  remote: CalendarEvent[],
  now: number,
): EventSearchResults {
  const ends = (event: CalendarEvent) => getEventEndDate(event).getTime();
  const starts = (event: CalendarEvent) => getEventStartDate(event).getTime();
  const bySeries = new Map<string, CalendarEvent>();
  for (const event of local) {
    if (!event.start) continue;
    const key = seriesKey(event);
    const kept = bySeries.get(key);
    if (!kept) {
      bySeries.set(key, event);
      continue;
    }
    const keptUpcoming = ends(kept) >= now;
    const upcoming = ends(event) >= now;
    if (upcoming && (!keptUpcoming || starts(event) < starts(kept))) bySeries.set(key, event);
    else if (!upcoming && !keptUpcoming && starts(event) > starts(kept)) bySeries.set(key, event);
  }
  for (const event of remote) {
    if (!event.start) continue;
    const key = seriesKey(event);
    const kept = bySeries.get(key);
    if (event.recurrenceRules?.length && !event.recurrenceId && !isServerRecurrenceInstance(event)) {
      if (!kept || ends(kept) < now) bySeries.set(key, shownOccurrence(event, now) ?? kept ?? event);
    } else if (!kept) {
      bySeries.set(key, event);
    }
  }
  const upcoming: CalendarEvent[] = [];
  const past: CalendarEvent[] = [];
  for (const event of bySeries.values()) {
    if (Number.isNaN(starts(event))) continue;
    (ends(event) >= now ? upcoming : past).push(event);
  }
  upcoming.sort((a, b) => starts(a) - starts(b));
  past.sort((a, b) => starts(b) - starts(a));
  return { upcoming, past };
}
