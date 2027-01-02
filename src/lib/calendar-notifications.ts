import { AppState, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import type { CalendarEvent } from '../api/types';
import { jmapClient } from '../api/jmap-client';
import { useAccountStore } from '../stores/account-store';
import { useAuthStore } from '../stores/auth-store';
import { calendarStoreGeneration, loadEventsInRange, useCalendarStore } from '../stores/calendar-store';
import { useSettingsStore } from '../stores/settings-store';
import { useLocaleStore } from '../stores/locale-store';
import { usePolicyStore, type CachedPolicy } from '../stores/policy-store';
import { hasCalendarCapability } from './capabilities';
import { onStateChangeType } from './state-change-bus';
import { alertBody, getUpcomingAlerts, type ScheduledAlert } from './calendar-alert-scheduler';
import {
  farReminders,
  longestLead,
  nextReminders,
  planForLogins,
  readReminderPlan,
  writeReminderPlan,
  type FarReminder,
  type LoginReminders,
  type ReminderPlan,
} from './calendar-reminder-plan';
import { serverHostLabel } from './account-utils';
import { composerLoginMoved, servedLoginOf } from './draft-login';
import type { CalendarReminderTarget } from '../navigation/pending-calendar-open';
import { onDeviceRemindersChange, remindedOnDevice } from '../device-sync/app/reminders';
import { startCalendarEventNotificationSync } from './calendar-event-notifications';
import { exactAlarmsAllowed } from './exact-alarms';
import { pushWithoutContentFor } from './push-notifications';
import { isNotificationOpenActive, waitForNotificationOpen } from './notification-launch';

// Local reminders for calendar events and tasks. The webmail polls
// `getPendingAlerts` every minute while a tab is open; a phone is mostly
// asleep, so instead we schedule OS-level local notifications for the alerts
// that fall due in the next few days and cancel the ones that no longer
// apply. The events come from their own upcoming window, not from the month
// the calendar happens to show, and the sync runs from launch, so reminders
// don't depend on the Calendar tab being open. Honours the
// `calendarNotificationsEnabled` setting.
//
// Only the active account's events can be read. The reminders of the others
// keep firing from what was last read of them (calendar-reminder-plan) until
// they are opened again or signed out.
//
// While a login's organisation wants notifications without content, its
// reminders say only that there is one and when it starts, not of what.

// Reminders play the webmail's default notification sound, Involved
// (webmail lib/notification-sound.ts, stores/settings-store.ts
// notificationSoundChoice). An Android channel keeps the sound it was created
// with, so the Involved channel has an id of its own; the channel earlier
// versions created stays as the user left it. Its sound file ships as
// android/app/src/main/res/raw/involved_notification.mp3 and, for iOS,
// assets/sounds/involved_notification.wav.
export const CHANNEL_ID = 'calendar-reminders-involved';
export const LEGACY_CHANNEL_ID = 'calendar-reminders';
const ANDROID_SOUND = 'involved_notification.mp3';
const IOS_SOUND = 'involved_notification.wav';
const DAY_MS = 24 * 60 * 60 * 1000;
const HORIZON_MS = 7 * DAY_MS;
// The events loaded for the horizon: from a day back (an end-relative alert
// of an event that already started) to as long past it as a reminder due by
// then may come before its event (longestLead).
const LOOKBEHIND_MS = DAY_MS;
// iOS keeps at most 64 pending local notifications per app; leave room for
// the rest of the app. All accounts share it.
const MAX_SCHEDULED = 48;
// The reminders remembered per account, so one that stays inactive has more
// to come when these fired.
const MAX_REMEMBERED = 200;
const DATA_TAG = 'bulwark-calendar-alert';

let permissionGranted = false;
let permissionRequested = false;
// Only the Calendar tab asks for notification permission; the launch-time
// sync uses what was granted and never prompts out of the blue.
let mayAskPermission = false;
// The language the Android channel was last named in; null until created.
let channelLocale: string | null = null;
// The channel reminders go to; decided once per run.
let activeChannelId: string | null = null;
let rescheduleTimer: ReturnType<typeof setTimeout> | null = null;
let rescheduling: Promise<void> | null = null;
let queued = false;
let syncStarted = false;
// The calendar store's reset count the tasks were loaded under. Each account
// switch and sign-out empties the store and moves it.
let tasksLoadedIn: number | null = null;

function isGranted(status: Notifications.NotificationPermissionsStatus): boolean {
  return status.granted || status.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
}

async function ensurePermission(): Promise<boolean> {
  if (permissionGranted) return true;
  try {
    const current = await Notifications.getPermissionsAsync();
    let granted = isGranted(current);
    if (!granted && current.canAskAgain && mayAskPermission && !permissionRequested) {
      permissionRequested = true;
      granted = isGranted(await Notifications.requestPermissionsAsync());
    }
    permissionGranted = granted;
  } catch {
    return false;
  }
  return permissionGranted;
}

/**
 * The channel reminders go to, given the channel earlier versions created
 * (null when there is none). Someone who switched those reminders off in the
 * system settings keeps them off: they stay on that channel. Everyone else
 * gets the Involved channel.
 */
export function reminderChannelFor(legacy: { importance?: number } | null): string {
  if (legacy && legacy.importance === Notifications.AndroidImportance.NONE) return LEGACY_CHANNEL_ID;
  return CHANNEL_ID;
}

// The channel's name shows in the system notification settings, so it is
// (re)named in the app language; setting an existing channel only renames it.
// The old channel is never touched.
async function ensureChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  const { locale, t } = useLocaleStore.getState();
  if (channelLocale === locale) return;
  try {
    if (activeChannelId === null) {
      const legacy = await Notifications.getNotificationChannelAsync(LEGACY_CHANNEL_ID).catch(() => null);
      activeChannelId = reminderChannelFor(legacy);
    }
    if (activeChannelId === CHANNEL_ID) {
      await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
        name: t('calendar.notifications.channel_name', 'Calendar reminders'),
        importance: Notifications.AndroidImportance.HIGH,
        sound: ANDROID_SOUND,
        vibrationPattern: [0, 250, 250, 250],
      });
    }
  } catch {
    // Channel creation failing only degrades to the default channel.
  }
  channelLocale = locale;
}

