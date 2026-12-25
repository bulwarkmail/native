import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ScheduledAlert } from './calendar-alert-scheduler';

// The coming reminders of every signed-in account. The app reads the events
// of one account at a time, so what it last read of each is kept here, and
// the phone's few pending notifications go to the next ones due over all
// accounts (lib/calendar-notifications).

const STORAGE_KEY = 'webmail:calendar:reminders:v1';

/** What is known of one login's reminders, as last read from its server. */
export interface LoginReminders {
  alerts: ScheduledAlert[];
  /** The login's own JMAP account: where events without an account of their own are from. */
  jmapAccountId?: string | null;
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

/** `plan` without the logins that are not in `signedIn`. */
export function planForLogins(plan: ReminderPlan, signedIn: ReadonlySet<string>): ReminderPlan {
  return Object.fromEntries(Object.entries(plan).filter(([login]) => signedIn.has(login)));
}

/** The reminders due within the horizon over all logins, soonest first, at most `limit`. */
export function nextReminders(
  plan: ReminderPlan,
  window: { now: number; horizonMs: number; limit: number },
): { login: string; alert: ScheduledAlert }[] {
  return Object.entries(plan)
    .flatMap(([login, { alerts }]) => alerts.map((alert) => ({ login, alert })))
    .filter(({ alert }) => alert.fireTimeMs > window.now && alert.fireTimeMs <= window.now + window.horizonMs)
    .sort((a, b) => a.alert.fireTimeMs - b.alert.fireTimeMs)
    .slice(0, window.limit);
}
