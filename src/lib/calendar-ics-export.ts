import type { CalendarEvent } from '../api/types';
import { formatUntil } from '../device-sync/calendar/rrule';
import { t } from '../stores/locale-store';
import { seriesOccursAt } from './recurrence-expansion';
import { applyOverridePatch } from './recurrence-instances';

// Port of the webmail's lib/calendar-ics-export.ts: serialise one event as
// an RFC 5545 VCALENDAR so it can be shared as a .ics file.

const MAX_LINE_OCTETS = 75;
const utf8 = new TextEncoder();

// RFC 5545 §3.1: lines of at most 75 octets, folded between characters. Cut
// by UTF-16 units, a line with umlauts ran past 75 octets and a fold could
// split an emoji, which the file then held as two U+FFFD.
export function foldLine(line: string): string {
  const chunks: string[] = [];
  let chunk = '';
  let octets = 0;
  for (const char of line) {
    const size = utf8.encode(char).length;
    if (octets + size > MAX_LINE_OCTETS) {
      chunks.push(chunk);
      chunk = ' ';
      octets = 1;
    }
    chunk += char;
    octets += size;
  }
  chunks.push(chunk);
  return chunks.join('\r\n');
}

// RFC 5545 §3.2: a parameter value holding ":", ";" or "," is quoted, and
// can't hold a DQUOTE or a line break. Escaped like TEXT, "CN=Ops: Alice"
// ended the parameters at the colon and the backslashes stayed in the name.
export function paramValue(value: string): string {
  const clean = value.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
  return /[:;,]/.test(clean) ? `"${clean}"` : clean;
}

// RFC 5545 §3.3.11 - escape backslash, semicolon, comma, and newline in TEXT values.
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

function stripDateSeparators(value: string): string {
  return value.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function dateOnly(value: string): string {
  return value.replace(/-/g, '').substring(0, 8);
}

function formatNow(): string {
  return stripDateSeparators(new Date().toISOString().replace(/\.\d{3}/, ''));
}

function uriIn(value: string): string | null {
  const trimmed = value.trim();
  if (/^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(trimmed)) return trimmed;
  const link = /https?:\/\/[^\s<>"']+/i.exec(trimmed)?.[0];
  return link ? link.replace(/[).,;:!?\]]+$/, '') : null;
}

function attendeeRole(p: { roles?: Record<string, boolean> }): string {
  if (p.roles?.chair) return ';ROLE=CHAIR';
  if (p.roles?.optional) return ';ROLE=OPT-PARTICIPANT';
  if (p.roles?.informational) return ';ROLE=NON-PARTICIPANT';
  return '';
}

function pushDateProp(
  lines: string[],
  prop: 'DTSTART' | 'DTEND' | 'EXDATE' | 'RDATE' | 'RECURRENCE-ID',
  value: string,
  showWithoutTime: boolean,
  tz?: string | null,
): void {
  if (showWithoutTime) {
    lines.push(`${prop};VALUE=DATE:${dateOnly(value)}`);
    return;
  }
  if (value.endsWith('Z')) {
    lines.push(`${prop}:${stripDateSeparators(value)}`);
    return;
  }
  const basic = stripDateSeparators(value);
  if (tz) {
    lines.push(`${prop};TZID=${tz}:${basic}`);
  } else {
    lines.push(`${prop}:${basic}`);
  }
}

/**
 * RFC 5545, 3.3.10: UNTIL is a date next to an all-day start and an instant in
 * UTC next to one with a zone. Next to a floating start it is floating too.
 */
function untilValue(until: string, event: CalendarEvent): string {
  const zoned = event.showWithoutTime || event.timeZone;
  return (zoned && formatUntil(until, { allDay: !!event.showWithoutTime, zone: event.timeZone ?? '' }))
    || stripDateSeparators(until);
}

function pushFrequencyRule(lines: string[], event: CalendarEvent): void {
  const rule = event.recurrenceRules?.[0];
  if (!rule) return;
  const parts: string[] = [`FREQ=${rule.frequency.toUpperCase()}`];
  if (rule.interval && rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.count != null) parts.push(`COUNT=${rule.count}`);
  if (rule.until) parts.push(`UNTIL=${untilValue(rule.until, event)}`);
  if (rule.byDay?.length) {
    const days = rule.byDay
      .map((d) => `${d.nthOfPeriod ?? ''}${d.day.toUpperCase()}`)
      .join(',');
    parts.push(`BYDAY=${days}`);
  }
  if (rule.byMonthDay?.length) parts.push(`BYMONTHDAY=${rule.byMonthDay.join(',')}`);
  if (rule.byMonth?.length) parts.push(`BYMONTH=${rule.byMonth.join(',')}`);
  if (rule.byYearDay?.length) parts.push(`BYYEARDAY=${rule.byYearDay.join(',')}`);
  if (rule.byWeekNo?.length) parts.push(`BYWEEKNO=${rule.byWeekNo.join(',')}`);
  if (rule.byHour?.length) parts.push(`BYHOUR=${rule.byHour.join(',')}`);
  if (rule.byMinute?.length) parts.push(`BYMINUTE=${rule.byMinute.join(',')}`);
  if (rule.bySecond?.length) parts.push(`BYSECOND=${rule.bySecond.join(',')}`);
  if (rule.bySetPosition?.length) parts.push(`BYSETPOS=${rule.bySetPosition.join(',')}`);
  // Monday is the default in both formats.
  if (rule.firstDayOfWeek && rule.firstDayOfWeek !== 'mo') parts.push(`WKST=${rule.firstDayOfWeek.toUpperCase()}`);
  lines.push(`RRULE:${parts.join(';')}`);
}