/** What a reminder is scheduled with: its channel on Android, its sound on iOS. */
function deliveryTag(): string {
  return Platform.OS === 'android' ? activeChannelId ?? CHANNEL_ID : IOS_SOUND;
}

function alertKeyOf(request: Notifications.NotificationRequest): string | null {
  const data = request.content.data as { tag?: string; key?: string } | undefined;
  return data?.tag === DATA_TAG && typeof data.key === 'string' ? data.key : null;
}

// A reminder worded in another language than the app's now. Ones scheduled
// before reminders recorded their language count as current.
function isStaleLanguage(request: Notifications.NotificationRequest, locale: string): boolean {
  const data = request.content.data as { locale?: unknown } | undefined;
  return typeof data?.locale === 'string' && data.locale !== locale;
}

// A reminder scheduled for another channel or sound, such as the default one
// before the Involved sound: scheduled again, so it plays the new sound.
function isStaleDelivery(request: Notifications.NotificationRequest): boolean {
  const data = request.content.data as { delivery?: unknown } | undefined;
  return data?.delivery !== deliveryTag();
}

// A reminder set as an inexact alarm, which Android may delay by minutes,
// while exact ones are allowed now (USE_EXACT_ALARM after an update, or the
// user allowed "Alarms & reminders"): scheduled again, so it comes on time.
// expo-notifications picks exact or inexact when it sets the alarm.
function isStaleInexact(request: Notifications.NotificationRequest, exact: boolean): boolean {
  const data = request.content.data as { exact?: unknown } | undefined;
  return exact && data?.exact !== true;
}

