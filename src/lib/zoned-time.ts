/**
 * Pure IANA wall-clock and calendar-day shifting helpers. Kept free of store
 * and React Native imports so pure consumers (recurrence expansion, device
 * sync) can use them without pulling in app state.
 */

const validityCache = new Map<string, boolean>();

/** True when `Intl` accepts `tz` as a time zone identifier. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  let valid = validityCache.get(tz);
  if (valid === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      valid = true;
    } catch {
      valid = false;
    }
    validityCache.set(tz, valid);
  }
  return valid;
}

export interface WallClock {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

// Building an Intl.DateTimeFormat is expensive; the calendar converts every
// event it shows, so keep one per zone.
const wallClockFormatters = new Map<string, Intl.DateTimeFormat>();

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = wallClockFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    wallClockFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Wall-clock fields of the instant `date` as seen in `timeZone`. */
export function getWallClock(date: Date, timeZone: string): WallClock {
  const map: Record<string, number> = {};
  for (const part of wallClockFormatter(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    // Some engines still emit "24" at midnight despite hourCycle h23.
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

/** UTC offset of `timeZone` at the given instant, in milliseconds (east = positive). */
export function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const w = getWallClock(date, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  // Intl drops sub-second precision; compare against the whole-second instant.
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * `days` calendar days on the clock of `timeZone` (the same time of day,
 * across a clock change), then `seconds` elapsed. Either may be negative.
 * Days in a JSCalendar duration are meant this way (RFC 8984, 1.4.6).
 */
export function shiftInstant(start: Date, days: number, seconds: number, timeZone: string): Date {
  if (isNaN(start.getTime())) return start;
  let base = start.getTime() + days * 86400000;
  if (days && isValidTimeZone(timeZone)) {
    const w = getWallClock(start, timeZone);
    const asUtc = Date.UTC(w.year, w.month - 1, w.day + days, w.hour, w.minute, w.second, start.getMilliseconds());
    const guess = asUtc - getTimeZoneOffsetMs(new Date(asUtc), timeZone);
    base = asUtc - getTimeZoneOffsetMs(new Date(guess), timeZone);
  }
  return new Date(base + seconds * 1000);
}