function pushAlerts(lines: string[], event: CalendarEvent): void {
  if (!event.alerts) return;
  for (const alert of Object.values(event.alerts)) {
    const trigger = alert.trigger;
    if (!trigger) continue;
    lines.push('BEGIN:VALARM');
    lines.push(`ACTION:${(alert.action || 'display').toUpperCase()}`);
    if (trigger['@type'] === 'OffsetTrigger' && trigger.offset) {
      const related = trigger.relativeTo === 'end' ? ';RELATED=END' : '';
      lines.push(`TRIGGER${related}:${trigger.offset}`);
    } else if (trigger['@type'] === 'AbsoluteTrigger' && trigger.when) {
      lines.push(`TRIGGER;VALUE=DATE-TIME:${stripDateSeparators(trigger.when)}`);
    }
    // Other calendar apps show this when the alarm goes off.
    lines.push(`DESCRIPTION:${escapeText(event.title || t('calendar.tasks.alert', 'Reminder'))}`);
    lines.push('END:VALARM');
  }
}

function pushExcludedDates(lines: string[], event: CalendarEvent): void {
  if (!event.recurrenceRules?.length || !event.recurrenceOverrides) return;
  for (const [recurrenceId, override] of Object.entries(event.recurrenceOverrides)) {
    if (!(override as { excluded?: boolean } | null)?.excluded) continue;
    pushDateProp(lines, 'EXDATE', recurrenceId, !!event.showWithoutTime, event.timeZone);
  }
}

type Override = Partial<CalendarEvent> & { excluded?: boolean };

/** The series' entries for single occurrences, without the days taken out; an occurrence itself has none. */
function changedOccurrences(event: CalendarEvent): [string, Override][] {
  if (event.recurrenceId || !event.start) return [];
  return Object.entries((event.recurrenceOverrides ?? {}) as Record<string, Override | null>)
    .filter((entry): entry is [string, Override] => !!entry[1] && !entry[1].excluded);
}

// The days added to a series beside its rule (RFC 5545 RDATE).
function pushAddedDates(lines: string[], event: CalendarEvent): void {
  for (const [recurrenceId] of changedOccurrences(event)) {
    if (seriesOccursAt(event.start, event.recurrenceRules, recurrenceId)) continue;
    pushDateProp(lines, 'RDATE', recurrenceId, !!event.showWithoutTime, event.timeZone);
  }
}

function participantEmail(p: { email?: string; calendarAddress?: string; sendTo?: Record<string, string> }): string | undefined {
  return (
    p.email
    || p.calendarAddress?.replace(/^mailto:/i, '')
    || p.sendTo?.imip?.replace(/^mailto:/i, '')
  );
}

export function eventToICS(event: CalendarEvent): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'PRODID:-//Bulwark Mobile//EN',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  pushEvent(lines, event);
  // Each changed occurrence is an event of its own that replaces the one the
  // rule gives (RFC 5545 §3.8.4.4).
  for (const [recurrenceId, override] of changedOccurrences(event)) {
    if (Object.keys(override).length === 0) continue;
    const planned: CalendarEvent = { ...event, start: recurrenceId, utcStart: undefined, utcEnd: undefined };
    pushEvent(lines, applyOverridePatch(planned, override as Record<string, unknown>), { series: event, recurrenceId });
  }
  lines.push('END:VCALENDAR');

  return lines.map(foldLine).join('\r\n') + '\r\n';
}

