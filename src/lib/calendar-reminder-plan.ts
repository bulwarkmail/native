import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Alert, Calendar, CalendarEvent } from '../api/types';
import { getEffectiveAlerts, getUpcomingAlerts, parseAlertOffset, type ScheduledAlert } from './calendar-alert-scheduler';

// The coming reminders of every signed-in account. The app reads the events
// of one account at a time, so what it last read of each is kept here, and
// the phone's few pending notifications go to the next ones due over all
// accounts (lib/calendar-notifications).

const STORAGE_KEY = 'webmail:calendar:reminders:v1';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How far past the reminders' horizon events are always loaded: a reminder
 * may come this long before its event. Longer ones are remembered (see
 * FarReminder), up to MAX_LEAD_MS.
 */
export const USUAL_LEAD_MS = 35 * DAY_MS;
const MAX_LEAD_MS = 366 * DAY_MS;
const MAX_FAR = 100;

/** A reminder set longer before its event than USUAL_LEAD_MS. */
export interface FarReminder {
  fireTimeMs: number;
  leadMs: number;
}

/** What is known of one login's reminders, as last read from its server. */
export interface LoginReminders {
  alerts: ScheduledAlert[];
  /** Reminders seen on events the usual window does not reach. */
  far?: FarReminder[];
  /** The login's own JMAP account: where events without an account of their own are from. */
  jmapAccountId?: string | null;
  /** The login's name and accounts as its session listed them, for the organisation's rules by group. */
  session?: { username?: string; accounts: Record<string, { name: string; isPersonal: boolean }> };
}

/** Keyed by the login's registry id (lib/account-utils). */
export type ReminderPlan = Record<string, LoginReminders>;

export async function readReminderPlan(): Promise<ReminderPlan> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    const stored = raw ? (JSON.parse(raw) as ReminderPlan) : null;
    if (!stored || typeof stored !== 'object') return {};
    return Object.fromEntries(Object.entries(stored).filter(([, entry]) => Array.isArray(entry?.alerts)));
  } catch {
    return {};
  }
}

export async function writeReminderPlan(plan: ReminderPlan): Promise<void> {
  try {
    if (Object.keys(plan).length === 0) await AsyncStorage.removeItem(STORAGE_KEY);
    else await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(plan));
  } catch {
    // Read again from the servers next time.
  }
}

/** How long before its event a reminder comes; one at a fixed time may be any. */
function leadOf(trigger: Alert['trigger']): number {
  if (trigger['@type'] === 'AbsoluteTrigger') return Infinity;
  const offset = parseAlertOffset(trigger.offset ?? '');
  return offset ? -(offset.days * DAY_MS + offset.seconds * 1000) : 0;
}

/**
 * The far reminders still to come: the ones known and those of `events`,
 * which may lie outside the window the reminders load.
 */
export function farReminders(
  known: FarReminder[] | undefined,
  events: CalendarEvent[],
  calendars: Calendar[],
  now: number,
): FarReminder[] {
  const mayBeFar = events.filter((event) => Object.values(getEffectiveAlerts(event, calendars) ?? {})
    .some((alert) => !!alert?.trigger && leadOf(alert.trigger) > USUAL_LEAD_MS));
  const seen = getUpcomingAlerts(mayBeFar, [], calendars, { now, horizonMs: MAX_LEAD_MS })
    .map(({ fireTimeMs, startMs }) => ({ fireTimeMs, leadMs: (startMs ?? fireTimeMs) - fireTimeMs }))
    .filter(({ leadMs }) => leadMs > USUAL_LEAD_MS);
  const byTime = new Map<number, FarReminder>();
  for (const far of [...(known ?? []), ...seen]) {
    if (far.fireTimeMs <= now) continue;
    if (far.leadMs > (byTime.get(far.fireTimeMs)?.leadMs ?? 0)) byTime.set(far.fireTimeMs, far);
  }
  return [...byTime.values()].sort((a, b) => a.fireTimeMs - b.fireTimeMs).slice(0, MAX_FAR);
}

/**
 * How long before its event a reminder due within the horizon may come: the
 * usual lead, the calendars' default reminders and the far ones due by then.
 */
export function longestLead(far: FarReminder[], calendars: Calendar[], window: { now: number; horizonMs: number }): number {
  const defaults = calendars
    .flatMap((c) => [...Object.values(c.defaultAlertsWithTime ?? {}), ...Object.values(c.defaultAlertsWithoutTime ?? {})])
    .map((alert) => (alert?.trigger ? leadOf(alert.trigger) : 0))
    .filter(Number.isFinite);
  const due = far.filter(({ fireTimeMs }) => fireTimeMs <= window.now + window.horizonMs).map(({ leadMs }) => leadMs);
  // A day over: days follow the clock, and an all-day event starts at the
  // midnight of a zone.
  return Math.min(MAX_LEAD_MS, Math.max(USUAL_LEAD_MS, ...defaults, ...due) + DAY_MS);
}

/** `plan` without the logins that are not in `signedIn`. */
export function planForLogins(plan: ReminderPlan, signedIn: ReadonlySet<string>): ReminderPlan {
  return Object.fromEntries(Object.entries(plan).filter(([login]) => signedIn.has(login)));
}

/**
 * The reminders due within the horizon over all logins, soonest first, at
 * most `limit`. One event seen from two logins of a server (`serverOf`), its
 * owner's and one it is shared with, reminds once at a time: the owner's.
 */
export function nextReminders(
  plan: ReminderPlan,
  window: { now: number; horizonMs: number; limit: number },
  serverOf: (login: string) => string,
): { login: string; alert: ScheduledAlert }[] {
  const loginOfEvent = new Map<string, string>();
  return Object.entries(plan)
    .flatMap(([login, { alerts }]) => alerts.map((alert) => ({ login, alert })))
    .filter(({ alert }) => alert.fireTimeMs > window.now && alert.fireTimeMs <= window.now + window.horizonMs)
    .sort((a, b) => a.alert.fireTimeMs - b.alert.fireTimeMs || Number(!!a.alert.accountId) - Number(!!b.alert.accountId))
    .filter(({ login, alert }) => {
      const account = alert.accountId ?? plan[login].jmapAccountId;
      if (!account || !alert.serverId) return true;
      const event = JSON.stringify([
        serverOf(login), account, alert.kind, alert.serverId, alert.recurrenceId ?? null, alert.fireTimeMs,
      ]);
      const other = loginOfEvent.get(event);
      if (other === undefined) loginOfEvent.set(event, login);
      return other === undefined || other === login;
    })
    .slice(0, window.limit);
}