// A reminder that names its event while the login's organisation hides it now
// (`hidden`), or the other way round: scheduled again.
function isStaleContent(request: Notifications.NotificationRequest, hidden: boolean): boolean {
  const data = request.content.data as { withoutContent?: unknown } | undefined;
  return (data?.withoutContent === true) !== hidden;
}

// The login a pending reminder is from. Ones scheduled before reminders
// recorded it are the active account's.
function loginOf(request: Notifications.NotificationRequest): string {
  const data = request.content.data as { appAccountId?: unknown } | undefined;
  if (typeof data?.appAccountId === 'string') return data.appAccountId;
  return useAuthStore.getState().activeAccountId ?? '';
}

/**
 * `plan` with the pending reminders of the logins it knows nothing of, such
 * as those an earlier version scheduled. They then count among the next ones
 * due, and stay until their account was read.
 */
async function withPendingReminders(plan: ReminderPlan, signedIn: ReadonlySet<string>): Promise<ReminderPlan> {
  const found: ReminderPlan = {};
  for (const request of await Notifications.getAllScheduledNotificationsAsync()) {
    const key = alertKeyOf(request);
    const login = loginOf(request);
    const target = reminderTargetOf(request);
    if (key === null || !target || plan[login] || !signedIn.has(login)) continue;
    // `${event}:${alertId}:${fireTimeMs}` (buildAlertKey)
    const [alertId, fireTime] = key.split(':').slice(-2);
    const fireTimeMs = Number(fireTime);
    if (!Number.isFinite(fireTimeMs)) continue;
    const { kind, eventId, serverId, accountId, recurrenceId, startMs } = target;
    found[login] ??= { alerts: [] };
    if (found[login].alerts.some((alert) => alert.key === key)) continue;
    found[login].alerts.push({
      key, eventId, alertId, fireTimeMs, kind, serverId, accountId, recurrenceId, startMs,
      title: request.content.title ?? '', body: request.content.body ?? '',
    });
  }
  return Object.keys(found).length > 0 ? { ...plan, ...found } : plan;
}

/** Cancel the calendar reminders this app scheduled: every one, or those of the logins `of` picks. */
export async function cancelAllCalendarNotifications(of: (login: string) => boolean = () => true): Promise<void> {
  try {
    const pending = await Notifications.getAllScheduledNotificationsAsync();
    await Promise.all(
      pending
        .filter((r) => alertKeyOf(r) !== null && of(loginOf(r)))
        .map((r) => Notifications.cancelScheduledNotificationAsync(r.identifier)),
    );
  } catch {
    // Nothing to do; the OS keeps whatever it has.
  }
}

async function scheduleOne(login: string, alert: ScheduledAlert, exact: boolean, hidden: boolean): Promise<void> {
  // Reminders fire while the app is closed, so they are worded now, in the
  // app language.
  const { locale, t } = useLocaleStore.getState();
  const data: Record<string, unknown> = {
    tag: DATA_TAG,
    key: alert.key,
    // The language the title and body are in, to reword it on a switch.
    locale,
    // The channel (Android) or sound (iOS) it goes out with.
    delivery: deliveryTag(),
    // Set as an exact alarm (Android). Without it, the reminder is scheduled
    // again once exact alarms are allowed.
    ...(exact ? { exact: true } : {}),
    // Names nothing of the event, to reword it when the rule changes.
    ...(hidden ? { withoutContent: true } : {}),
    eventId: alert.eventId,
    kind: alert.kind,
    // Enough to find the event again when the reminder is tapped.
    serverId: alert.serverId,
    accountId: alert.accountId,
    recurrenceId: alert.recurrenceId,
    startMs: alert.startMs,
    appAccountId: login,
  };
  for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k];
  await Notifications.scheduleNotificationAsync({
    content: {
      title: hidden ? t('desktopReminders.generic_title', 'Reminder') : alert.title,
      body: alertBody(alert, t),
      // iOS plays the bundled file, or the default sound without it. Android
      // takes the channel's sound.
      sound: Platform.OS === 'ios' ? IOS_SOUND : ANDROID_SOUND,
      data,
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: new Date(alert.fireTimeMs),
      ...(Platform.OS === 'android' ? { channelId: activeChannelId ?? CHANNEL_ID } : {}),
    },
  });
}

