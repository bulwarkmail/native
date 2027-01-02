/**
 * Client-side recurrence expansion for JSCalendar events.
 *
 * Implements JSCalendar 2.0 (draft-ietf-calext-jscalendarbis-15) §3.3.3.1
 * recurrence rule interpretation: implicit byX addition, byX filtering,
 * bySetPosition. Mobile port of webmail's lib/recurrence-expansion.ts.
 *
 * Used for servers that do not accept the synthetic ids produced by
 * CalendarEvent/query?expandRecurrences=true in CalendarEvent/set (Stalwart
 * before 0.16.20, see lib/recurrence-instances.ts), and for a range the
 * server refuses to expand: raw events (with real, mutable ids) are fetched
 * and recurring series are expanded into individual occurrences on the
 * device. Occurrences the server already expanded pass through unchanged.
 */

import { addDays, addMonths, addWeeks, addYears, differenceInCalendarDays, format, parseISO } from 'date-fns';
import type { CalendarEvent, RecurrenceRule } from '../api/types';
import { shiftInstant } from './zoned-time';
import { applyOverridePatch, isServerRecurrenceInstance, parseDurationParts, parseDurationSeconds } from './recurrence-instances';

type NDay = { day: string; nthOfPeriod?: number };

const DAY_INDEX: Record<string, number> = { su: 0, mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6 };
const INDEX_TO_DAY: string[] = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];

/**
 * Given an event list and a date range, return an array of "virtual" occurrence
 * events. Each occurrence carries a synthetic `id` (for dedup in React) and an
 * `originalId` field that points back to the real server-side ID so the store
 * can use it for mutations.
 *
 * Non-recurring events pass through. For recurring events the master is **not**
 * returned - only expanded instances within the range.
 */
export function expandRecurringEvents(
  events: CalendarEvent[],
  rangeStart: string,
  rangeEnd: string,
): CalendarEvent[] {
  const start = parseISO(rangeStart);
  const end = parseISO(rangeEnd);
  const result: CalendarEvent[] = [];

  // Skip server-returned override instances belonging to a master we already
  // see; the master's recurrenceOverrides covers them.
  const recurringUids = new Set<string>();
  for (const event of events) {
    if (event.recurrenceRules?.length && event.uid && !event.recurrenceId) {
      recurringUids.add(event.uid);
    }
  }

  for (const event of events) {
    if (event.recurrenceId && event.uid && recurringUids.has(event.uid)) continue;

    // An occurrence the server already expanded is a single instance even
    // though it carries its series' recurrence rule (lib/recurrence-instances
    // hydrates it with that); never expand it again.
    if (!event.recurrenceRules?.length || isServerRecurrenceInstance(event)) {
      result.push(event);
      continue;
    }

    result.push(...expandEvent(event, start, end));
  }

  return result;
}

/**
 * How many occurrences `rule` gives a series that starts at `start` before
 * `before`, both LocalDateTimes on the series' own wall clock, its start
 * included: how much of the rule's COUNT the part of the series before
 * `before` uses up (the start counts as the first occurrence, RFC 5545).
 */
export function occurrencesBefore(start: string, rule: RecurrenceRule, before: string): number {
  const from = dateForWall(start);
  const until = dateForWall(before);
  if (isNaN(from.getTime()) || isNaN(until.getTime()) || until <= from) return 0;
  return generateDates(from, rule, from, until, true, Infinity).length;
}

/**
 * Whether a series that starts at `start` and repeats by `rules` has an
 * occurrence at `recurrenceId`, both LocalDateTimes on its own wall clock.
 * Its start always is one.
 */
export function seriesOccursAt(
  start: string,
  rules: RecurrenceRule[] | null | undefined,
  recurrenceId: string,
): boolean {
  const from = dateForWall(start);
  const at = dateForWall(recurrenceId);
  if (isNaN(from.getTime()) || isNaN(at.getTime())) return false;
  if (at.getTime() === from.getTime()) return true;
  const until = new Date(at.getTime() + 1000);
  return (rules ?? []).some((rule) => generateDates(from, rule, at, until).some((date) => date.getTime() === at.getTime()));
}

/**
 * Dates stand for wall-clock times through their device-local fields. A
 * wall time the device's clock skips (its own DST gap) can't be one: the
 * Date moves past the gap. Such a Date carries the wall time it stands for
 * here, so a series in another zone keeps its times on the device's DST day.
 */
const intendedWall = new WeakMap<Date, string>();

/** The LocalDateTime `date` stands for. */
export function wallString(date: Date): string {
  return intendedWall.get(date) ?? format(date, "yyyy-MM-dd'T'HH:mm:ss");
}

/** A Date for the LocalDateTime `wall` ("yyyy-MM-ddTHH:mm:ss"), remembering it when the device's clock skips it. */
export function dateForWall(wall: string): Date {
  const date = parseISO(wall);
  const wallMs = localDateTimeAsUtc(wall);
  if (!isNaN(date.getTime()) && wallMs !== null && wallAsUtc(date) !== wallMs) {
    intendedWall.set(date, utcFieldsString(wallMs));
  }
  return date;
}

/** Year, month (from 0), day, hour, minute and second of a wall time. */
type WallFields = [number, number, number, number, number, number];
/** Its hour, minute and second. */
type WallTime = [number, number, number];

