import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import AsyncStorage from '@react-native-async-storage/async-storage';

type Listener = (state: Record<string, unknown>, prev: Record<string, unknown>) => void;

const h = vi.hoisted(() => ({
  pending: [] as Array<{ identifier: string; content: { data: Record<string, unknown> } }>,
  permission: { granted: true, canAskAgain: true },
  auth: { hasRestoredSession: true, isAuthenticated: true, session: null as unknown, activeAccountId: 'app-1' as string | null },
  lastResponse: null as unknown,
  responseListener: null as ((response: unknown) => void) | null,
  settings: { hydrated: true, calendarNotificationsEnabled: true, enableCalendarTasks: false },
  calendar: {
    calendars: [{ id: 'cal-1', name: 'Personal' }],
    events: [] as unknown[],
    tasks: [] as unknown[],
    taskOnlyCalendarIds: [] as string[],
    loadedRange: null as unknown,
    fetchCalendars: vi.fn(async () => undefined),
    fetchTasks: vi.fn(async () => undefined),
  },
  client: { isConnected: true, accountId: 'acc-1' } as Record<string, unknown>,
  loadEventsInRange: vi.fn(),
  // The calendar store's reset count.
  generation: 0,
  calendarListener: null as Listener | null,
  // Device sync (#34): which events the device's calendar app reminds of.
  onDevice: null as ((event: { id: string }) => boolean) | null,
  reminderListener: null as (() => void) | null,
  // The reminder channel earlier versions created, if any.
  legacyChannel: null as { id: string; importance: number } | null,
  // Whether Android lets the app set exact alarms (null: not Android / unknown).
  exact: null as boolean | null,
  // The logins whose organisation wants notifications without content.
  withoutContent: new Set<string>(),
  policyListener: null as Listener | null,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { addEventListener: vi.fn(() => ({ remove: () => undefined })) },
}));

vi.mock('expo-notifications', () => ({
  getPermissionsAsync: vi.fn(async () => ({ ...h.permission })),
  requestPermissionsAsync: vi.fn(async () => ({ granted: true })),
  setNotificationChannelAsync: vi.fn(async () => undefined),
  getNotificationChannelAsync: vi.fn(async (id: string) => (h.legacyChannel?.id === id ? h.legacyChannel : null)),
  deleteNotificationChannelAsync: vi.fn(async () => undefined),
  getAllScheduledNotificationsAsync: vi.fn(async () => h.pending),
  cancelScheduledNotificationAsync: vi.fn(async () => undefined),
  scheduleNotificationAsync: vi.fn(async () => 'id'),
  setNotificationHandler: vi.fn(),
  getLastNotificationResponseAsync: vi.fn(async () => h.lastResponse),
  clearLastNotificationResponseAsync: vi.fn(async () => undefined),
  addNotificationResponseReceivedListener: vi.fn((listener: (response: unknown) => void) => {
    h.responseListener = listener;
    return { remove: vi.fn() };
  }),
  DEFAULT_ACTION_IDENTIFIER: 'expo.modules.notifications.actions.DEFAULT',
  AndroidImportance: { NONE: 2, DEFAULT: 5, HIGH: 6 },
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  SchedulableTriggerInputTypes: { DATE: 'date' },
}));

vi.mock('../../api/jmap-client', () => ({ jmapClient: h.client }));
vi.mock('../../stores/auth-store', () => ({
  useAuthStore: { getState: () => h.auth, subscribe: vi.fn() },
}));
vi.mock('../../stores/settings-store', () => ({
  useSettingsStore: { getState: () => h.settings, subscribe: vi.fn() },
}));
vi.mock('../../stores/calendar-store', () => ({
  useCalendarStore: {
    getState: () => h.calendar,
    subscribe: vi.fn((listener: Listener) => { h.calendarListener = listener; }),
  },
  loadEventsInRange: h.loadEventsInRange,
  calendarStoreGeneration: () => h.generation,
}));
vi.mock('../push-notifications', () => ({
  pushWithoutContentFor: vi.fn(async (login: string) => h.withoutContent.has(login)),
}));
vi.mock('../../stores/policy-store', () => ({
  usePolicyStore: { subscribe: vi.fn((listener: Listener) => { h.policyListener = listener; }) },
}));
vi.mock('../exact-alarms', () => ({ exactAlarmsAllowed: vi.fn(async () => h.exact) }));
vi.mock('../capabilities', () => ({ hasCalendarCapability: () => true }));
vi.mock('../../device-sync/app/reminders', () => ({
  remindedOnDevice: vi.fn(() => h.onDevice),
  onDeviceRemindersChange: vi.fn((listener: () => void) => {
    h.reminderListener = listener;
    return () => undefined;
  }),
}));

const NOW = new Date('2026-09-24T08:00:00Z').getTime();
const TAG = 'bulwark-calendar-alert';

