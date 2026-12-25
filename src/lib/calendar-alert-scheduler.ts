import { parseISO } from 'date-fns';
import type { Alert, Calendar, CalendarEvent } from '../api/types';
import { isRepresentableAlert } from '../device-sync/calendar/reminders';
import { formatMessage, type MessageParams } from '../i18n/format';
import { getDeviceTimeZone, getEffectiveTimeZone, isValidTimeZone, shiftInstant } from './calendar-timezone';
import { getTaskDueDate, isDateOnlyDue } from './calendar-utils';
import { parseDurationParts, seriesIdOf, stableOccurrenceKey } from './recurrence-instances';

// Pure alert maths for calendar reminders. Port of the webmail's
// lib/calendar-alerts.ts (computeFireTime / getEffectiveAlerts /
// getPendingAlerts) adapted to schedule *future* local notifications
// instead of polling for alerts that just fired.

export interface ScheduledAlert {
  /**
   * `${event}:${alertId}:${fireTimeMs}` — stable across refetches; a
   * server-expanded occurrence is named by its base event and recurrence
   * id, since its synthetic id is positional.
   */
  key: string;
  eventId: string;
  alertId: string;
  fireTimeMs: number;
  title: string;
  body: string;
  kind: 'event' | 'task';
  // What a tap on the reminder opens (see calendar-reminder-open): the
  // stored event's raw id and account, and the occurrence.
  serverId?: string;
  accountId?: string;
  recurrenceId?: string;
  startMs?: number;
  /** The event's calendars, by their raw ids: whether the device's calendar app reminds of it. */
  calendarIds?: Record<string, boolean>;
  /** The device's calendar app can't hold this reminder: Bulwark reminds, whoever does the others. */
  notOnDevice?: boolean;
}

