import type { Alert, Calendar, CalendarEvent } from '../api/types';
import { formatMessage, type MessageParams } from '../i18n/format';

// A reminder, expressed as "minutes before the event start". 0 means "at the
// time of the event". Negative values (reminder *after* start) are preserved
// on round-trip but the picker only offers non-negative presets.
export interface Reminder {
  /** Minutes before start. 0 = at time of event. */
  minutesBefore: number;
}

const DURATION_RE = /^(-?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

// Parse an ISO 8601 duration offset ("-PT15M", "-P1D", "PT0S") to minutes.
// Positive return value = minutes *before* the anchor (JSCalendar offsets for
// reminders are negative, e.g. "-PT15M" fires 15 min before start).
export function offsetToMinutesBefore(offset: string | undefined): number | null {
  if (!offset) return null;
  const m = DURATION_RE.exec(offset);
  if (!m) return null;
  const negative = m[1] === '-';
  const weeks = parseInt(m[2] || '0', 10);
  const days = parseInt(m[3] || '0', 10);
  const hours = parseInt(m[4] || '0', 10);
  const minutes = parseInt(m[5] || '0', 10);
  const seconds = parseInt(m[6] || '0', 10);
  const totalMinutes = weeks * 7 * 24 * 60 + days * 24 * 60 + hours * 60 + minutes + Math.round(seconds / 60);
  // A negative offset (fires before start) is a positive "minutesBefore".
  // `|| 0` collapses -0 to 0 so callers get a clean "at time of event".
  return (negative ? totalMinutes : -totalMinutes) || 0;
}

export function minutesBeforeToOffset(minutesBefore: number): string {
  if (minutesBefore === 0) return 'PT0S';
  const sign = minutesBefore > 0 ? '-' : '';
  let mins = Math.abs(minutesBefore);
  const days = Math.floor(mins / (24 * 60));
  mins -= days * 24 * 60;
  const hours = Math.floor(mins / 60);
  mins -= hours * 60;
  let out = 'P';
  if (days > 0) out += `${days}D`;
  if (hours > 0 || mins > 0) {
    out += 'T';
    if (hours > 0) out += `${hours}H`;
    if (mins > 0) out += `${mins}M`;
  }
  if (out === 'P') out = 'PT0M';
  return `${sign}${out}`;
}

// Pull the list of reminders out of an event's `alerts` map, to show them:
// every alert with an offset, whatever it does (editableReminders for the
// ones an editor can change).
export function alertsToReminders(alerts: CalendarEvent['alerts']): Reminder[] {
  if (!alerts) return [];
  const out: Reminder[] = [];
  for (const alert of Object.values(alerts)) {
    const trigger = alert?.trigger;
    if (!trigger) continue;
    if (trigger.offset === undefined) continue; // skip AbsoluteTriggers in the picker
    const minutesBefore = offsetToMinutesBefore(trigger.offset);
    if (minutesBefore === null) continue;
    out.push({ minutesBefore });
  }
  // De-dupe + sort soonest-to-event last (largest lead time first).
  const seen = new Set<number>();
  return out
    .filter((r) => (seen.has(r.minutesBefore) ? false : (seen.add(r.minutesBefore), true)))
    .sort((a, b) => b.minutesBefore - a.minutesBefore);
}

/** Whether the picker can represent an alert: one shown on screen, at an offset from the start. */
function isEditable({ trigger, action }: Alert): boolean {
  return trigger.offset !== undefined &&
    (trigger.relativeTo === undefined || trigger.relativeTo === 'start') &&
    (!action || action === 'display') &&
    offsetToMinutesBefore(trigger.offset) !== null;
}

/** The reminders an editor lists and writes back; preservedAlerts are the others. */
export function editableReminders(alerts: CalendarEvent['alerts']): Reminder[] {
  return alertsToReminders(Object.fromEntries(
    Object.entries(alerts ?? {}).filter(([, alert]) => alert?.trigger && isEditable(alert)),
  ));
}

// Alerts the picker can't represent (absolute triggers, end-relative offsets,
// non-display actions) — kept as-is so a save doesn't drop them.
export function preservedAlerts(alerts: CalendarEvent['alerts']): Record<string, Alert> {
  const out: Record<string, Alert> = {};
  if (!alerts) return out;
  for (const [id, alert] of Object.entries(alerts)) {
    if (!alert?.trigger) continue;
    if (!isEditable(alert)) out[id] = alert;
  }
  return out;
}

export function remindersToAlerts(
  reminders: Reminder[],
  preserved: Record<string, Alert> = {},
): Record<string, Alert> | undefined {
  if (reminders.length === 0 && Object.keys(preserved).length === 0) return undefined;
  const alerts: Record<string, Alert> = { ...preserved };
  let n = 0;
  for (const r of reminders) {
    let key = `reminder-${++n}`;
    while (key in alerts) key = `reminder-${++n}`;
    alerts[key] = {
      '@type': 'Alert',
      trigger: { '@type': 'OffsetTrigger', offset: minutesBeforeToOffset(r.minutesBefore), relativeTo: 'start' },
      action: 'display',
    };
  }
  return alerts;
}

/**
 * `alerts` under new ids (reminder-1, reminder-2, ...), none of them in
 * `taken`. While `useDefaultAlerts` is on, Stalwart 1.0 shows the calendar's
 * defaults in `alerts` under the default alerts' ids, and on save it drops
 * every alert whose id is one of those: alerts that stay on after the
 * defaults are turned off need ids of their own.
 */
export function withOwnAlertIds(alerts: Alert[], taken: Iterable<string>): Record<string, Alert> {
  const used = new Set(taken);
  const result: Record<string, Alert> = {};
  let n = 0;
  for (const alert of alerts) {
    let id: string;
    do id = `reminder-${++n}`; while (used.has(id));
    result[id] = alert;
  }
  return result;
}

function reminderMinutes(reminders: Reminder[]): number[] {
  return [...new Set(reminders.map((r) => r.minutesBefore))].sort((a, b) => b - a);
}

/** Whether two reminder lists remind at the same times. */
export function sameReminders(a: Reminder[], b: Reminder[]): boolean {
  const x = reminderMinutes(a);
  const y = reminderMinutes(b);
  return x.length === y.length && x.every((minutes, i) => minutes === y[i]);
}

// ─── A calendar's default alerts (#1209) ─────────────────

/** The alerts `calendar` gives an event with a time, or an all-day one, that uses its defaults. */
export function calendarDefaultAlerts(
  calendar: Pick<Calendar, 'defaultAlertsWithTime' | 'defaultAlertsWithoutTime'> | null | undefined,
  allDay: boolean,
): Record<string, Alert> {
  return (allDay ? calendar?.defaultAlertsWithoutTime : calendar?.defaultAlertsWithTime) ?? {};
}

/**
 * A calendar's default alerts as the editor's reminders set them, with the
 * ones it can't show (`preserved`) kept as they were. Under ids of their own,
 * `${idPrefix}-1` and on: Stalwart 1.0 refuses default alert ids that another
 * calendar of the account uses ("Default alert ids must be unique across all
 * calendars in the account."), so the prefix names the calendar and the
 * list; it also shows them in an event that uses them under the same ids,
 * where an event's own reminder-N alerts must not meet them. An emptied list
 * is `{}`: Stalwart refuses null for these maps.
 */
/** The id prefix of `calendar`'s default alerts for timed or all-day events, unique in its account. */
export function defaultAlertIdPrefix(calendar: Pick<Calendar, 'id' | 'originalId'>, allDay: boolean): string {
  return `cal-${calendar.originalId || calendar.id}-${allDay ? 'allday' : 'timed'}`;
}

export function remindersToDefaultAlerts(
  reminders: Reminder[],
  preserved: Record<string, Alert> = {},
  idPrefix = 'default',
): Record<string, Alert> {
  const alerts: Record<string, Alert> = { ...preserved };
  let n = 0;
  for (const minutesBefore of reminderMinutes(reminders)) {
    let key = `${idPrefix}-${++n}`;
    while (key in alerts) key = `${idPrefix}-${++n}`;
    alerts[key] = {
      '@type': 'Alert',
      trigger: { '@type': 'OffsetTrigger', offset: minutesBeforeToOffset(minutesBefore), relativeTo: 'start' },
      action: 'display',
    };
  }
  return alerts;
}

/**
 * What an editor save writes for the reminders: nothing while they are the
 * ones the event had, so an event that uses its calendar's default alerts
 * keeps using them. Stalwart 1.0 fills those defaults into `alerts`, and
 * writing them back with `useDefaultAlerts: false`, as every save did,
 * froze today's defaults into the event.
 *
 * Changed reminders replace the event's alerts and turn the defaults off
 * (a change would not stick while they are on). The alerts of an event that
 * used the defaults then get ids of their own (withOwnAlertIds), away from
 * the event's and the calendar's default ids (`reservedIds`). 0.16 stores
 * the alerts either way.
 */
export function reminderFieldsToSave(
  event: Pick<CalendarEvent, 'alerts' | 'useDefaultAlerts'> | null | undefined,
  reminders: Reminder[],
  preserved: Record<string, Alert>,
  reservedIds: Iterable<string> = [],
): Partial<Pick<CalendarEvent, 'alerts' | 'useDefaultAlerts'>> {
  // A new event has nothing yet: what it took over from the defaults is written.
  const keptForNew = !event && Object.keys(preserved).length > 0;
  if (!keptForNew && sameReminders(editableReminders(event?.alerts), reminders)) return {};

  const usesDefaults = !!event?.useDefaultAlerts;
  let alerts = remindersToAlerts(reminders, preserved);
  if (alerts && usesDefaults) {
    alerts = withOwnAlertIds(Object.values(alerts), [...Object.keys(event?.alerts ?? {}), ...reservedIds]);
  }
  const fields: Partial<Pick<CalendarEvent, 'alerts' | 'useDefaultAlerts'>> = {};
  if (alerts) fields.alerts = alerts;
  else if (event?.alerts && Object.keys(event.alerts).length > 0) fields.alerts = null;
  if (reminders.length > 0 || usesDefaults || keptForNew) fields.useDefaultAlerts = false;
  return fields;
}

type Translate = (key: string, fallback?: string, params?: MessageParams) => string;
// Without a translator: the English text, plurals resolved.
const plain: Translate = (key, fallback, params) => formatMessage(fallback ?? key, params, 'en');

/** "15 minutes before", "1 day before", "At time of event" in the language of `t`. */
export function formatReminder(minutesBefore: number, t: Translate = plain): string {
  const minutes = (count: number) =>
    t('calendar.alerts.minutes_before', '{count, plural, one {# minute before} other {# minutes before}}', { count });
  const hours = (count: number) =>
    t('calendar.alerts.hours_before', '{count, plural, one {# hour before} other {# hours before}}', { count });
  const days = (count: number) =>
    t('calendar.alerts.days_before', '{count, plural, one {# day before} other {# days before}}', { count });
  const weeks = (count: number) =>
    t('calendar.alerts.weeks_before', '{count, plural, one {# week before} other {# weeks before}}', { count });

  if (minutesBefore === 0) return t('calendar.alerts.at_time', 'At time of event');
  if (minutesBefore < 0) {
    return t('calendar.alerts.minutes_after', '{count, plural, one {# minute after} other {# minutes after}}', {
      count: Math.abs(minutesBefore),
    });
  }
  if (minutesBefore < 60) return minutes(minutesBefore);
  if (minutesBefore < 60 * 24) {
    const h = minutesBefore / 60;
    return Number.isInteger(h) ? hours(h) : minutes(minutesBefore);
  }
  if (minutesBefore < 60 * 24 * 7) {
    const d = minutesBefore / (60 * 24);
    return Number.isInteger(d) ? days(d) : hours(Math.round(minutesBefore / 60));
  }
  const w = minutesBefore / (60 * 24 * 7);
  return Number.isInteger(w) ? weeks(w) : days(Math.round(minutesBefore / (60 * 24)));
}

export type ReminderUnit = 'minutes' | 'hours' | 'days' | 'weeks';

export const REMINDER_UNIT_MINUTES: Record<ReminderUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 60 * 24,
  weeks: 60 * 24 * 7,
};

// Presets offered by the reminder picker (minutes before start).
export const REMINDER_PRESETS: number[] = [
  0, 5, 10, 15, 30, 60, 120, 60 * 24, 60 * 24 * 2, 60 * 24 * 7,
];