/** The logins of the accounts on this device; null until a start has read them. */
function signedInLogins(): Set<string> | null {
  if (!useAuthStore.getState().hasRestoredSession) return null;
  return new Set(useAccountStore.getState().accounts.map((account) => account.id));
}

// The JMAP account the upcoming events are loaded from when they carry no
// account of their own.
function primaryJmapAccountId(): string | null {
  try {
    return jmapClient.accountId;
  } catch {
    return null;
  }
}

/**
 * The events whose alerts can fire within the horizon, straight from the
 * server, and the far reminders on them and on the events the calendar
 * shows. `null` when that can't be known (offline, no session yet, the
 * request failed): the caller then leaves the scheduled reminders alone
 * instead of cancelling what it can't re-derive.
 */
async function loadUpcomingEvents(
  now: number,
  knownFar: FarReminder[] | undefined,
): Promise<{ events: CalendarEvent[]; far: FarReminder[]; until: number } | null> {
  if (isNotificationOpenActive()) await waitForNotificationOpen();
  if (!jmapClient.isConnected) return null;
  if (!hasCalendarCapability()) return { events: [], far: [], until: now };
  if (useCalendarStore.getState().calendars.length === 0) {
    await useCalendarStore.getState().fetchCalendars();
  }
  const { calendars, events: shown } = useCalendarStore.getState();
  if (calendars.length === 0) return null;
  const far = farReminders(knownFar, shown, calendars, now);
  const until = now + HORIZON_MS + longestLead(far, calendars, { now, horizonMs: HORIZON_MS });
  try {
    const events = await loadEventsInRange(
      calendars,
      calendars.map((c) => c.id),
      new Date(now - LOOKBEHIND_MS).toISOString(),
      new Date(until).toISOString(),
    );
    return { events, far: farReminders(far, events, calendars, now), until };
  } catch {
    return null;
  }
}

// Task reminders read the store's tasks, which the Calendar tab loads. When
// it hasn't, and tasks are switched on, scan them once per account. False
// while the tasks are not known: the scan failed, and the next run tries it
// again.
async function ensureTasksLoaded(): Promise<boolean> {
  const { tasks, taskOnlyCalendarIds, fetchTasks } = useCalendarStore.getState();
  if (!useSettingsStore.getState().enableCalendarTasks) return true;
  const generation = calendarStoreGeneration();
  if (tasksLoadedIn !== generation && tasks.length === 0 && taskOnlyCalendarIds.length === 0) {
    await fetchTasks();
    // A scan that worked puts a new list in the store, an empty one too.
    if (calendarStoreGeneration() !== generation || useCalendarStore.getState().tasks === tasks) return false;
  }
  tasksLoadedIn = generation;
  return true;
}

/**
 * The coming reminders of the active account, from its server. `null` when
 * they can't be known now, or an account switch overtook the read: the
 * client serves one login at a time.
 */
async function loadReminders(
  login: string,
  known: LoginReminders | undefined,
  now: number,
): Promise<LoginReminders | null> {
  const generation = calendarStoreGeneration();
  const moved = () => calendarStoreGeneration() !== generation || composerLoginMoved(login, {
    activeAccountId: useAuthStore.getState().activeAccountId,
    servedLogin: servedLoginOf(jmapClient),
  });
  if (moved()) return null;
  const upcoming = await loadUpcomingEvents(now, known?.far);
  if (!upcoming) return null;
  const tasksKnown = await ensureTasksLoaded();
  if (moved()) return null;
  const { tasks, calendars } = useCalendarStore.getState();
  const alerts = getUpcomingAlerts(upcoming.events, tasks, calendars, {
    now,
    horizonMs: Math.max(HORIZON_MS, upcoming.until - now),
    limit: MAX_REMEMBERED,
  }, useLocaleStore.getState().t);
  if (!tasksKnown) alerts.push(...(known?.alerts ?? []).filter(({ kind }) => kind === 'task'));
  return { jmapAccountId: primaryJmapAccountId(), session: sessionForRules(), far: upcoming.far, alerts };
}