const DURATION_RE = /^(-?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/**
 * ISO 8601 duration offset ("-P1DT15M") as signed calendar days and the
 * signed seconds beside them. Days follow the clock (see shiftInstant).
 */
export function parseAlertOffset(offset: string): { days: number; seconds: number } | null {
  const match = DURATION_RE.exec(offset);
  if (!match) return null;
  const negative = match[1] === '-';
  const weeks = parseInt(match[2] || '0', 10);
  const days = parseInt(match[3] || '0', 10);
  const hours = parseInt(match[4] || '0', 10);
  const minutes = parseInt(match[5] || '0', 10);
  const seconds = parseInt(match[6] || '0', 10);
  const sign = negative ? -1 : 1;
  return {
    days: sign * (weeks * 7 + days) || 0,
    seconds: sign * (hours * 60 * 60 + minutes * 60 + seconds) || 0,
  };
}

/** The zone whose clock counts an item's days: its own, else the calendar's. */
function zoneOf(item: Pick<CalendarEvent, 'timeZone' | 'showWithoutTime'>): string {
  return !item.showWithoutTime && isValidTimeZone(item.timeZone) ? item.timeZone : getEffectiveTimeZone();
}

export function computeFireTime(event: CalendarEvent, trigger: Alert['trigger']): number | null {
  if (trigger['@type'] === 'AbsoluteTrigger') {
    if (!trigger.when) return null;
    const t = new Date(trigger.when).getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (trigger.offset === undefined) return null;
  const offset = parseAlertOffset(trigger.offset);
  if (offset === null) return null;

  const atEnd = trigger.relativeTo === 'end';
  const utc = atEnd ? event.utcEnd : event.utcStart;
  // Without the server's UTC time the start is read on the device's clock.
  const zone = utc ? zoneOf(event) : getDeviceTimeZone();
  let base = utc ? new Date(utc) : parseISO(event.start);
  if (atEnd && !utc) {
    const length = parseDurationParts(event.duration);
    if (length) base = shiftInstant(base, length.days, length.seconds, zone);
  }
  if (Number.isNaN(base.getTime())) return null;
  return shiftInstant(base, offset.days, offset.seconds, zone).getTime();
}

export function computeTaskFireTime(task: CalendarEvent, trigger: Alert['trigger']): number | null {
  if (trigger['@type'] === 'AbsoluteTrigger') {
    if (!trigger.when) return null;
    const t = new Date(trigger.when).getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (trigger.offset === undefined) return null;
  const offset = parseAlertOffset(trigger.offset);
  if (offset === null) return null;
  // RFC 8984 §4.5.2: relativeTo defaults to "start", which for a Task is its
  // start; "end" is its due. A task without a start counts from its due
  // (#83, webmail #1328).
  if (trigger.relativeTo !== 'end' && task.start) {
    // The start read like a due: in the task's zone, or a calendar date.
    const asDue = { due: task.start, timeZone: task.timeZone, showWithoutTime: task.showWithoutTime };
    const start = task.utcStart ? new Date(task.utcStart) : getTaskDueDate(asDue);
    if (start && !Number.isNaN(start.getTime())) {
      // A calendar date is midnight on the device's clock.
      const zone = !task.utcStart && isDateOnlyDue(asDue) ? getDeviceTimeZone() : zoneOf(task);
      return shiftInstant(start, offset.days, offset.seconds, zone).getTime();
    }
  }
  const due = getTaskDueDate(task);
  if (!due) return null;
  const zone = isDateOnlyDue(task) ? getDeviceTimeZone() : zoneOf(task);
  return shiftInstant(due, offset.days, offset.seconds, zone).getTime();
}

/**
 * The alerts an event reminds with: its own when it has any, else the
 * calendar defaults when `useDefaultAlerts` is set. The server puts the
 * defaults into the event, and the ones there are what the event shows.
 */
export function getEffectiveAlerts(
  event: CalendarEvent,
  calendars: Calendar[],
): Record<string, Alert> | null {
  if (!event.useDefaultAlerts || Object.keys(event.alerts ?? {}).length > 0) return event.alerts ?? null;
  const calendarId = Object.keys(event.calendarIds ?? {})[0];
  if (!calendarId) return null;
  const calendar = calendars.find((c) => c.id === calendarId);
  if (!calendar) return null;
  return (event.showWithoutTime ? calendar.defaultAlertsWithoutTime : calendar.defaultAlertsWithTime) ?? null;
}

export function buildAlertKey(eventId: string, alertId: string, fireTimeMs: number): string {
  return `${eventId}:${alertId}:${fireTimeMs}`;
}

export interface AlertWindow {
  /** Only alerts firing after this instant are scheduled. */
  now: number;
  /** ...and before now + horizonMs (the OS caps pending notifications). */
  horizonMs: number;
  /** Hard cap on the number of alerts returned (soonest first). */
  limit?: number;
}

/** Translates a reminder's texts; the notifications pass the app's t(). */
export type AlertTranslate = (key: string, fallback: string, params?: MessageParams) => string;

// Without a translator: the English text.
const english: AlertTranslate = (_key, fallback, params) => formatMessage(fallback, params, 'en');

/** "Starts in 15 minutes" for a reminder firing ahead of the start. */
function startsIn(fireTimeMs: number, startMs: number, t: AlertTranslate): string {
  const diffMin = Math.round((startMs - fireTimeMs) / 60000);
  if (diffMin <= 0) return t('calendar.notifications.alert_now', 'Starting now');
  if (diffMin < 60) {
    return t('calendar.notifications.starts_in_minutes', '{count, plural, one {Starts in # minute} other {Starts in # minutes}}', { count: diffMin });
  }
  if (diffMin < 24 * 60) {
    return t('calendar.notifications.starts_in_hours', '{count, plural, one {Starts in # hour} other {Starts in # hours}}', { count: Math.round(diffMin / 60) });
  }
  return t('calendar.notifications.starts_in_days', '{count, plural, one {Starts in # day} other {Starts in # days}}', { count: Math.round(diffMin / (24 * 60)) });
}

/** What a reminder says under its title, in the language of `t`. */
export function alertBody(alert: Pick<ScheduledAlert, 'kind' | 'fireTimeMs' | 'startMs'>, t: AlertTranslate = english): string {
  if (alert.kind === 'task') return t('calendar.notifications.task_due', 'Task due');
  return alert.startMs === undefined ? '' : startsIn(alert.fireTimeMs, alert.startMs, t);
}

/**
 * Every display alert of the given events/tasks that fires inside the
 * window, soonest first. Cancelled events, completed tasks and acknowledged
 * alerts are skipped (#572). Expanded occurrences carry their own utcStart,
 * so each occurrence yields its own alert. Titles and bodies are in the
 * language of `t` (English without it).
 */
export function getUpcomingAlerts(
  events: CalendarEvent[],
  tasks: CalendarEvent[],
  calendars: Calendar[],
  window: AlertWindow,
  t: AlertTranslate = english,
): ScheduledAlert[] {
  const out: ScheduledAlert[] = [];
  const until = window.now + window.horizonMs;

  for (const event of events) {
    if (event.status === 'cancelled') continue;
    const alerts = getEffectiveAlerts(event, calendars);
    if (!alerts) continue;
    const start = event.utcStart ? new Date(event.utcStart).getTime() : parseISO(event.start).getTime();
    const startMs = Number.isNaN(start) ? undefined : start;
    for (const [alertId, alert] of Object.entries(alerts)) {
      if (!alert?.trigger) continue;
      if (alert.action && alert.action !== 'display') continue;
      if (alert.acknowledged) continue;
      const fireTimeMs = computeFireTime(event, alert.trigger);
      if (fireTimeMs === null || fireTimeMs <= window.now || fireTimeMs > until) continue;
      out.push({
        key: buildAlertKey(stableOccurrenceKey(event), alertId, fireTimeMs),
        eventId: event.id,
        alertId,
        fireTimeMs,
        title: event.title || t('calendar.events.no_title', '(No title)'),
        body: alertBody({ kind: 'event', fireTimeMs, startMs }, t),
        kind: 'event',
        serverId: seriesIdOf(event),
        accountId: event.accountId,
        recurrenceId: event.recurrenceId,
        startMs,
        calendarIds: event.originalCalendarIds ?? event.calendarIds,
        ...(isRepresentableAlert(alert) ? {} : { notOnDevice: true }),
      });
    }
  }

  for (const task of tasks) {
    if (!task.alerts) continue;
    if (task.progress === 'completed' || task.progress === 'cancelled') continue;
    for (const [alertId, alert] of Object.entries(task.alerts)) {
      if (!alert?.trigger) continue;
      if (alert.action && alert.action !== 'display') continue;
      if (alert.acknowledged) continue;
      const fireTimeMs = computeTaskFireTime(task, alert.trigger);
      if (fireTimeMs === null || fireTimeMs <= window.now || fireTimeMs > until) continue;
      out.push({
        key: buildAlertKey(task.id, alertId, fireTimeMs),
        eventId: task.id,
        alertId,
        fireTimeMs,
        title: task.title || t('calendar.tasks.no_title', '(No title)'),
        body: alertBody({ kind: 'task', fireTimeMs }, t),
        kind: 'task',
        serverId: task.originalId ?? task.id,
        accountId: task.accountId,
      });
    }
  }

  out.sort((a, b) => a.fireTimeMs - b.fireTimeMs);
  return window.limit ? out.slice(0, window.limit) : out;
}