/** The VEVENT of an event or a series, or with `replaces` that of one changed occurrence. */
function pushEvent(lines: string[], event: CalendarEvent, replaces?: { series: CalendarEvent; recurrenceId: string }): void {
  lines.push('BEGIN:VEVENT', `UID:${event.uid}`, `DTSTAMP:${formatNow()}`);
  if (replaces) {
    pushDateProp(lines, 'RECURRENCE-ID', replaces.recurrenceId, !!replaces.series.showWithoutTime, replaces.series.timeZone);
  }

  if (event.created) lines.push(`CREATED:${stripDateSeparators(event.created)}`);
  if (event.updated) lines.push(`LAST-MODIFIED:${stripDateSeparators(event.updated)}`);
  if (event.sequence != null) lines.push(`SEQUENCE:${event.sequence}`);

  const allDay = !!event.showWithoutTime;
  if (event.start) {
    pushDateProp(lines, 'DTSTART', event.start, allDay, event.timeZone);
  }
  // A series' utcEnd can be that of a later occurrence once its first one was
  // changed (0.16.23), so its length is written.
  const isSeries = !!event.recurrenceRules?.length && !event.recurrenceId;
  if (event.utcEnd && !allDay && !(isSeries && event.duration)) {
    pushDateProp(lines, 'DTEND', event.utcEnd, allDay, event.timeZone);
  } else if (event.duration) {
    lines.push(`DURATION:${event.duration}`);
  }

  if (event.title) lines.push(`SUMMARY:${escapeText(event.title)}`);
  if (event.description) lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  if (event.status) lines.push(`STATUS:${event.status.toUpperCase()}`);
  // iCalendar's word for secret (RFC 5545 §3.8.1.3); others are not known to every app.
  if (event.privacy) lines.push(`CLASS:${event.privacy === 'secret' ? 'CONFIDENTIAL' : event.privacy.toUpperCase()}`);
  if (event.freeBusyStatus) {
    lines.push(`TRANSP:${event.freeBusyStatus === 'free' ? 'TRANSPARENT' : 'OPAQUE'}`);
  }

  if (event.locations) {
    const first = Object.values(event.locations)[0];
    if (first?.name) lines.push(`LOCATION:${escapeText(first.name)}`);
  }
  const url = Object.values(event.virtualLocations ?? {})
    .map((loc) => (loc?.uri ? uriIn(loc.uri) : null))
    .find((uri): uri is string => uri !== null);
  if (url) lines.push(`URL:${url}`);

  if (event.participants) {
    const organizerEmail = event.organizerCalendarAddress?.replace(/^mailto:/i, '').toLowerCase();
    const organizer = Object.values(event.participants).find(
      (p) => p.roles?.owner || (organizerEmail && participantEmail(p)?.toLowerCase() === organizerEmail),
    );
    const orgEmail = organizer ? participantEmail(organizer) : organizerEmail;
    if (orgEmail) {
      const cn = organizer?.name?.trim() ? `;CN=${paramValue(organizer.name.trim())}` : '';
      lines.push(`ORGANIZER${cn}:mailto:${orgEmail}`);
    }
    for (const p of Object.values(event.participants)) {
      if (p === organizer) continue;
      const email = participantEmail(p);
      if (!email) continue;
      const cn = p.name?.trim() ? `;CN=${paramValue(p.name.trim())}` : '';
      const partstat = p.participationStatus
        ? `;PARTSTAT=${p.participationStatus.toUpperCase()}`
        : ';PARTSTAT=NEEDS-ACTION';
      const rsvp = p.expectReply ? ';RSVP=TRUE' : '';
      lines.push(`ATTENDEE${cn}${attendeeRole(p)}${partstat}${rsvp}:mailto:${email}`);
    }
  }

  if (!replaces) {
    pushFrequencyRule(lines, event);
    pushExcludedDates(lines, event);
    pushAddedDates(lines, event);
  }
  pushAlerts(lines, event);

  lines.push('END:VEVENT');
}

export function icsFilename(event: CalendarEvent): string {
  const base = (event.title || 'event').replace(/[^a-z0-9\-_ ]/gi, '').trim().replace(/\s+/g, '-');
  return `${base.slice(0, 60) || 'event'}.ics`;
}

/** The first meeting link of an event, if any. */
export function getMeetingLink(event: Pick<CalendarEvent, 'virtualLocations'>): string | null {
  if (!event.virtualLocations) return null;
  for (const loc of Object.values(event.virtualLocations)) {
    if (loc.uri) return loc.uri;
  }
  return null;
}

/** Write the .ics to the cache directory and open the OS share sheet. */
export async function shareEventICS(event: CalendarEvent): Promise<void> {
  const [{ File, Paths }, Sharing] = await Promise.all([
    import('expo-file-system'),
    import('expo-sharing'),
  ]);
  const file = new File(Paths.cache, icsFilename(event));
  if (file.exists) file.delete();
  file.write(eventToICS(event));
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error(t('files.share_unavailable', 'Sharing is not available on this device'));
  }
  await Sharing.shareAsync(file.uri, { mimeType: 'text/calendar', UTI: 'com.apple.ical.ics' });
}