/** What the live session says of who its login is (LoginReminders.session). */
function sessionForRules(): LoginReminders['session'] {
  const session = jmapClient.currentSession;
  if (!session?.accounts) return undefined;
  return {
    username: session.username,
    accounts: Object.fromEntries(Object.entries(session.accounts)
      .map(([id, { name, isPersonal }]) => [id, { name, isPersonal }])),
  };
}

/** The logins whose organisation wants notifications without content. */
async function loginsWithoutContent(plan: ReminderPlan): Promise<Set<string>> {
  const hidden = new Set<string>();
  for (const [login, { session, jmapAccountId }] of Object.entries(plan)) {
    if (await pushWithoutContentFor(login, session?.accounts, jmapAccountId, session?.username).catch(() => true)) {
      hidden.add(login);
    }
  }
  return hidden;
}

/**
 * The plan without what the device reminds of: events of calendars synced to
 * it get their reminders from the device's calendar app when the user chose
 * it to remind them (#34). Tasks are not synced and keep theirs, and so do
 * alerts the calendar app can't hold, such as one counted from the end.
 */
function withoutRemindedOnDevice(plan: ReminderPlan): ReminderPlan {
  return Object.fromEntries(Object.entries(plan).map(([login, entry]) => {
    const onDevice = remindedOnDevice(login, entry.jmapAccountId);
    if (!onDevice) return [login, entry];
    const ours = ({ kind, notOnDevice, eventId, accountId, calendarIds }: ScheduledAlert) =>
      kind === 'task' || notOnDevice || !onDevice({ id: eventId, accountId, calendarIds } as CalendarEvent);
    return [login, { ...entry, alerts: entry.alerts.filter(ours) }];
  }));
}

/**
 * Bring what the OS has pending in line with the plan: cancel the reminders
 * this code scheduled that are no longer wanted (event deleted or moved,
 * reminder removed, task completed, later than the next ones due) and add
 * the new ones. Those of a login nothing is known of yet are left alone.
 */
async function applyPlan(plan: ReminderPlan): Promise<void> {
  const servers = new Map(useAccountStore.getState().accounts
    .map(({ id, serverUrl }) => [id, serverUrl ? serverHostLabel(serverUrl) : id]));
  const wanted = nextReminders(
    withoutRemindedOnDevice(plan),
    { now: Date.now(), horizonMs: HORIZON_MS, limit: MAX_SCHEDULED },
    (login) => servers.get(login) ?? login,
  );
  const idOf = (login: string, key: string) => JSON.stringify([login, key]);
  const wantedIds = new Set(wanted.map(({ login, alert }) => idOf(login, alert.key)));
  const { locale } = useLocaleStore.getState();
  const exact = (await exactAlarmsAllowed()) === true;
  const hidden = await loginsWithoutContent(plan);
  const pending = await Notifications.getAllScheduledNotificationsAsync();
  const present = new Set<string>();
  for (const request of pending) {
    const key = alertKeyOf(request);
    const login = loginOf(request);
    if (key === null || !plan[login]) continue;
    const id = idOf(login, key);
    if (
      wantedIds.has(id) && !present.has(id) && !isStaleLanguage(request, locale) && !isStaleDelivery(request)
      && !isStaleInexact(request, exact) && !isStaleContent(request, hidden.has(login))
    ) {
      present.add(id);
    } else {
      await Notifications.cancelScheduledNotificationAsync(request.identifier);
    }
  }
  for (const { login, alert } of wanted) {
    if (present.has(idOf(login, alert.key))) continue;
    try {
      await scheduleOne(login, alert, exact, hidden.has(login));
    } catch {
      // A single bad trigger must not block the rest.
    }
  }
}