/** The fields of the wall time `date` stands for. */
function wallFields(date: Date): WallFields {
  const w = new Date(localDateTimeAsUtc(intendedWall.get(date) ?? '') ?? wallAsUtc(date));
  return [w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes(), w.getUTCSeconds()];
}

/** The UTC fields of `ms` as a LocalDateTime. */
function utcFieldsString(ms: number): string {
  const w = new Date(ms);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(w.getUTCFullYear(), 4)}-${pad(w.getUTCMonth() + 1)}-${pad(w.getUTCDate())}`
    + `T${pad(w.getUTCHours())}:${pad(w.getUTCMinutes())}:${pad(w.getUTCSeconds())}`;
}

/** The wall-clock fields of a LocalDateTime as a UTC timestamp, read from its digits. */
function localDateTimeAsUtc(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(value);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
}

/**
 * The wall time `y-m-d h:mi:s` names in `timeZone`: itself, or past the gap
 * when that zone's clock skips it (as a device-local Date would move). Null
 * for an unknown zone.
 */
function wallInZone(fields: WallFields, timeZone: string): string | null {
  const formatter = getTzFormatter(timeZone);
  if (!formatter) return null;
  const wallMs = Date.UTC(...fields);
  const instant = zonedWallMsToUtc(wallMs, formatter);
  const found = wallClockAsUtcTimestamp(formatter, instant);
  // West of UTC a skipped time comes out before the gap, by the gap's length.
  return utcFieldsString(found < wallMs ? wallClockAsUtcTimestamp(formatter, instant + wallMs - found) : found);
}

// By the wall time: two times can share a Date where the device's clock skips the first.
function occurrenceDateKey(master: CalendarEvent, date: Date): string {
  return master.showWithoutTime ? format(date, 'yyyy-MM-dd') : wallString(date);
}

function expandEvent(
  master: CalendarEvent,
  rangeStart: Date,
  rangeEnd: Date,
): CalendarEvent[] {
  const eventStart = dateForWall(master.start.slice(0, 19));
  if (isNaN(eventStart.getTime())) return [];
  // Occurrences are built on the event's own clock (see wallInZone).
  const zone = !master.showWithoutTime && master.timeZone ? master.timeZone : undefined;

  const rules = master.recurrenceRules || [];
  const overrides = master.recurrenceOverrides || {};
  const occurrences: CalendarEvent[] = [];
  const seenDates = new Set<string>();

  // RFC 8984 §4.3.3: occurrences produced by excludedRecurrenceRules
  // (iCalendar EXRULE) are removed from the recurrence set.
  const excludedDates = new Set<string>();
  for (const exRule of master.excludedRecurrenceRules || []) {
    // includeStartDate=false: "the series start is always an occurrence"
    // applies to recurrence rules, not to exclusion rules.
    for (const date of generateDates(eventStart, exRule, rangeStart, rangeEnd, false, undefined, zone)) {
      excludedDates.add(occurrenceDateKey(master, date));
    }
  }

  for (const rule of rules) {
    const dates = generateDates(eventStart, rule, rangeStart, rangeEnd, true, undefined, zone);
    for (const date of dates) {
      const dateKey = occurrenceDateKey(master, date);

      if (excludedDates.has(dateKey)) continue;
      if (seenDates.has(dateKey)) continue;
      seenDates.add(dateKey);

      const recurrenceId = master.showWithoutTime
        ? format(date, "yyyy-MM-dd'T'00:00:00")
        : wallString(date);

      const override = overrides[recurrenceId] as
        | (Partial<CalendarEvent> & { excluded?: boolean })
        | undefined;
      if (override?.excluded) continue;

      const occurrence = createOccurrence(master, date, recurrenceId, override);
      if (isInRange(occurrence, date, override, rangeStart, rangeEnd)) occurrences.push(occurrence);
    }
  }

  // RDATE-equivalent: overrides may define dates not produced by any rule,
  // and move occurrences into the range from outside it.
  for (const [recurrenceId, rawOverride] of Object.entries(overrides)) {
    const override = rawOverride as Partial<CalendarEvent> & { excluded?: boolean };
    if (override.excluded) continue;
    const overrideDate = master.showWithoutTime ? parseISO(recurrenceId) : dateForWall(recurrenceId.slice(0, 19));
    if (isNaN(overrideDate.getTime())) continue;

    // Overrides take precedence over excludedRecurrenceRules (they re-add
    // a concrete instance), so only dedupe against already-generated dates.
    const dateKey = occurrenceDateKey(master, overrideDate);
    if (seenDates.has(dateKey)) continue;

    const occurrence = createOccurrence(master, overrideDate, recurrenceId, override);
    if (!isInRange(occurrence, overrideDate, override, rangeStart, rangeEnd)) continue;
    seenDates.add(dateKey);
    occurrences.push(occurrence);
  }

  return occurrences;
}

// Override keys that move or resize an occurrence (their first segment).
const TIMING_KEYS = new Set(['start', 'duration', 'timeZone', 'showWithoutTime']);

/**
 * Whether an occurrence belongs in [rangeStart, rangeEnd). One that its
 * override moves or resizes goes by its own start and end - where the rule
 * put it says nothing about where it is now. Any other goes by `date`, where
 * the rule put it, like the plain occurrences around it.
 */
function isInRange(
  occurrence: CalendarEvent,
  date: Date,
  override: Partial<CalendarEvent> | undefined,
  rangeStart: Date,
  rangeEnd: Date,
): boolean {
  const moved = !!override && Object.keys(override).some((key) => TIMING_KEYS.has(key.split('/', 1)[0]));
  if (!moved) return date >= rangeStart && date < rangeEnd;
  const own = occurrence.showWithoutTime ? null : plausibleInstants(occurrence);
  const start = own?.start ?? validDate(occurrence.start);
  if (!start) return false;
  const end = own?.end ?? new Date(start.getTime() + (parseDurationSeconds(occurrence.duration) ?? 0) * 1000);
  if (end <= start) return start >= rangeStart && start < rangeEnd;
  return start < rangeEnd && end > rangeStart;
}

/** `value` parsed, or null when it is missing or does not parse. */
function validDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = parseISO(value);
  return isNaN(date.getTime()) ? null : date;
}

// UTC-12 to UTC+14: the furthest an instant is from the wall clock it names.
const MAX_ZONE_OFFSET_MS = 14 * 60 * 60 * 1000;

/** The wall-clock fields of a parsed LocalDateTime, read as UTC. */
function wallAsUtc(wall: Date): number {
  return Date.UTC(
    wall.getFullYear(), wall.getMonth(), wall.getDate(),
    wall.getHours(), wall.getMinutes(), wall.getSeconds(),
  );
}

/** `value` parsed, when it is within a time zone's offset of the wall clock `wallMs`. */
function instantNear(value: string | null | undefined, wallMs: number): Date | null {
  const instant = validDate(value);
  return instant && Math.abs(instant.getTime() - wallMs) <= MAX_ZONE_OFFSET_MS ? instant : null;
}

/**
 * An event's utcStart and utcEnd, where they can be its own: each within a
 * time zone's offset of the wall-clock start and end, the end not before the
 * start. `end` is null when only the start passes. For a series' master
 * 0.16.23 has answered both with "32548-12-04T15:30:07Z" once every
 * occurrence was overridden or excluded, and with the next plain
 * occurrence's times once the first one was.
 */
function plausibleInstants(
  event: Pick<CalendarEvent, 'start' | 'duration' | 'utcStart' | 'utcEnd'>,
): { start: Date; end: Date | null } | null {
  const wall = validDate(event.start);
  if (!wall) return null;
  const wallStart = wallAsUtc(wall);
  const start = instantNear(event.utcStart, wallStart);
  if (!start) return null;
  const end = instantNear(event.utcEnd, wallStart + (parseDurationSeconds(event.duration) ?? 0) * 1000);
  return { start, end: end && end >= start ? end : null };
}

// Cache Intl formatters per IANA timezone id — constructing them is expensive
// and expansion runs over hundreds of occurrences. `null` marks ids the
// runtime rejected so we don't retry them.
const tzFormatterCache = new Map<string, Intl.DateTimeFormat | null>();

function getTzFormatter(timeZone: string): Intl.DateTimeFormat | null {
  let formatter = tzFormatterCache.get(timeZone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
    } catch {
      formatter = null;
    }
    tzFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** The wall-clock reading of `instant` in the formatter's zone, re-encoded as a UTC timestamp. */
function wallClockAsUtcTimestamp(formatter: Intl.DateTimeFormat, instant: number): number {
  const map: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = map.hour === '24' ? 0 : Number(map.hour);
  return Date.UTC(
    Number(map.year), Number(map.month) - 1, Number(map.day),
    hour, Number(map.minute), Number(map.second),
  );
}

/**
 * Interpret the wall-clock fields of `wall` as a local time in `timeZone`
 * and return the corresponding UTC instant. Two fixup iterations converge
 * for all real offsets, including across DST transitions.
 */
export function zonedWallTimeToUtc(wall: Date, timeZone: string): Date | null {
  const formatter = getTzFormatter(timeZone);
  if (!formatter) return null;
  return new Date(zonedWallMsToUtc(wallAsUtc(wall), formatter));
}

/** The instant of the wall clock `wallMs` (its fields read as UTC) in the formatter's zone. */
function zonedWallMsToUtc(wallMs: number, formatter: Intl.DateTimeFormat): number {
  let guess = wallMs;
  for (let i = 0; i < 2; i++) {
    guess = wallMs - (wallClockAsUtcTimestamp(formatter, guess) - guess);
  }
  return guess;
}

function createOccurrence(
  master: CalendarEvent,
  date: Date,
  recurrenceId: string,
  override?: Partial<CalendarEvent>,
): CalendarEvent {
  const startStr = master.showWithoutTime
    ? format(date, "yyyy-MM-dd'T'00:00:00")
    : wallString(date);

  // The occurrence as the rule generates it, with its override applied as a
  // patch: a moved or resized occurrence has its own start, time zone and
  // duration from here on.
  const generated = { ...master, start: startStr };
  const occurrence = override
    ? applyOverridePatch(generated, override as Record<string, unknown>)
    : generated;
  const start = occurrence.start || startStr;

  // Compute utcStart/utcEnd for this occurrence so getEventStartDate /
  // getEventEndDate return the occurrence times rather than the master's.
  let utcStart: string | undefined;
  let utcEnd: string | undefined;
  const wall = parseISO(start);
  if (!occurrence.showWithoutTime && !isNaN(wall.getTime())) {
    // Unless the override sets its own duration, the master's length: from
    // its instants when they are its own (plausibleInstants), else from its
    // duration.
    let durationMs: number | null = null;
    const ownDuration = override && 'duration' in override ? parseDurationSeconds(occurrence.duration) : null;
    const masterInstants = plausibleInstants(master);
    if (ownDuration !== null) {
      durationMs = ownDuration * 1000;
    } else if (masterInstants?.end) {
      durationMs = masterInstants.end.getTime() - masterInstants.start.getTime();
    } else {
      const seconds = parseDurationSeconds(master.duration);
      if (seconds !== null) durationMs = seconds * 1000;
    }

    // Convert the occurrence's wall time using the event's own timezone, so
    // occurrences on the other side of a DST transition in that zone keep
    // their wall time. Reusing the master's fixed UTC offset (the fallback
    // below) would shift them by the DST delta.
    // From the digits: a wall time the device's clock skips is still this one.
    const formatter = occurrence.timeZone ? getTzFormatter(occurrence.timeZone) : null;
    const wallMs = localDateTimeAsUtc(start);
    const zoned = formatter && wallMs !== null ? new Date(zonedWallMsToUtc(wallMs, formatter)) : null;
    if (zoned) {
      utcStart = zoned.toISOString();
      if (durationMs !== null) {
        const parts = parseDurationParts(occurrence.duration);
        utcEnd = (parts?.days && occurrence.timeZone
          ? shiftInstant(zoned, parts.days, parts.seconds, occurrence.timeZone)
          : new Date(zoned.getTime() + durationMs)).toISOString();
      }
    } else if (masterInstants) {
      // Floating events (or an unrecognized timezone id): keep the master's
      // offset, which by definition doesn't vary.
      const offsetMs = masterInstants.start.getTime() - parseISO(master.start).getTime();
      utcStart = new Date(wall.getTime() + offsetMs).toISOString();
      if (durationMs !== null) {
        utcEnd = new Date(wall.getTime() + offsetMs + durationMs).toISOString();
      }
    }
  }

  // The master's utcStart/utcEnd place its first occurrence, not this one:
  // an occurrence carries the instants worked out for it, or none - an
  // all-day one, or one whose master's instants are not its own. Kept, they
  // put the reminders of every later occurrence on the first one's date.
  const { utcStart: _masterStart, utcEnd: _masterEnd, ...series } = occurrence;
  const result: CalendarEvent = {
    ...series,
    id: `${master.id}:${recurrenceId}`,
    originalId: master.originalId || master.id,
    uid: master.uid,
    calendarIds: master.calendarIds,
    start,
    recurrenceId,
    recurrenceRules: master.recurrenceRules,
    recurrenceOverrides: master.recurrenceOverrides,
    excludedRecurrenceRules: master.excludedRecurrenceRules,
  };
  if (utcStart) {
    result.utcStart = utcStart;
    if (utcEnd) result.utcEnd = utcEnd;
  }
  return result;
}

// ─── §3.3.3.1 - Implicit byX property addition ──────────
function addImplicitByX(rule: RecurrenceRule, startDay: Date, [hour, minute, second]: WallTime): RecurrenceRule {
  const r: RecurrenceRule = { ...rule };
  const freq = r.frequency;

  if (freq !== 'secondly' && !r.bySecond?.length) {
    r.bySecond = [second];
  }
  if (freq !== 'secondly' && freq !== 'minutely' && !r.byMinute?.length) {
    r.byMinute = [minute];
  }
  if (
    freq !== 'secondly' && freq !== 'minutely' && freq !== 'hourly' && !r.byHour?.length
  ) {
    r.byHour = [hour];
  }
  if (freq === 'weekly' && !r.byDay?.length) {
    r.byDay = [{ day: INDEX_TO_DAY[startDay.getDay()] }];
  }
  if (freq === 'monthly' && !r.byDay?.length && !r.byMonthDay?.length) {
    r.byMonthDay = [startDay.getDate()];
  }
  if (freq === 'yearly' && !r.byYearDay?.length) {
    if (
      !r.byMonth?.length
      && !r.byWeekNo?.length
      && (r.byMonthDay?.length || !r.byDay?.length)
    ) {
      r.byMonth = [String(startDay.getMonth() + 1)];
    }
    if (!r.byMonthDay?.length && !r.byWeekNo?.length && !r.byDay?.length) {
      r.byMonthDay = [startDay.getDate()];
    }
    if (r.byWeekNo?.length && !r.byMonthDay?.length && !r.byDay?.length) {
      r.byDay = [{ day: INDEX_TO_DAY[startDay.getDay()] }];
    }
  }

  return r;
}

/**
 * Next date a recurring item will fall on after its start or due date,
 * looking ahead up to ten years. Null when the rule produces no further
 * occurrences (an exhausted count or an until in the past). Webmail
 * lib/recurrence-expansion.ts getNextRecurrenceDate.
 */
export function getNextRecurrenceDate(startOrDueDate: Date, rule: RecurrenceRule): Date | null {
  const rangeStart = new Date(startOrDueDate.getTime() + 1000);
  const rangeEnd = addYears(startOrDueDate, 10);
  const dates = generateDates(startOrDueDate, rule, rangeStart, rangeEnd, false);
  return dates.length > 0 ? dates[0] : null;
}

// ─── §3.3.3.1 - Generate occurrence dates ───────────────
/** The most periods walked for a rule counted from its start: more than a century of days. */
const MAX_COUNTED_PERIODS = 40_000;

export function generateDates(
  eventStart: Date,
  rawRule: RecurrenceRule,
  rangeStart: Date,
  rangeEnd: Date,
  includeStartDate = true,
  maxOccurrences = 500,
  // The series' time zone: occurrences are built on its clock.
  timeZone?: string,
): Date[] {
  const [year, month, day, ...time] = wallFields(eventStart);
  // Noon: no clock change moves it to another day.
  const startDay = new Date(year, month, day, 12);
  const rule = addImplicitByX(rawRule, startDay, time);
  const dates: Date[] = [];
  const interval = rule.interval || 1;
  const countLimit = rule.count || Infinity;
  const until = rule.until ? parseISO(rule.until) : null;
  let totalCount = 0;
  // Without a `count` limit we can jump straight to the period containing
  // the visible range. With one, every occurrence since the series start
  // must be generated so it counts against `count`.
  const anchor = isSubDaily(rule.frequency) ? eventStart : startDay;
  let current = rule.count
    ? new Date(anchor)
    : fastForwardToRange(anchor, rule.frequency, interval, rangeStart);

  const maxIterations = rule.count || maxOccurrences === Infinity ? MAX_COUNTED_PERIODS : 2000;
  // `maxOccurrences` caps the *emitted* (in-range) dates. It must not count
  // occurrences before rangeStart, otherwise a series started long ago (e.g.
  // a daily event from two years back) exhausts the budget before reaching
  // the visible range and silently renders nothing.
  let iterations = 0;

  while (iterations++ < maxIterations) {
    if (totalCount >= countLimit || dates.length >= maxOccurrences) break;
    // Stop once no candidate in this or a later period can fall before
    // `until` or rangeEnd: candidates may precede the period anchor.
    const earliest = startOfPeriod(current, rule);
    if ((until && earliest > until) || earliest >= rangeEnd) break;

    const candidates = generateCandidatesForPeriod(current, rule, eventStart, startDay, timeZone);

    const filtered = rule.bySetPosition?.length
      ? applyBySetPosition(candidates, rule.bySetPosition)
      : candidates;

    for (const d of filtered) {
      if (until && d > until) break;

      // Spec rule 4: eliminate dates before event start
      if (d < eventStart) continue;

      // The start is the first occurrence and uses up one of `count`, also
      // when the rule itself does not give it.
      if (includeStartDate && totalCount === 0 && d.getTime() !== eventStart.getTime()) totalCount++;
      if (totalCount >= countLimit || dates.length >= maxOccurrences) break;

      totalCount++;
      if (d >= rangeStart && d < rangeEnd) {
        dates.push(d);
      }
      if (d >= rangeEnd) break;
    }

    if (totalCount >= countLimit || dates.length >= maxOccurrences) break;

    current = advancePeriod(current, rule.frequency, interval);
    if (current <= eventStart && iterations === 1) {
      current = advancePeriod(anchor, rule.frequency, interval);
    }
  }

  // Spec rule 1: the start date-time is ALWAYS the first occurrence.
  if (
    includeStartDate
    && eventStart >= rangeStart && eventStart < rangeEnd
    && !(until && eventStart > until)
    && dates[0]?.getTime() !== eventStart.getTime()
  ) {
    dates.unshift(eventStart);
  }

  return dates;
}

function isSubDaily(frequency: RecurrenceRule['frequency']): boolean {
  return frequency === 'hourly' || frequency === 'minutely' || frequency === 'secondly';
}

/** The first moment an occurrence of the period around `anchor` can have. */
function startOfPeriod(anchor: Date, rule: RecurrenceRule): Date {
  switch (rule.frequency) {
    case 'secondly': return anchor;
    case 'minutely': return new Date(anchor.getTime() - anchor.getSeconds() * 1000);
    case 'hourly': return new Date(anchor.getTime() - (anchor.getMinutes() * 60 + anchor.getSeconds()) * 1000);
    case 'yearly': return new Date(anchor.getFullYear(), 0, 1);
    case 'monthly': return new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    case 'weekly': return startOfRuleWeek(anchor, rule);
    default: return new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  }
}

/** The times of day a rule names, addImplicitByX having filled in the start's. */
function timesOfRule(rule: RecurrenceRule): WallTime[] {
  const below = (limit: number, values: number[] = []) => [...new Set(values)].filter((v) => v >= 0 && v < limit);
  return below(24, rule.byHour).flatMap((h) =>
    below(60, rule.byMinute).flatMap((m) =>
      below(60, rule.bySecond).map((s): WallTime => [h, m, s])));
}

/** The times an hourly or minutely rule names within the hour or minute of `at`. */
function timesWithin(at: Date, rule: RecurrenceRule): Date[] {
  const [, , , hour, minute, second] = wallFields(at);
  const minutes = rule.frequency === 'hourly' ? rule.byMinute : [minute];
  const seconds = rule.frequency === 'secondly' ? [second] : rule.bySecond;
  return timesOfRule({ ...rule, byHour: [hour], byMinute: minutes, bySecond: seconds })
    .map(([, m, s]) => new Date(at.getTime() + ((m - minute) * 60 + s - second) * 1000));
}

function generateCandidatesForPeriod(
  periodStart: Date,
  rule: RecurrenceRule,
  eventStart: Date,
  startDay: Date,
  timeZone?: string,
): Date[] {
  if (isSubDaily(rule.frequency)) {
    return timesWithin(periodStart, rule)
      .filter((date) => matchesDay(date, rule) && matchesTime(date, rule))
      .sort((a, b) => a.getTime() - b.getTime());
  }
  let days: Date[];
  switch (rule.frequency) {
    case 'yearly':
      days = expandYearly(periodStart, rule, startDay);
      break;
    case 'monthly':
      days = expandMonthly(periodStart, rule, startDay);
      break;
    case 'weekly':
      days = expandWeekly(periodStart, rule, startDay);
      break;
    default:
      days = [periodStart];
      break;
  }

  // Not checked against the rule's times again: on the day of a DST gap a
  // time does not exist and the occurrence moves past the gap (RFC 5545
  // 3.3.5), which is still this occurrence.
  const times = timesOfRule(rule);
  return days
    .filter((day) => matchesDay(day, rule))
    .flatMap((day) => times.map((time) => occurrenceOn(day, time, eventStart, timeZone)))
    .sort((a, b) => a.getTime() - b.getTime());
}

/**
 * The occurrence on `day` at `time`. With a time zone, on that zone's clock:
 * the device's own DST gap must not move an occurrence of a series in
 * another zone.
 */
function occurrenceOn(day: Date, time: WallTime, eventStart: Date, timeZone?: string): Date {
  const fields: WallFields = [day.getFullYear(), day.getMonth(), day.getDate(), ...time];
  const wallMs = Date.UTC(...fields);
  if (wallMs === Date.UTC(...wallFields(eventStart))) return eventStart;
  const zoned = timeZone ? wallInZone(fields, timeZone) : null;
  if (zoned) return dateForWall(zoned);
  const date = new Date(...fields);
  if (wallAsUtc(date) !== wallMs) intendedWall.set(date, utcFieldsString(wallMs));
  return date;
}

function expandYearly(
  periodStart: Date,
  rule: RecurrenceRule,
  startDay: Date,
): Date[] {
  const year = periodStart.getFullYear();
  const dates: Date[] = [];

  const months = rule.byMonth?.length
    ? rule.byMonth.map((ms) => parseInt(ms.replace('L', ''), 10) - 1)
    : [startDay.getMonth()];

  if (rule.byWeekNo?.length) {
    for (const wn of rule.byWeekNo) {
      dates.push(...datesInISOWeek(year, wn));
    }
  } else if (rule.byYearDay?.length) {
    for (const yd of rule.byYearDay) {
      const d = dayOfYear(year, yd);
      if (d) dates.push(d);
    }
  } else if (rule.byDay?.length && rule.byMonthDay?.length) {
    for (const mo of months) {
      for (const md of rule.byMonthDay) {
        const d = resolveMonthDay(year, mo, md);
        if (d) dates.push(d);
      }
    }
  } else if (rule.byDay?.length) {
    // Numbered weekdays count within the month when byMonth is given, else within the year.
    if (rule.byMonth?.length) {
      for (const mo of months) dates.push(...expandByDayInMonth(year, mo, rule.byDay));
    } else {
      dates.push(...expandByDayInYear(year, rule.byDay));
    }
  } else if (rule.byMonthDay?.length) {
    for (const mo of months) {
      for (const md of rule.byMonthDay) {
        const d = resolveMonthDay(year, mo, md);
        if (d) dates.push(d);
      }
    }
  } else {
    for (const mo of months) {
      const d = new Date(year, mo, startDay.getDate());
      if (d.getMonth() === mo) dates.push(d);
    }
  }

  return dates;
}

function expandMonthly(
  periodStart: Date,
  rule: RecurrenceRule,
  startDay: Date,
): Date[] {
  const year = periodStart.getFullYear();
  const month = periodStart.getMonth();
  const dates: Date[] = [];

  if (rule.byDay?.length) {
    dates.push(...expandByDayInMonth(year, month, rule.byDay));
  } else if (rule.byMonthDay?.length) {
    for (const md of rule.byMonthDay) {
      const d = resolveMonthDay(year, month, md);
      if (d) dates.push(d);
    }
  } else {
    const d = new Date(year, month, startDay.getDate());
    if (d.getMonth() === month) dates.push(d);
  }

  return dates;
}

function expandWeekly(
  periodStart: Date,
  rule: RecurrenceRule,
  startDay: Date,
): Date[] {
  const dates: Date[] = [];
  const weekStart = startOfRuleWeek(periodStart, rule);

  const byDay = rule.byDay?.length
    ? rule.byDay
    : [{ day: INDEX_TO_DAY[startDay.getDay()] }];

  for (const { day } of byDay) {
    const targetDay = DAY_INDEX[day];
    if (targetDay === undefined) continue;
    dates.push(addDays(weekStart, (targetDay - weekStart.getDay() + 7) % 7));
  }

  return dates;
}

/** Midnight on the first day of the week `date` is in, by the rule's firstDayOfWeek (Monday without one). */
function startOfRuleWeek(date: Date, rule: RecurrenceRule): Date {
  const first = DAY_INDEX[rule.firstDayOfWeek?.toLowerCase() ?? 'mo'] ?? DAY_INDEX.mo;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() - first + 7) % 7));
}

/** Whether `rule` allows an occurrence on the day of `date`. */
function matchesDay(date: Date, rule: RecurrenceRule): boolean {
  if (rule.byMonth?.length) {
    const month = String(date.getMonth() + 1);
    if (!rule.byMonth.some((m) => m.replace('L', '') === month)) return false;
  }
  if (rule.byWeekNo?.length) {
    const wn = getISOWeekNumber(date);
    const weeksInYear = getISOWeeksInYear(date.getFullYear());
    if (!rule.byWeekNo.some((w) => (w > 0 ? w : weeksInYear + 1 + w) === wn)) {
      return false;
    }
  }
  if (rule.byYearDay?.length) {
    const yd = getDayOfYear(date);
    const daysInYear = isLeapYear(date.getFullYear()) ? 366 : 365;
    if (!rule.byYearDay.some((d) => (d > 0 ? d : daysInYear + 1 + d) === yd)) {
      return false;
    }
  }
  if (rule.byMonthDay?.length) {
    const md = date.getDate();
    const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    if (!rule.byMonthDay.some((d) => (d > 0 ? d : daysInMonth + 1 + d) === md)) {
      return false;
    }
  }
  if (rule.byDay?.length) {
    const dayName = INDEX_TO_DAY[date.getDay()];
    const freq = rule.frequency;
    if (
      !rule.byDay.some((nd: NDay) => {
        if (nd.day !== dayName) return false;
        if (nd.nthOfPeriod == null) return true;
        if (freq === 'monthly') {
          return nd.nthOfPeriod === nthWeekdayInMonth(date, nd.nthOfPeriod);
        }
        if (freq === 'yearly') {
          if (rule.byMonth?.length) {
            return nd.nthOfPeriod === nthWeekdayInMonth(date, nd.nthOfPeriod);
          }
          return nd.nthOfPeriod === nthWeekdayInYear(date, nd.nthOfPeriod);
        }
        return true;
      })
    ) return false;
  }
  return true;
}

/** Whether `rule` allows an occurrence at the time of `date`. */
function matchesTime(date: Date, rule: RecurrenceRule): boolean {
  if (rule.byHour?.length && !rule.byHour.includes(date.getHours())) return false;
  if (rule.byMinute?.length && !rule.byMinute.includes(date.getMinutes())) return false;
  if (rule.bySecond?.length && !rule.bySecond.includes(date.getSeconds())) return false;
  return true;
}

function applyBySetPosition(dates: Date[], positions: number[]): Date[] {
  if (!dates.length) return dates;
  const result: Date[] = [];
  const len = dates.length;
  for (const pos of positions) {
    const idx = pos > 0 ? pos - 1 : len + pos;
    if (idx >= 0 && idx < len) result.push(dates[idx]);
  }
  return result.sort((a, b) => a.getTime() - b.getTime());
}

function advancePeriod(
  date: Date,
  frequency: RecurrenceRule['frequency'],
  interval: number,
): Date {
  switch (frequency) {
    case 'daily':    return addDays(date, interval);
    case 'weekly':   return addWeeks(date, interval);
    case 'monthly':  return addMonths(date, interval);
    case 'yearly':   return addYears(date, interval);
    case 'hourly':   return new Date(date.getTime() + interval * 3600000);
    case 'minutely': return new Date(date.getTime() + interval * 60000);
    case 'secondly': return new Date(date.getTime() + interval * 1000);
    default:         return addDays(date, interval);
  }
}

// ─── Fast-forward to the visible range ───────────────────
// Jump to the period just before the visible range in O(1), so long-running
// series don't burn the iteration budget on years of out-of-range periods.
// Only valid for rules without `count` (counted rules must enumerate every
// occurrence from the series start).
function fastForwardToRange(
  eventStart: Date,
  frequency: RecurrenceRule['frequency'],
  interval: number,
  rangeStart: Date,
): Date {
  if (eventStart >= rangeStart) return new Date(eventStart);

  let periods: number;
  switch (frequency) {
    case 'secondly':
      periods = Math.floor((rangeStart.getTime() - eventStart.getTime()) / (1000 * interval));
      break;
    case 'minutely':
      periods = Math.floor((rangeStart.getTime() - eventStart.getTime()) / (60000 * interval));
      break;
    case 'hourly':
      periods = Math.floor((rangeStart.getTime() - eventStart.getTime()) / (3600000 * interval));
      break;
    case 'daily':
      periods = Math.floor(differenceInCalendarDays(rangeStart, eventStart) / interval);
      break;
    case 'weekly':
      periods = Math.floor(differenceInCalendarDays(rangeStart, eventStart) / (7 * interval));
      break;
    case 'monthly': {
      const months = (rangeStart.getFullYear() - eventStart.getFullYear()) * 12
        + (rangeStart.getMonth() - eventStart.getMonth());
      periods = Math.floor(months / interval);
      break;
    }
    case 'yearly':
      periods = Math.floor((rangeStart.getFullYear() - eventStart.getFullYear()) / interval);
      break;
    default:
      return new Date(eventStart);
  }

  // Land one full period early so candidates inside the boundary period
  // (which can precede the period anchor) are still generated.
  periods = Math.max(0, periods - 1);
  if (periods === 0) return new Date(eventStart);

  switch (frequency) {
    case 'secondly': return new Date(eventStart.getTime() + periods * interval * 1000);
    case 'minutely': return new Date(eventStart.getTime() + periods * interval * 60000);
    case 'hourly': return new Date(eventStart.getTime() + periods * interval * 3600000);
    case 'daily': return addDays(eventStart, periods * interval);
    case 'weekly': return addWeeks(eventStart, periods * interval);
    case 'monthly': return addMonths(eventStart, periods * interval);
    case 'yearly': return addYears(eventStart, periods * interval);
    default: return new Date(eventStart);
  }
}

function expandByDayInMonth(
  year: number,
  month: number,
  byDay: NDay[],
): Date[] {
  const dates: Date[] = [];

  for (const { day, nthOfPeriod } of byDay) {
    const targetDay = DAY_INDEX[day];
    if (targetDay === undefined) continue;

    if (nthOfPeriod != null && nthOfPeriod !== 0) {
      const d = nthWeekdayOfMonth(year, month, targetDay, nthOfPeriod);
      if (d) dates.push(d);
    } else {
      let d = new Date(year, month, 1);
      while (d.getDay() !== targetDay) d = addDays(d, 1);
      while (d.getMonth() === month) {
        dates.push(d);
        d = addDays(d, 7);
      }
    }
  }

  return dates;
}

/** These weekdays over the whole year; matchesDay picks the numbered ones. */
function expandByDayInYear(year: number, byDay: NDay[]): Date[] {
  const weekdays = [...new Set(byDay.map(({ day }) => day))].map((day) => ({ day }));
  return Array.from({ length: 12 }, (_, month) => expandByDayInMonth(year, month, weekdays)).flat();
}

function nthWeekdayOfMonth(
  year: number,
  month: number,
  weekday: number,
  nth: number,
): Date | null {
  if (nth > 0) {
    let d = new Date(year, month, 1);
    while (d.getDay() !== weekday) d = addDays(d, 1);
    d = addDays(d, (nth - 1) * 7);
    return d.getMonth() === month ? d : null;
  }
  let d = new Date(year, month + 1, 0); // last day of month
  while (d.getDay() !== weekday) d = addDays(d, -1);
  if (nth < -1) d = addDays(d, (nth + 1) * 7);
  return d.getMonth() === month ? d : null;
}

function nthWeekdayInMonth(date: Date, nth: number): number {
  if (nth > 0) {
    return Math.floor((date.getDate() - 1) / 7) + 1;
  }
  const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  return -(Math.floor((daysInMonth - date.getDate()) / 7) + 1);
}

function nthWeekdayInYear(date: Date, nth: number): number {
  const yd = getDayOfYear(date);
  const weekday = date.getDay();
  if (nth > 0) {
    const jan1 = new Date(date.getFullYear(), 0, 1);
    let first = jan1;
    while (first.getDay() !== weekday) first = addDays(first, 1);
    const firstYd = getDayOfYear(first);
    return Math.floor((yd - firstYd) / 7) + 1;
  }
  const dec31 = new Date(date.getFullYear(), 11, 31);
  let last = dec31;
  while (last.getDay() !== weekday) last = addDays(last, -1);
  const lastYd = getDayOfYear(last);
  return -(Math.floor((lastYd - yd) / 7) + 1);
}

function resolveMonthDay(year: number, month: number, day: number): Date | null {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const actualDay = day > 0 ? day : daysInMonth + 1 + day;
  if (actualDay < 1 || actualDay > daysInMonth) return null;
  return new Date(year, month, actualDay);
}

function getDayOfYear(date: Date): number {
  // Calendar days: an exact difference is an hour short in summer time.
  return differenceInCalendarDays(date, new Date(date.getFullYear(), 0, 0));
}

function dayOfYear(year: number, yd: number): Date | null {
  const daysInYear = isLeapYear(year) ? 366 : 365;
  const actual = yd > 0 ? yd : daysInYear + 1 + yd;
  if (actual < 1 || actual > daysInYear) return null;
  return new Date(year, 0, actual);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function getISOWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

function getISOWeeksInYear(year: number): number {
  const dec28 = new Date(Date.UTC(year, 11, 28));
  return getISOWeekNumber(dec28);
}

function datesInISOWeek(year: number, weekNo: number): Date[] {
  const weeksInYear = getISOWeeksInYear(year);
  const actual = weekNo > 0 ? weekNo : weeksInYear + 1 + weekNo;
  if (actual < 1 || actual > weeksInYear) return [];

  const jan4 = new Date(year, 0, 4);
  const dayOfWeek = jan4.getDay() || 7;
  const week1Monday = addDays(jan4, 1 - dayOfWeek);
  const targetMonday = addDays(week1Monday, (actual - 1) * 7);

  const dates: Date[] = [];
  for (let i = 0; i < 7; i++) dates.push(addDays(targetMonday, i));
  return dates;
}