const upcoming = {
  id: 'ev1',
  title: 'Standup',
  calendarIds: { 'cal-1': true },
  start: '2026-09-24T12:00:00',
  timeZone: 'Europe/Berlin',
  utcStart: '2026-09-24T10:00:00Z',
  utcEnd: '2026-09-24T10:30:00Z',
  duration: 'PT30M',
  alerts: { a1: { trigger: { '@type': 'OffsetTrigger', offset: '-PT15M' }, action: 'display' } },
};
const upcomingKey = `ev1:a1:${new Date('2026-09-24T09:45:00Z').getTime()}`;

function reminder(identifier: string, key: string) {
  return { identifier, content: { data: { tag: TAG, key, delivery: 'calendar-reminders-involved' } } };
}

let mod: typeof import('../calendar-notifications');
let N: typeof import('expo-notifications');
let bus: typeof import('../state-change-bus');
let accounts: typeof import('../../stores/account-store').useAccountStore;

function signIn(...ids: string[]) {
  accounts.setState({ accounts: ids.map((id) => ({ id })) as ReturnType<typeof accounts.getState>['accounts'] });
}

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW });
  vi.resetModules();
  vi.clearAllMocks();
  h.pending = [];
  h.permission = { granted: true, canAskAgain: true };
  h.auth = { hasRestoredSession: true, isAuthenticated: true, session: null, activeAccountId: 'app-1' };
  h.lastResponse = null;
  h.responseListener = null;
  h.settings = { hydrated: true, calendarNotificationsEnabled: true, enableCalendarTasks: false };
  h.calendar.calendars = [{ id: 'cal-1', name: 'Personal' }];
  h.calendar.events = [];
  h.calendar.tasks = [];
  h.calendar.loadedRange = null;
  h.client = Object.assign(h.client, { isConnected: true, accountId: 'acc-1', username: undefined, serverUrl: undefined });
  h.calendarListener = null;
  h.onDevice = null;
  h.reminderListener = null;
  h.legacyChannel = null;
  h.exact = null;
  h.withoutContent.clear();
  h.policyListener = null;
  h.loadEventsInRange.mockResolvedValue([upcoming]);
  await AsyncStorage.clear();
  mod = await import('../calendar-notifications');
  N = await import('expo-notifications');
  bus = await import('../state-change-bus');
  accounts = (await import('../../stores/account-store')).useAccountStore;
  signIn('app-1');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('calendar reminders (B17)', () => {
  it('schedules from an upcoming window of its own, whatever month the calendar shows', async () => {
    // The calendar shows another month: nothing upcoming is in the store.
    h.calendar.events = [{ id: 'old', start: '2026-03-02T09:00:00' }];

    await mod.rescheduleCalendarNotifications();

    expect(h.loadEventsInRange).toHaveBeenCalledTimes(1);
    const [calendars, ids, after, before] = h.loadEventsInRange.mock.calls[0];
    expect(calendars).toBe(h.calendar.calendars);
    expect(ids).toEqual(['cal-1']);
    expect(new Date(after).getTime()).toBeLessThanOrEqual(NOW);
    expect(new Date(before).getTime()).toBeGreaterThanOrEqual(NOW + 7 * 24 * 3600_000);
    expect(N.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    const request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.data).toMatchObject({ tag: TAG, key: upcomingKey });
  });

  it('cancels only its own reminders that are no longer wanted', async () => {
    h.pending = [
      reminder('keep', upcomingKey),
      reminder('stale', 'gone:a1:1'),
      { identifier: 'other', content: { data: { kind: 'something-else' } } },
    ];

    await mod.rescheduleCalendarNotifications();

    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledTimes(1);
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('stale');
    // Already pending: not scheduled twice.
    expect(N.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  it('words reminders in the app language and rewords them after a switch', async () => {
    const { useLocaleStore } = await import('../../stores/locale-store');
    await mod.rescheduleCalendarNotifications();

    let request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.body).toBe('Starts in 15 minutes');
    expect(request.content.data).toMatchObject({ key: upcomingKey, locale: 'en' });
    expect(vi.mocked(N.setNotificationChannelAsync).mock.calls[0][1]).toMatchObject({ name: 'Calendar reminders' });

    // Pending in English; the app is now in German.
    h.pending = [{ identifier: 'en-1', content: { data: { tag: TAG, key: upcomingKey, locale: 'en' } } }];
    vi.mocked(N.scheduleNotificationAsync).mockClear();
    useLocaleStore.setState({ locale: 'de' });
    await mod.rescheduleCalendarNotifications();

    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('en-1');
    request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.data).toMatchObject({ key: upcomingKey, locale: 'de' });
    // The channel is renamed too.
    expect(N.setNotificationChannelAsync).toHaveBeenCalledTimes(2);
  });

  it('keeps the scheduled reminders when the upcoming events cannot be loaded', async () => {
    h.pending = [reminder('keep', upcomingKey)];
    h.loadEventsInRange.mockRejectedValue(new Error('offline'));

    await mod.rescheduleCalendarNotifications();
    h.client.isConnected = false;
    await mod.rescheduleCalendarNotifications();

    expect(N.cancelScheduledNotificationAsync).not.toHaveBeenCalled();
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(1);
  });

  it('cancels its reminders after sign-out or when switched off', async () => {
    h.pending = [
      reminder('r1', upcomingKey),
      { identifier: 'other', content: { data: {} } },
    ];
    h.auth = { hasRestoredSession: true, isAuthenticated: false, session: null, activeAccountId: null };
    signIn();

    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledTimes(1);
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('r1');

    vi.mocked(N.cancelScheduledNotificationAsync).mockClear();
    h.auth = { hasRestoredSession: true, isAuthenticated: true, session: null, activeAccountId: 'app-1' };
    signIn('app-1');
    h.settings.calendarNotificationsEnabled = false;
    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('r1');
    expect(h.loadEventsInRange).not.toHaveBeenCalled();
  });

  it('asks for permission only once the calendar allows it', async () => {
    h.permission = { granted: false, canAskAgain: true };

    await mod.rescheduleCalendarNotifications();
    expect(N.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(N.scheduleNotificationAsync).not.toHaveBeenCalled();

    mod.startCalendarNotificationSync({ askPermission: true });
    await mod.rescheduleCalendarNotifications();
    expect(N.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(N.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
  });

  it('shows its reminders in the foreground and leaves other notifications alone', async () => {
    mod.startCalendarNotificationSync();

    expect(N.setNotificationHandler).toHaveBeenCalledTimes(1);
    const handler = vi.mocked(N.setNotificationHandler).mock.calls[0][0]!;
    const ours = await handler.handleNotification({
      request: { content: { data: { tag: TAG, key: upcomingKey } } },
    } as never);
    const other = await handler.handleNotification({
      request: { content: { data: {} } },
    } as never);
    expect(ours).toMatchObject({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true });
    expect(other).toMatchObject({ shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false });
  });

  it('runs at launch and after calendar changes on the server, not when the view moves', async () => {
    mod.startCalendarNotificationSync();
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(1);

    bus.dispatchStateChange({ '@type': 'StateChange', changed: { 'acc-1': { CalendarEvent: 's2' } } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(2);

    // Navigating the calendar loads another window: no reminder changes.
    const prev = { events: [], tasks: h.calendar.tasks, loadedRange: { after: 'a', before: 'b' } };
    h.calendarListener!({ ...prev, events: [{}], loadedRange: { after: 'c', before: 'd' } }, prev);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(2);

    // One that shows an event with a reminder months ahead does.
    const far = { id: 'far', start: '2026-12-20T10:00:00', utcStart: '2026-12-20T10:00:00Z', alerts: { a1: { trigger: { '@type': 'OffsetTrigger', offset: '-P10W' } } } };
    h.calendarListener!({ ...prev, events: [far], loadedRange: { after: 'c', before: 'd' } }, prev);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(3);

    // An edit in the same window does.
    h.calendarListener!({ ...prev, events: [{}], loadedRange: { after: 'a', before: 'b' } }, prev);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(4);
  });
});

describe('reminders of events synced to the device (#34)', () => {
  const task = {
    id: 'task-1',
    '@type': 'Task',
    title: 'Pay rent',
    calendarIds: { 'cal-1': true },
    alerts: { a1: { trigger: { '@type': 'AbsoluteTrigger', when: '2026-09-24T09:30:00Z' }, action: 'display' } },
  };

  it("leaves synced events to the device's calendar app; tasks keep their reminders", async () => {
    const reminders = await import('../../device-sync/app/reminders');
    h.calendar.tasks = [task];
    h.onDevice = (event) => event.id === 'ev1';

    await mod.rescheduleCalendarNotifications();

    expect(reminders.remindedOnDevice).toHaveBeenCalledWith('app-1', 'acc-1');
    expect(N.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    const request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.data).toMatchObject({ kind: 'task', eventId: 'task-1' });
  });

  it("keeps the reminders the device's calendar app can't hold", async () => {
    const fromEnd = { trigger: { '@type': 'OffsetTrigger', offset: '-PT5M', relativeTo: 'end' }, action: 'display' };
    h.loadEventsInRange.mockResolvedValue([{ ...upcoming, alerts: { ...upcoming.alerts, a2: fromEnd } }]);
    h.onDevice = () => true;

    await mod.rescheduleCalendarNotifications();

    const scheduled = vi.mocked(N.scheduleNotificationAsync).mock.calls.map(([request]) => request.content.data);
    expect(scheduled).toEqual([expect.objectContaining({ key: `ev1:a2:${new Date('2026-09-24T10:25:00Z').getTime()}` })]);
  });

  it('cancels the reminders the calendar app took over', async () => {
    h.pending = [reminder('ours', upcomingKey)];
    h.onDevice = () => true;

    await mod.rescheduleCalendarNotifications();

    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('ours');
    expect(N.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  it('reschedules when who reminds, or what syncs, changes', async () => {
    mod.startCalendarNotificationSync();
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(1);

    h.reminderListener!();
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(2);
  });
});

describe('task reminders while the tasks are not loaded', () => {
  const task = {
    id: 'task-1',
    '@type': 'Task',
    title: 'Pay rent',
    calendarIds: { 'cal-1': true },
    alerts: { a1: { trigger: { '@type': 'AbsoluteTrigger', when: '2026-09-24T09:30:00Z' }, action: 'display' } },
  };
  const cancelled = () => vi.mocked(N.cancelScheduledNotificationAsync).mock.calls.length;

  beforeEach(async () => {
    h.settings.enableCalendarTasks = true;
    h.loadEventsInRange.mockResolvedValue([]);
    h.calendar.fetchTasks.mockImplementation(async () => { h.calendar.tasks = [task]; return undefined; });
    await mod.rescheduleCalendarNotifications();
    const [request] = vi.mocked(N.scheduleNotificationAsync).mock.calls[0];
    h.pending = [{ identifier: 'rent', content: { data: request.content.data! } }];
  });

  afterEach(() => {
    h.calendar.fetchTasks.mockImplementation(async () => undefined);
  });

  it('keeps them when the scan fails, and scans again', async () => {
    // Signed out and in again in one run: the store is empty.
    h.generation += 1;
    h.calendar.tasks = [];
    h.calendar.fetchTasks.mockClear();
    h.calendar.fetchTasks.mockImplementation(async () => undefined);
    await mod.rescheduleCalendarNotifications();
    await mod.rescheduleCalendarNotifications();
    expect(h.calendar.fetchTasks).toHaveBeenCalledTimes(2);
    expect(cancelled()).toBe(0);

    // The scan works, and the task is gone.
    h.calendar.fetchTasks.mockImplementation(async () => { h.calendar.tasks = []; return undefined; });
    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('rent');
  });
});

describe('reminders long before their event', () => {
  const DAY = 24 * 3600_000;
  /** An event `days` ahead at 10:00 UTC with a reminder `offset` before it. */
  const ahead = (days: number, offset: string) => {
    const utcStart = new Date(Date.parse('2026-09-24T10:00:00Z') + days * DAY).toISOString();
    return {
      ...upcoming, timeZone: 'Etc/UTC', start: utcStart.slice(0, 19), utcStart, utcEnd: utcStart,
      alerts: { a1: { trigger: { '@type': 'OffsetTrigger', offset }, action: 'display' } },
    };
  };
  // As a server: the events that start in the asked-for window.
  function serve(...events: (Record<string, unknown> & { utcStart: string })[]) {
    h.loadEventsInRange.mockImplementation(async (_c: unknown, _i: unknown, after: string, before: string) =>
      events.filter((e) => e.utcStart >= after && e.utcStart < before));
  }
  const dates = () => vi.mocked(N.scheduleNotificationAsync).mock.calls
    .map(([request]) => (request.trigger as unknown as { date: Date }).date.toISOString());

  it.each([
    [15, '-P2W', '2026-09-25T10:00:00.000Z'],
    [20, '-P2W', '2026-09-30T10:00:00.000Z'],
    [31, '-P30D', '2026-09-25T10:00:00.000Z'],
  ])('sets one for an event %i days ahead with %s', async (days, offset, due) => {
    serve(ahead(days, offset));
    await mod.rescheduleCalendarNotifications();
    expect(dates()).toEqual([due]);
  });

  // The clocks go back on 25 October 2026 in Berlin, on 1 November in New York.
  it.each([
    ['Europe/Berlin', '2026-10-26T09:00:00Z', '-P30D', '2026-09-26T08:00:00.000Z'],
    ['America/New_York', '2026-11-02T15:00:00Z', '-P5W', '2026-09-28T14:00:00.000Z'],
  ])('keeps the time of day across a clock change in %s', async (timeZone, utcStart, offset, due) => {
    serve({ ...ahead(0, offset), timeZone, utcStart, utcEnd: utcStart });
    await mod.rescheduleCalendarNotifications();
    expect(dates()).toEqual([due]);
  });

  it('sets one months before an event once the calendar showed it', async () => {
    const far = ahead(80, '-P10W');
    serve(far);
    h.calendar.events = [far];
    await mod.rescheduleCalendarNotifications();
    // Due in 10 days: not among the pending ones yet.
    expect(N.scheduleNotificationAsync).not.toHaveBeenCalled();

    // The calendar shows another month by then.
    h.calendar.events = [];
    vi.setSystemTime(NOW + 5 * DAY);
    await mod.rescheduleCalendarNotifications();
    expect(dates()).toEqual(['2026-10-04T10:00:00.000Z']);
  });

  it('reaches as far as the default reminders of the calendars', async () => {
    h.calendar.calendars = [{
      id: 'cal-1', name: 'Personal',
      defaultAlertsWithTime: { d1: { trigger: { '@type': 'OffsetTrigger', offset: '-P8W' }, action: 'display' } },
    }] as unknown as typeof h.calendar.calendars;
    serve({ ...ahead(58, '-P8W'), alerts: undefined, useDefaultAlerts: true } as never);
    await mod.rescheduleCalendarNotifications();
    expect(dates()).toEqual(['2026-09-26T10:00:00.000Z']);
  });
});

describe('reminders of several accounts', () => {
  const at = (id: string, utcStart: string) => ({ ...upcoming, id, utcStart });
  const many = (prefix: string, count: number, firstMs: number) => Array.from({ length: count }, (_, i) =>
    at(`${prefix}${i}`, new Date(firstMs + i * 60_000).toISOString()));
  const HOUR = 3600_000;

  // The phone's pending notifications, as the calls change them.
  function trackPending() {
    vi.mocked(N.scheduleNotificationAsync).mockImplementation(async (request) => {
      const { login, key } = { login: request.content.data!.appAccountId, key: request.content.data!.key };
      h.pending = [...h.pending, { identifier: `${login}/${key}`, content: { data: request.content.data! } }];
      return `${login}/${key}`;
    });
    vi.mocked(N.cancelScheduledNotificationAsync).mockImplementation(async (id) => {
      h.pending = h.pending.filter((r) => r.identifier !== id);
    });
  }
  const pendingEvents = () => h.pending.map((r) => `${r.content.data.appAccountId}:${r.content.data.eventId}`).sort();

  async function openAccount(login: string, events: unknown[]) {
    h.auth.activeAccountId = login;
    h.loadEventsInRange.mockResolvedValue(events);
    await mod.rescheduleCalendarNotifications();
  }

  beforeEach(() => {
    trackPending();
    signIn('app-1', 'app-2');
  });

  afterEach(() => {
    vi.mocked(N.scheduleNotificationAsync).mockImplementation(async () => 'id');
    vi.mocked(N.cancelScheduledNotificationAsync).mockImplementation(async () => undefined);
  });

  it('keeps the reminders of the account left on a switch', async () => {
    await openAccount('app-1', [at('a', '2026-09-24T10:00:00Z')]);
    // The same event id in the other account is another event.
    await openAccount('app-2', [at('a', '2026-09-24T10:00:00Z'), at('b', '2026-09-25T10:00:00Z')]);
    expect(pendingEvents()).toEqual(['app-1:a', 'app-2:a', 'app-2:b']);
  });

  it('removes the reminders of an account that was signed out, and only those', async () => {
    mod.startCalendarNotificationSync();
    await openAccount('app-1', [at('a', '2026-09-24T10:00:00Z')]);
    await openAccount('app-2', [at('b', '2026-09-24T10:00:00Z')]);

    signIn('app-2');
    await vi.advanceTimersByTimeAsync(0);
    expect(pendingEvents()).toEqual(['app-2:b']);

    // Signed in again: nothing of before comes back by itself.
    signIn('app-1', 'app-2');
    await mod.rescheduleCalendarNotifications();
    expect(pendingEvents()).toEqual(['app-2:b']);
  });

  it('gives the pending notifications to the next ones due over all accounts', async () => {
    // 40 later ones in the first account, 40 earlier ones in the second.
    await openAccount('app-1', many('a', 40, NOW + 48 * HOUR));
    await openAccount('app-2', many('b', 40, NOW + 24 * HOUR));
    expect(h.pending).toHaveLength(48);
    expect(pendingEvents().filter((id) => id.startsWith('app-2'))).toHaveLength(40);
    expect(pendingEvents().filter((id) => id.startsWith('app-1')).sort())
      .toEqual(Array.from({ length: 8 }, (_, i) => `app-1:a${i}`));

    // Once those fired, the first account's others follow without opening it.
    vi.setSystemTime(NOW + 26 * HOUR);
    h.pending = h.pending.filter((r) => String(r.content.data.eventId).startsWith('a'));
    await openAccount('app-2', []);
    expect(pendingEvents()).toHaveLength(40);
  });

  it('reminds once of an event two accounts of a server see', async () => {
    const own = at('a', '2026-09-24T10:00:00Z');
    const shared = { ...own, id: 'acc-1:a', originalId: 'a', accountId: 'acc-1', isShared: true };
    const onServer = (second: string) => accounts.setState({
      accounts: [{ id: 'app-1', serverUrl: 'https://mail.example' }, { id: 'app-2', serverUrl: second }] as ReturnType<typeof accounts.getState>['accounts'],
    });
    onServer('https://mail.example/');
    await openAccount('app-2', [shared]);
    expect(pendingEvents()).toEqual(['app-2:acc-1:a']);
    await openAccount('app-1', [own]);
    expect(pendingEvents()).toEqual(['app-1:a']);

    // The same ids on another server are another event.
    onServer('https://other.example');
    await openAccount('app-1', [own]);
    expect(pendingEvents()).toEqual(['app-1:a', 'app-2:acc-1:a']);
  });

  describe('after an update from a version that kept no plan', () => {
    /** Leaves only what the phone has pending, as the first start after the update finds it. */
    const updated = () => AsyncStorage.clear();

    it('counts the pending reminders of an account not opened yet among the next ones due', async () => {
      await openAccount('app-1', many('a', 48, NOW + 48 * HOUR));
      await updated();
      await openAccount('app-2', many('b', 40, NOW + 24 * HOUR));
      expect(h.pending).toHaveLength(48);
      expect(pendingEvents().filter((id) => id.startsWith('app-2'))).toHaveLength(40);

      // They come back in turn, and once each.
      vi.setSystemTime(NOW + 26 * HOUR);
      h.pending = h.pending.filter((r) => String(r.content.data.eventId).startsWith('a'));
      await openAccount('app-2', []);
      expect(new Set(pendingEvents()).size).toBe(48);
      expect(h.pending).toHaveLength(48);
    });

    it('keeps them once each, and through Do not disturb', async () => {
      await openAccount('app-1', [at('a', '2026-09-24T10:00:00Z')]);
      h.pending = [...h.pending, { ...h.pending[0], identifier: 'twice' }];
      await updated();
      h.client.isConnected = false;
      await mod.rescheduleCalendarNotifications();
      expect(pendingEvents()).toEqual(['app-1:a']);

      Object.assign(h.settings, { doNotDisturb: true });
      await mod.rescheduleCalendarNotifications();
      expect(h.pending).toEqual([]);
      Object.assign(h.settings, { doNotDisturb: false });
      await mod.rescheduleCalendarNotifications();
      expect(pendingEvents()).toEqual(['app-1:a']);
    });
  });

  it('brings them all back after Do not disturb', async () => {
    await openAccount('app-1', [at('a', '2026-09-24T10:00:00Z')]);
    await openAccount('app-2', [at('b', '2026-09-24T10:00:00Z')]);
    Object.assign(h.settings, { doNotDisturb: true });
    await mod.rescheduleCalendarNotifications();
    expect(h.pending).toEqual([]);
    Object.assign(h.settings, { doNotDisturb: false });
    await mod.rescheduleCalendarNotifications();
    expect(pendingEvents()).toEqual(['app-1:a', 'app-2:b']);
  });

  it('takes no events for an account the client no longer serves', async () => {
    await openAccount('app-1', [at('a', '2026-09-24T10:00:00Z')]);
    // A switch is under way: the client serves the next login already.
    Object.assign(h.client, { username: 'bob', serverUrl: 'https://other.example' });
    await openAccount('app-1', [at('b', '2026-09-24T10:00:00Z')]);
    expect(pendingEvents()).toEqual(['app-1:a']);
  });
});

describe('reminders under the rule for notifications without content', () => {
  const scheduled = () => vi.mocked(N.scheduleNotificationAsync).mock.calls.map(([request]) => request.content);
  const event = { ...upcoming, locations: { l1: { name: 'Room 4' } }, description: 'Bring the numbers' };

  beforeEach(() => h.loadEventsInRange.mockResolvedValue([event]));

  it('name nothing of the event and still open it', async () => {
    h.withoutContent.add('app-1');
    await mod.rescheduleCalendarNotifications();

    const [content] = scheduled();
    expect(content).toMatchObject({ title: 'Reminder', body: 'Starts in 15 minutes' });
    expect(JSON.stringify(content)).not.toMatch(/Standup|Room 4|numbers/);
    expect(mod.reminderTargetOf({ content } as never)).toMatchObject({ kind: 'event', eventId: 'ev1', appAccountId: 'app-1' });
  });

  it('are planned again when the rule is learned or changes', async () => {
    mod.startCalendarNotificationSync();
    await vi.advanceTimersByTimeAsync(1500);
    expect(scheduled()[0].title).toBe('Standup');
    h.pending = [{ identifier: 'named', content: { data: scheduled()[0].data! } }];

    const policy = (on: boolean) => ({ byAccount: { 'app-1': { policy: { organisation: { devices: { pushWithoutContent: on } } } } } });
    h.withoutContent.add('app-1');
    h.policyListener!(policy(true), { byAccount: {} });
    await vi.advanceTimersByTimeAsync(1500);
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('named');
    expect(scheduled()[1].title).toBe('Reminder');
    h.pending = [{ identifier: 'plain', content: { data: scheduled()[1].data! } }];

    // The same policy fetched again changes nothing.
    h.policyListener!(policy(true), policy(true));
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.loadEventsInRange).toHaveBeenCalledTimes(2);

    h.withoutContent.clear();
    h.policyListener!(policy(false), policy(true));
    await vi.advanceTimersByTimeAsync(1500);
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('plain');
    expect(scheduled()[2].title).toBe('Standup');
  });

  it('follow the rule of their own login, by the session it was last read with', async () => {
    const { pushWithoutContentFor } = await import('../push-notifications');
    signIn('app-1', 'app-2');
    const accounts = { 'acc-1': { name: 'ada@example.com', isPersonal: true }, g: { name: 'board@example.com', isPersonal: false } };
    h.client.currentSession = { username: 'ada@example.com', accounts };
    h.withoutContent.add('app-1');
    await mod.rescheduleCalendarNotifications();

    h.client.currentSession = undefined;
    h.auth.activeAccountId = 'app-2';
    h.loadEventsInRange.mockResolvedValue([{ ...event, id: 'ev2', title: 'Lunch' }]);
    vi.mocked(N.scheduleNotificationAsync).mockClear();
    await mod.rescheduleCalendarNotifications();
    expect(scheduled().map(({ title }) => title).sort()).toEqual(['Lunch', 'Reminder']);
    expect(pushWithoutContentFor).toHaveBeenLastCalledWith('app-2', undefined, 'acc-1', undefined);
    expect(pushWithoutContentFor).toHaveBeenCalledWith('app-1', accounts, 'acc-1', 'ada@example.com');
  });
});

describe('tapping a calendar reminder', () => {
  const DEFAULT = 'expo.modules.notifications.actions.DEFAULT';
  function response(identifier: string, data: Record<string, unknown>, action = DEFAULT) {
    return { actionIdentifier: action, notification: { request: { identifier, content: { data } } } };
  }

  it('schedules each reminder with what a tap needs to find the event again', async () => {
    h.loadEventsInRange.mockResolvedValue([
      { ...upcoming, id: 'acc-2:ev1:2026-09-24T10:00:00Z', originalId: 'ev1', accountId: 'acc-2', recurrenceId: '2026-09-24T10:00:00Z' },
    ]);

    await mod.rescheduleCalendarNotifications();

    const request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.data).toEqual({
      tag: TAG,
      key: expect.any(String),
      locale: 'en',
      delivery: 'calendar-reminders-involved',
      eventId: 'acc-2:ev1:2026-09-24T10:00:00Z',
      kind: 'event',
      serverId: 'ev1',
      accountId: 'acc-2',
      recurrenceId: '2026-09-24T10:00:00Z',
      startMs: new Date('2026-09-24T10:00:00Z').getTime(),
      appAccountId: 'app-1',
    });
  });

  it('opens the reminder that launched the app, once', async () => {
    const data = { tag: TAG, key: upcomingKey, eventId: 'ev1', kind: 'event', serverId: 'ev1', startMs: 5, appAccountId: 'app-1' };
    h.lastResponse = response('n1', data);
    const open = vi.fn();

    mod.startCalendarReminderTapHandling(open);
    await vi.advanceTimersByTimeAsync(0);
    // Some platforms report the launching tap to the listener as well.
    h.responseListener!(response('n1', data));

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({
      kind: 'event', eventId: 'ev1', serverId: 'ev1', startMs: 5, appAccountId: 'app-1',
      accountId: undefined, recurrenceId: undefined,
    });
    expect(N.clearLastNotificationResponseAsync).toHaveBeenCalled();
  });

  it('opens tapped reminders while running and ignores every other notification', async () => {
    const open = vi.fn();
    const stop = mod.startCalendarReminderTapHandling(open);
    await vi.advanceTimersByTimeAsync(0);

    h.responseListener!(response('mail', { emailId: 'e1', threadId: 't1' }));
    h.responseListener!(response('dismissed', { tag: TAG, key: 'k', eventId: 'ev2' }, 'expo.modules.notifications.actions.DISMISS'));
    h.responseListener!(response('task', { tag: TAG, key: 'k2', eventId: 't1', kind: 'task' }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'task', eventId: 't1' });

    stop();
    h.responseListener!(response('later', { tag: TAG, key: 'k3', eventId: 'ev3' }));
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('the Involved sound on calendar reminders', () => {
  it('schedules reminders on a channel of its own that plays the Involved sound', async () => {
    await mod.rescheduleCalendarNotifications();
    expect(N.setNotificationChannelAsync).toHaveBeenCalledWith('calendar-reminders-involved', expect.objectContaining({
      sound: 'involved_notification.mp3',
    }));
    const request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.trigger).toMatchObject({ channelId: 'calendar-reminders-involved' });
    expect(request.content.sound).toBe('involved_notification.mp3');
  });

  it('leaves the channel of earlier versions alone', async () => {
    h.legacyChannel = { id: 'calendar-reminders', importance: 6 };
    await mod.rescheduleCalendarNotifications();
    const ids = vi.mocked(N.setNotificationChannelAsync).mock.calls.map((call) => call[0]);
    expect(ids).toEqual(['calendar-reminders-involved']);
    expect(N.deleteNotificationChannelAsync).not.toHaveBeenCalled();
    expect(vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0].trigger).toMatchObject({ channelId: 'calendar-reminders-involved' });
  });

  it('keeps reminders off for someone who switched the old channel off', async () => {
    h.legacyChannel = { id: 'calendar-reminders', importance: 2 };
    await mod.rescheduleCalendarNotifications();
    expect(N.setNotificationChannelAsync).not.toHaveBeenCalled();
    expect(vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0].trigger).toMatchObject({ channelId: 'calendar-reminders' });
  });

  it('schedules again a reminder pending from before, so it plays the new sound', async () => {
    h.pending = [{ identifier: 'old', content: { data: { tag: TAG, key: upcomingKey, locale: 'en' } } }];
    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('old');
    const request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.data).toMatchObject({ key: upcomingKey, delivery: 'calendar-reminders-involved' });

    // Once moved, it stays.
    h.pending = [{ identifier: 'new', content: { data: request.content.data as Record<string, unknown> } }];
    vi.mocked(N.scheduleNotificationAsync).mockClear();
    vi.mocked(N.cancelScheduledNotificationAsync).mockClear();
    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).not.toHaveBeenCalled();
    expect(N.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  it('ships the sound for Android, kept from the resource shrinker, and for iOS', () => {
    const root = path.resolve(__dirname, '../../..');
    expect(fs.existsSync(path.join(root, 'android/app/src/main/res/raw/involved_notification.mp3'))).toBe(true);
    expect(fs.readFileSync(path.join(root, 'android/app/src/main/res/raw/keep.xml'), 'utf8')).toContain('@raw/involved_notification');
    expect(fs.existsSync(path.join(root, 'assets/sounds/involved_notification.wav'))).toBe(true);
    expect(fs.readFileSync(path.join(root, 'app.config.js'), 'utf8')).toContain("sounds: ['./assets/sounds/involved_notification.wav']");
  });
});

describe('exact alarms on Android (#251)', () => {
  it('marks reminders scheduled while exact alarms are allowed', async () => {
    h.exact = true;
    await mod.rescheduleCalendarNotifications();
    const request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.data).toMatchObject({ key: upcomingKey, exact: true });
  });

  it('leaves the mark off while they are not', async () => {
    h.exact = false;
    await mod.rescheduleCalendarNotifications();
    const request = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(request.content.data).not.toHaveProperty('exact');
  });

  it('schedules again the inexact reminders once exact alarms are allowed', async () => {
    h.exact = false;
    await mod.rescheduleCalendarNotifications();
    const inexact = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    h.pending = [{ identifier: 'inexact', content: { data: inexact.content.data as Record<string, unknown> } }];

    // Still not allowed: the reminder stays as it is.
    vi.mocked(N.scheduleNotificationAsync).mockClear();
    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).not.toHaveBeenCalled();
    expect(N.scheduleNotificationAsync).not.toHaveBeenCalled();

    // Allowed now: it is set again, this time exact.
    h.exact = true;
    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).toHaveBeenCalledWith('inexact');
    const exact = vi.mocked(N.scheduleNotificationAsync).mock.calls[0][0];
    expect(exact.content.data).toMatchObject({ key: upcomingKey, exact: true });

    // And stays.
    h.pending = [{ identifier: 'exact', content: { data: exact.content.data as Record<string, unknown> } }];
    vi.mocked(N.scheduleNotificationAsync).mockClear();
    vi.mocked(N.cancelScheduledNotificationAsync).mockClear();
    await mod.rescheduleCalendarNotifications();
    expect(N.cancelScheduledNotificationAsync).not.toHaveBeenCalled();
    expect(N.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  it('asks for exact alarms in both Android editions and offers the settings page', () => {
    const root = path.resolve(__dirname, '../../..');
    const main = fs.readFileSync(path.join(root, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
    const github = fs.readFileSync(path.join(root, 'android/app/src/github/AndroidManifest.xml'), 'utf8');
    expect(main).toContain('android.permission.SCHEDULE_EXACT_ALARM');
    expect(github).toContain('android.permission.USE_EXACT_ALARM');
    const settings = fs.readFileSync(path.join(root, 'src/components/settings/NotificationSettings.tsx'), 'utf8');
    expect(settings).toMatch(/calEnabled && <ExactAlarmHint \/>/);
    const hint = fs.readFileSync(path.join(root, 'src/components/settings/ExactAlarmHint.tsx'), 'utf8');
    expect(hint).toMatch(/allowed !== false/);
    expect(hint).toContain('openExactAlarmSettings');
  });
});