/**
 * Read the active account's reminders again and reconcile those of all
 * accounts with what the OS has pending. The reminders of an account that
 * was signed out go. Concurrent calls coalesce.
 */
export async function rescheduleCalendarNotifications(): Promise<void> {
  if (rescheduling) {
    queued = true;
    return rescheduling;
  }
  rescheduling = (async () => {
    try {
      const signedIn = signedInLogins();
      let plan = await readReminderPlan();
      if (signedIn) {
        const kept = planForLogins(plan, signedIn);
        if (Object.keys(kept).length !== Object.keys(plan).length) await writeReminderPlan(kept);
        plan = kept;
        await cancelAllCalendarNotifications((login) => !signedIn.has(login));
      }
      const settings = useSettingsStore.getState();
      // Until the settings load, the switch holds its default, not the
      // user's choice.
      if (!settings.hydrated) return;
      if (signedIn) {
        const known = await withPendingReminders(plan, signedIn);
        if (known !== plan) await writeReminderPlan(known);
        plan = known;
      }
      if (!settings.calendarNotificationsEnabled || settings.doNotDisturb) {
        await cancelAllCalendarNotifications();
        return;
      }
      if (!(await ensurePermission())) return;
      await ensureChannel();

      const login = useAuthStore.getState().activeAccountId;
      const fresh = login && signedIn?.has(login) ? await loadReminders(login, plan[login], Date.now()) : null;
      if (login && fresh) {
        plan = { ...plan, [login]: fresh };
        await writeReminderPlan(plan);
      }
      // Signed out during the read: the run that follows takes them out.
      const still = signedInLogins();
      await applyPlan(still ? planForLogins(plan, still) : plan);
    } catch {
      // Notifications are best-effort.
    } finally {
      rescheduling = null;
      if (queued) {
        queued = false;
        void rescheduleCalendarNotifications();
      }
    }
  })();
  return rescheduling;
}

function scheduleSoon(): void {
  if (rescheduleTimer) clearTimeout(rescheduleTimer);
  // Debounce: a refresh sets events and tasks in two steps, and a push
  // reaches both the store and the state-change bus.
  rescheduleTimer = setTimeout(() => {
    rescheduleTimer = null;
    void rescheduleCalendarNotifications();
  }, 1500);
}

/** The parts of the cached policies that decide whether reminders name their event. */
function contentRules(byAccount: Record<string, CachedPolicy>): string {
  return JSON.stringify(Object.entries(byAccount).map(([login, { policy, webmailUrl, pushWithoutContent }]) =>
    [login, webmailUrl, pushWithoutContent, policy?.organisation?.devices, policy?.scopes]));
}

// expo-notifications drops a notification that fires while the app is in
// the foreground unless a handler asks for it. Only calendar reminders go
// through expo-notifications (mail push is posted by the native messaging
// services), so show those and leave anything else as it was.
function installForegroundHandler(): void {
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const show = alertKeyOf(notification.request) !== null;
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
    },
  });
}

/** The event or task a calendar reminder notification points at; null for anything else. */
export function reminderTargetOf(request: Notifications.NotificationRequest): CalendarReminderTarget | null {
  if (alertKeyOf(request) === null) return null;
  const data = request.content.data as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const eventId = str(data.eventId);
  if (!eventId) return null;
  return {
    kind: data.kind === 'task' ? 'task' : 'event',
    eventId,
    serverId: str(data.serverId),
    accountId: str(data.accountId),
    recurrenceId: str(data.recurrenceId),
    startMs: typeof data.startMs === 'number' && Number.isFinite(data.startMs) ? data.startMs : undefined,
    appAccountId: str(data.appAccountId),
  };
}

// Responses already acted on: the cold-start response is reported both by
// getLastNotificationResponseAsync and, on some platforms, the listener.
const handledResponses = new Set<string>();

/**
 * Call `open` when the user taps a calendar reminder: the one that launched
 * the app and any tapped while it runs. Only reminders scheduled here are
 * handled; mail push is posted by the native messaging services and its taps
 * arrive through the native tap store (push-notifications), never here.
 * Returns the unsubscribe.
 */
export function startCalendarReminderTapHandling(
  open: (target: CalendarReminderTarget) => void,
): () => void {
  let active = true;
  const handle = (response: Notifications.NotificationResponse | null) => {
    if (!active || !response) return;
    if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const { request } = response.notification;
    const target = reminderTargetOf(request);
    if (!target || handledResponses.has(request.identifier)) return;
    handledResponses.add(request.identifier);
    // Don't reopen it on the next sign-in or app start.
    void Promise.resolve()
      .then(() => Notifications.clearLastNotificationResponseAsync())
      .catch(() => undefined);
    open(target);
  };
  void Notifications.getLastNotificationResponseAsync().then(handle, () => undefined);
  const subscription = Notifications.addNotificationResponseReceivedListener(handle);
  return () => {
    active = false;
    subscription.remove();
  };
}

/**
 * Keep local reminders in sync for the rest of the session: at launch,
 * sign-in and account switch, when calendar data changes on the server or
 * in the app, when the app comes back to the foreground, and when the
 * setting or the organisation's rule on notifications changes. Idempotent.
 * `askPermission` lets the sync ask for notification permission; the Calendar
 * tab passes it.
 */
export function startCalendarNotificationSync(options?: { askPermission?: boolean }): void {
  if (options?.askPermission && !mayAskPermission) {
    mayAskPermission = true;
    if (syncStarted) scheduleSoon();
  }
  if (syncStarted) return;
  syncStarted = true;
  installForegroundHandler();
  // Invitations, changes and cancellations others made (CalendarEventNotification).
  startCalendarEventNotificationSync();
  // Edits in the app, a refresh after a push, tasks loading. Moving the
  // calendar to another window changes no reminder, unless it shows an event
  // whose reminder comes longer before it than the reminders load.
  useCalendarStore.subscribe((state, prev) => {
    const sameWindow =
      state.loadedRange?.after === prev.loadedRange?.after &&
      state.loadedRange?.before === prev.loadedRange?.before;
    if (state.tasks !== prev.tasks || (state.events !== prev.events
      && (sameWindow || farReminders(undefined, state.events, state.calendars, Date.now()).length > 0))) {
      scheduleSoon();
    }
  });
  useSettingsStore.subscribe((state, prev) => {
    if (
      state.calendarNotificationsEnabled !== prev.calendarNotificationsEnabled ||
      state.doNotDisturb !== prev.doNotDisturb ||
      state.hydrated !== prev.hydrated
    ) {
      scheduleSoon();
    }
  });
  useAuthStore.subscribe((state, prev) => {
    if (
      state.session !== prev.session || state.isAuthenticated !== prev.isAuthenticated ||
      // A start that found no account to restore: what the last one left goes.
      state.hasRestoredSession !== prev.hasRestoredSession
    ) {
      scheduleSoon();
    }
  });
  // An account signed out: its reminders go right away, also when it was not
  // the active one.
  useAccountStore.subscribe((state, prev) => {
    if (state.accounts.length < prev.accounts.length) void rescheduleCalendarNotifications();
  });
  // An organisation's rule on what notifications say was learned or changed.
  usePolicyStore.subscribe((state, prev) => {
    if (state.byAccount !== prev.byAccount && contentRules(state.byAccount) !== contentRules(prev.byAccount)) scheduleSoon();
  });
  // Reword the pending reminders and rename the channel in the new language.
  useLocaleStore.subscribe((state, prev) => {
    if (state.locale !== prev.locale) scheduleSoon();
  });
  onStateChangeType('CalendarEvent', scheduleSoon);
  onStateChangeType('Calendar', scheduleSoon);
  // Who reminds of synced events changed, or which calendars sync (#34).
  onDeviceRemindersChange(scheduleSoon);
  AppState.addEventListener('change', (state) => {
    if (state === 'active') scheduleSoon();
  });
  scheduleSoon();
}
