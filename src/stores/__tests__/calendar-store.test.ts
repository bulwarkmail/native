import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../api/calendar', () => ({
  getCalendars: vi.fn(),
  queryEvents: vi.fn(),
  getEvents: vi.fn(),
  getEventIdentities: vi.fn(),
  scanCalendarObjects: vi.fn(),
  isCalendarAccessDenied: vi.fn(() => false),
  noteCalendarAccessError: vi.fn(() => false),
  resetCalendarAccessDenied: vi.fn(),
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  updateEventInSteps: vi.fn(),
  misreadsAllDayOverrides: vi.fn(() => false),
  deleteEvents: vi.fn(),
  batchCreateEvents: vi.fn(),
  setDefaultCalendar: vi.fn(),
  rsvpEvent: vi.fn(),
  supportsSyntheticCalendarIds: vi.fn(async () => false),
  queryExpandedEvents: vi.fn(),
  hydrateExpandedOccurrences: vi.fn(async (events: unknown[]) => events),
  resetSyntheticIdSupport: vi.fn(),
  resetTimeZoneChecks: vi.fn(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    isConnected: true,
  },
}));

import * as calendarApi from '../../api/calendar';
import { jmapClient } from '../../api/jmap-client';
import { JMAPMethodError } from '../../api/jmap-result';
import { getEventStartDate } from '../../lib/calendar-utils';
import { useSettingsStore } from '../settings-store';
import {
  useCalendarStore,
  selectVisibleCalendars,
  selectVisibleEvents,
  ImportRefusedError,
  CalendarAccountChangedError,
  loadEventsInRange,
  prepareImportedEvent,
} from '../calendar-store';

const mockGetCalendars = calendarApi.getCalendars as ReturnType<typeof vi.fn>;
const mockQueryEvents = calendarApi.queryEvents as ReturnType<typeof vi.fn>;
const mockGetEvents = calendarApi.getEvents as ReturnType<typeof vi.fn>;
const mockGetIdentities = calendarApi.getEventIdentities as ReturnType<typeof vi.fn>;
const mockCreateEvent = calendarApi.createEvent as ReturnType<typeof vi.fn>;
const mockUpdateEvent = calendarApi.updateEvent as ReturnType<typeof vi.fn>;
const mockUpdateEventInSteps = calendarApi.updateEventInSteps as ReturnType<typeof vi.fn>;
const mockMisreadsAllDayOverrides = calendarApi.misreadsAllDayOverrides as ReturnType<typeof vi.fn>;
const mockDeleteEvents = calendarApi.deleteEvents as ReturnType<typeof vi.fn>;
const mockSetDefaultCalendar = calendarApi.setDefaultCalendar as ReturnType<typeof vi.fn>;
const mockScan = calendarApi.scanCalendarObjects as ReturnType<typeof vi.fn>;
const mockRsvpEvent = calendarApi.rsvpEvent as ReturnType<typeof vi.fn>;
const mockSupportsSynthetic = calendarApi.supportsSyntheticCalendarIds as ReturnType<typeof vi.fn>;
const mockQueryExpanded = calendarApi.queryExpandedEvents as ReturnType<typeof vi.fn>;
const mockHydrate = calendarApi.hydrateExpandedOccurrences as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mockScan.mockResolvedValue([]);
  mockGetIdentities.mockResolvedValue([]);
  useCalendarStore.setState({
    calendars: [],
    events: [],
    tasks: [],
    taskOnlyCalendarIds: [],
    hiddenCalendarIds: [],
    loadedRange: null,
    loading: false,
    error: null,
    hydrated: false,
  });
});

describe('calendar-store', () => {
  describe('fetchCalendars', () => {
    it('should load calendars', async () => {
      const calendars = [{ id: 'cal-1', name: 'Personal', color: '#3b82f6' }];
      mockGetCalendars.mockResolvedValue(calendars);

      await useCalendarStore.getState().fetchCalendars();

      expect(useCalendarStore.getState().calendars).toEqual(calendars);
    });

    it('keeps the calendars of a shared account that did not answer, and drops those no longer shared', async () => {
      const own = { id: 'cal-1', name: 'Personal' };
      const team = { id: 'team:c1', originalId: 'c1', accountId: 'team', isShared: true, name: 'Team' };
      const old = { id: 'old:c1', originalId: 'c1', accountId: 'old', isShared: true, name: 'Old' };
      useCalendarStore.setState({ calendars: [own, team, old] as never });
      mockGetCalendars.mockImplementationOnce(async (onAccountFailed: (accountId: string) => void) => {
        onAccountFailed('team');
        return [own];
      });

      await useCalendarStore.getState().fetchCalendars();

      expect(useCalendarStore.getState().calendars.map((c) => c.id).sort()).toEqual(['cal-1', 'team:c1']);
    });

    it('should set error on failure', async () => {
      mockGetCalendars.mockRejectedValue(new Error('Timeout'));

      await useCalendarStore.getState().fetchCalendars();

      expect(useCalendarStore.getState().error).toBe('Timeout');
    });
  });

  describe('fetchEvents', () => {
    it('should query, fetch, and store events with loaded range', async () => {
      mockQueryEvents.mockResolvedValue(['ev1']);
      const events = [{ id: 'ev1', title: 'Meeting', start: '2026-03-15T10:00:00' }];
      mockGetEvents.mockResolvedValue(events);

      await useCalendarStore.getState().fetchEvents(
        ['cal-1'],
        '2026-03-01T00:00:00Z',
        '2026-03-31T23:59:59Z',
      );

      expect(useCalendarStore.getState().events).toEqual(events);
      expect(useCalendarStore.getState().loading).toBe(false);
      expect(useCalendarStore.getState().loadedRange).toEqual({
        after: '2026-03-01T00:00:00Z',
        before: '2026-03-31T23:59:59Z',
      });
    });

    it('should handle empty results', async () => {
      mockQueryEvents.mockResolvedValue([]);

      await useCalendarStore.getState().fetchEvents(['cal-1'], '2026-03-01', '2026-03-31');

      expect(useCalendarStore.getState().events).toEqual([]);
      expect(mockGetEvents).not.toHaveBeenCalled();
    });

    it('namespaces shared/group event ids by owning account and keeps the real id in originalId', async () => {
      // A shared calendar lives in another account; its event id ("ev1") can
      // collide with one of the user's own events, so the store must namespace
      // it. Mirrors webmail's mapServerEventToStoreEvent.
      useCalendarStore.setState({
        calendars: [
          { id: 'cal-1', name: 'Personal' } as any,
          { id: 'shared-cal', name: 'Team', accountId: 'acc-2', isShared: true } as any,
        ],
      });
      mockQueryEvents.mockImplementation(async (_ids: string[], _a: string, _b: string, accountId?: string) =>
        accountId === 'acc-2' ? ['ev1'] : [],
      );
      mockGetEvents.mockImplementation(async (_ids: string[], accountId?: string) =>
        accountId === 'acc-2'
          ? [{ id: 'ev1', title: 'Standup', start: '2026-03-15T10:00:00', calendarIds: { 'shared-cal': true } }]
          : [],
      );

      await useCalendarStore.getState().fetchEvents(['cal-1', 'shared-cal'], '2026-03-01', '2026-03-31');

      const stored = useCalendarStore.getState().events;
      expect(stored).toHaveLength(1);
      expect(stored[0].id).toBe('acc-2:ev1');
      expect(stored[0].originalId).toBe('ev1');
      expect(stored[0].accountId).toBe('acc-2');
    });

    it('keeps tasks (also CalDAV ones without @type) out of the event grid', async () => {
      mockQueryEvents.mockResolvedValue(['t1', 'e1', 't2']);
      mockGetEvents.mockResolvedValue([
        { id: 't1', '@type': 'Task', title: 'Buy milk', calendarIds: { 'cal-1': true } },
        { id: 'e1', '@type': 'Event', start: '2026-03-15T10:00:00', calendarIds: { 'cal-1': true } },
        { id: 't2', title: 'Thunderbird todo', due: '2026-03-16T00:00:00', start: '2026-03-15T10:00:00', calendarIds: { 'cal-1': true } },
      ]);

      await useCalendarStore.getState().fetchEvents(['cal-1'], '2026-03-01', '2026-03-31');

      expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['e1']);
    });
  });

  describe('loads a reset overtook (an account switch)', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    }

    it('keeps the previous account\'s tasks out of the next account\'s list', async () => {
      const scan = deferred<unknown[]>();
      mockScan.mockReturnValueOnce(scan.promise);
      mockGetEvents.mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, title: 'Old account task' })));
      const outgoing = useCalendarStore.getState().fetchTasks();

      useCalendarStore.getState().reset();
      // The next account's own load is not handed the one still under way.
      mockScan.mockResolvedValueOnce([]);
      await useCalendarStore.getState().fetchTasks();
      expect(mockScan).toHaveBeenCalledTimes(2);

      scan.resolve([{ id: 't-old', '@type': 'Task', calendarIds: { 'cal-1': true } }]);
      await outgoing;
      expect(useCalendarStore.getState().tasks).toEqual([]);
    });

    it('keeps the previous account\'s events and calendars out', async () => {
      const calendars = deferred<unknown[]>();
      mockGetCalendars.mockReturnValueOnce(calendars.promise);
      const ids = deferred<string[]>();
      mockQueryEvents.mockReturnValueOnce(ids.promise);
      mockGetEvents.mockResolvedValue([{ id: 'e-old', title: 'Old account event', start: '2026-03-20T15:00:00', calendarIds: { 'cal-1': true } }]);
      useCalendarStore.setState({ calendars: [{ id: 'cal-1' }] as never });
      const calendarLoad = useCalendarStore.getState().fetchCalendars();
      const eventLoad = useCalendarStore.getState().fetchEvents(['cal-1'], '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z');

      useCalendarStore.getState().reset();
      calendars.resolve([{ id: 'cal-1', name: 'Old account calendar' }]);
      ids.resolve(['e-old']);
      await Promise.all([calendarLoad, eventLoad]);

      const state = useCalendarStore.getState();
      expect(state.calendars).toEqual([]);
      expect(state.events).toEqual([]);
      expect(state.loadedRange).toBeNull();
      expect(state.error).toBeNull();
    });

    // The reminders and the widget read ranges with loadEventsInRange
    // directly, without a store generation of their own.
    it('hands no events read before the reset to a range read outside the store', async () => {
      // The reset comes while the account's events are being read. (The
      // test above leaves its answer unread: its load stops before asking.)
      mockQueryEvents.mockReset();
      mockQueryEvents.mockImplementationOnce(async () => {
        useCalendarStore.getState().reset();
        return ['e-old'];
      });
      mockGetEvents.mockResolvedValue([{ id: 'e-old', title: 'Old account event', start: '2026-03-20T15:00:00', calendarIds: { 'cal-1': true } }]);

      await expect(loadEventsInRange([{ id: 'cal-1' }] as never, ['cal-1'], '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z'))
        .rejects.toBeInstanceOf(CalendarAccountChangedError);
    });

    it('reads no further account after the reset', async () => {
      mockQueryEvents.mockReset();
      mockQueryEvents.mockImplementationOnce(async () => {
        useCalendarStore.getState().reset();
        return [];
      });
      const calendars = [
        { id: 'cal-1' },
        { id: 'acc-2:cal-9', originalId: 'cal-9', accountId: 'acc-2' },
      ];
      const read = loadEventsInRange(calendars as never, ['cal-1', 'acc-2:cal-9'], '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z');

      await expect(read).rejects.toBeInstanceOf(CalendarAccountChangedError);
      // The shared account would be read under the next login.
      expect(mockQueryEvents).toHaveBeenCalledTimes(1);
    });
  });

  describe('fetchTasks', () => {
    it('classifies calendars whose contents are all tasks as task lists (#28)', async () => {
      // VTODO-only CalDAV collections (Todoist imports, Thunderbird task
      // lists) must be flagged so the drawer can keep them out of the
      // calendar list. Mixed calendars, calendars with start-less Events,
      // and empty calendars all stay ordinary calendars. Tasks created by
      // external CalDAV clients may lack `@type` and are detected by their
      // task-only keys.
      useCalendarStore.setState({
        calendars: [
          { id: 'cal-tasks' }, { id: 'cal-mixed' }, { id: 'cal-startless' }, { id: 'cal-empty' },
        ] as any,
      });
      mockScan.mockResolvedValue([
        { id: 't1', '@type': 'Task', calendarIds: { 'cal-tasks': true } },
        { id: 't3', due: '2026-03-16T00:00:00', calendarIds: { 'cal-tasks': true } },
        { id: 'e1', '@type': 'Event', calendarIds: { 'cal-mixed': true } },
        { id: 't2', '@type': 'Task', calendarIds: { 'cal-mixed': true } },
        { id: 'startless', '@type': 'Event', calendarIds: { 'cal-startless': true } },
      ]);
      mockGetEvents.mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, title: id })));

      await useCalendarStore.getState().fetchTasks();

      expect(useCalendarStore.getState().taskOnlyCalendarIds).toEqual(['cal-tasks']);
      expect(mockGetEvents).toHaveBeenCalledWith(['t1', 't3', 't2'], undefined);
      expect(useCalendarStore.getState().tasks.map((t) => t.id)).toEqual(['t1', 't3', 't2']);
    });

    it('reads the tasks again after a load that was under way when one was created', async () => {
      const task = (id: string) => ({ id, '@type': 'Task', calendarIds: { 'cal-1': true } });
      let answer: (scanned: unknown[]) => void = () => {};
      mockScan.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      mockGetEvents.mockImplementation(async (ids: string[]) => ids.map(task));
      const load = useCalendarStore.getState().fetchTasks();

      mockCreateEvent.mockResolvedValueOnce(task('t2'));
      const created = useCalendarStore.getState().createTask({ title: 'New' }, 'cal-1');
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Listed before the task was made.
      mockScan.mockResolvedValueOnce([task('t1'), task('t2')]);
      answer([task('t1')]);
      await Promise.all([load, created]);

      expect(useCalendarStore.getState().tasks.map((t) => t.id)).toEqual(['t1', 't2']);
    });

    it('reclassifies task lists on rescan instead of accumulating stale ids', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-old' }] as any,
        taskOnlyCalendarIds: ['cal-old'],
      });
      mockScan.mockResolvedValue([
        { id: 'e1', '@type': 'Event', calendarIds: { 'cal-old': true } },
      ]);

      await useCalendarStore.getState().fetchTasks();

      expect(useCalendarStore.getState().taskOnlyCalendarIds).toEqual([]);
      expect(useCalendarStore.getState().tasks).toEqual([]);
    });

    it('maps shared-account task lists onto namespaced store ids', async () => {
      useCalendarStore.setState({
        calendars: [
          { id: 'cal-1' },
          { id: 'acc-2:todo', originalId: 'todo', accountId: 'acc-2', isShared: true },
        ] as any,
      });
      mockScan.mockImplementation(async (accountId?: string) =>
        accountId === 'acc-2' ? [{ id: 't1', '@type': 'Task', calendarIds: { todo: true } }] : [],
      );
      mockGetEvents.mockImplementation(async (ids: string[], accountId?: string) =>
        accountId === 'acc-2' ? [{ id: 't1', title: 'Shared todo', calendarIds: { todo: true } }] : [],
      );

      await useCalendarStore.getState().fetchTasks();

      expect(useCalendarStore.getState().taskOnlyCalendarIds).toEqual(['acc-2:todo']);
      expect(useCalendarStore.getState().tasks[0].id).toBe('acc-2:t1');
      expect(useCalendarStore.getState().tasks[0].calendarIds).toEqual({ 'acc-2:todo': true });
    });

    it('routes queries by account when own and shared calendars share a raw id', async () => {
      // The user's own "default" calendar and a family group's "default"
      // calendar collide on the raw JMAP id. The shared one is namespaced
      // (`acc-2:default`, originalId "default"); the query must use the raw id
      // against acc-2, and the returned event's calendarIds must be remapped to
      // the namespaced store id so it isn't hidden with the personal calendar.
      useCalendarStore.setState({
        calendars: [
          { id: 'default', name: 'Personal' } as any,
          { id: 'acc-2:default', originalId: 'default', name: 'Family', accountId: 'acc-2', isShared: true } as any,
        ],
      });
      const queried: Record<string, string[]> = {};
      mockQueryEvents.mockImplementation(async (ids: string[], _a: string, _b: string, accountId?: string) => {
        queried[accountId ?? 'primary'] = ids;
        return accountId === 'acc-2' ? ['fam1'] : [];
      });
      mockGetEvents.mockImplementation(async (_ids: string[], accountId?: string) =>
        accountId === 'acc-2'
          ? [{ id: 'fam1', title: 'Soccer', start: '2026-03-20T15:00:00', calendarIds: { default: true } }]
          : [],
      );

      await useCalendarStore.getState().fetchEvents(['default', 'acc-2:default'], '2026-03-01', '2026-03-31');

      // The shared account is queried with the raw calendar id, not the prefix.
      expect(queried['acc-2']).toEqual(['default']);
      const ev = useCalendarStore.getState().events[0];
      expect(ev.calendarIds).toEqual({ 'acc-2:default': true });

      // Hiding the personal "default" must not hide the family event.
      useCalendarStore.setState({ hiddenCalendarIds: ['default'] });
      const visible = selectVisibleEvents(useCalendarStore.getState());
      expect(visible.map((e) => e.id)).toContain('acc-2:fam1');
    });
  });

  describe('ensureRange', () => {
    it('should fetch when no range loaded', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1', name: 'Personal' } as any],
      });
      mockQueryEvents.mockResolvedValue([]);

      await useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');

      // 4th arg is the owning account — undefined for primary-account calendars.
      expect(mockQueryEvents).toHaveBeenCalledWith(['cal-1'], '2026-03-01', '2026-03-31', undefined);
    });

    it('should skip refetch when loaded range covers requested', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' } as any],
        loadedRange: { after: '2026-01-01', before: '2026-12-31' },
      });
      mockQueryEvents.mockResolvedValue([]);

      await useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');

      expect(mockQueryEvents).not.toHaveBeenCalled();
    });

    it('should load exactly the requested window when it is not covered', async () => {
      // Queries are date-windowed, so moving past the loaded range fetches
      // the new window instead of an ever-growing union of everything seen.
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' } as any],
        loadedRange: { after: '2026-03-01', before: '2026-03-31' },
      });
      mockQueryEvents.mockResolvedValue([]);

      await useCalendarStore.getState().ensureRange('2026-04-01', '2026-04-30');

      expect(mockQueryEvents).toHaveBeenCalledWith(['cal-1'], '2026-04-01', '2026-04-30', undefined);
      expect(useCalendarStore.getState().loadedRange).toEqual({ after: '2026-04-01', before: '2026-04-30' });
    });

    it('dedupes concurrent first-touch calendar fetches (#907)', async () => {
      let resolveCalendars: (v: unknown) => void = () => {};
      mockGetCalendars.mockImplementation(
        () => new Promise((resolve) => { resolveCalendars = resolve; }),
      );
      mockQueryEvents.mockResolvedValue([]);

      const a = useCalendarStore.getState().fetchCalendars();
      const b = useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');
      resolveCalendars([{ id: 'cal-1', name: 'Personal' }]);
      await Promise.all([a, b]);

      expect(mockGetCalendars).toHaveBeenCalledTimes(1);
      expect(mockQueryEvents).toHaveBeenCalledWith(['cal-1'], '2026-03-01', '2026-03-31', undefined);
    });

    it('should fetch calendars first when none are loaded', async () => {
      mockGetCalendars.mockResolvedValue([{ id: 'cal-1', name: 'Personal' }]);
      mockQueryEvents.mockResolvedValue([]);

      await useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');

      expect(mockGetCalendars).toHaveBeenCalled();
      expect(mockQueryEvents).toHaveBeenCalledWith(['cal-1'], '2026-03-01', '2026-03-31', undefined);
    });

    it('marks an account without calendars as loaded', async () => {
      mockGetCalendars.mockResolvedValue([]);

      await useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');

      expect(useCalendarStore.getState().loadedRange).toEqual({ after: '2026-03-01', before: '2026-03-31' });
    });

    it('leaves the range unloaded when the calendars fail to load, so the next call tries again', async () => {
      mockGetCalendars.mockRejectedValueOnce(new Error('Network request failed'));

      await useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');
      expect(useCalendarStore.getState().loadedRange).toBeNull();

      mockGetCalendars.mockResolvedValueOnce([{ id: 'cal-1', name: 'Personal' }]);
      mockQueryEvents.mockResolvedValue([]);
      await useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');
      expect(mockQueryEvents).toHaveBeenCalledWith(['cal-1'], '2026-03-01', '2026-03-31', undefined);
    });

    it('leaves the range unloaded without a session (an account loading)', async () => {
      const client = jmapClient as { isConnected: boolean };
      client.isConnected = false;
      try {
        await useCalendarStore.getState().ensureRange('2026-03-01', '2026-03-31');
        await useCalendarStore.getState().extendRange('2026-03-01', '2026-03-31');
      } finally {
        client.isConnected = true;
      }
      expect(useCalendarStore.getState().loadedRange).toBeNull();
      expect(mockGetCalendars).not.toHaveBeenCalled();
    });

    it.each(['ensureRange', 'extendRange'] as const)('marks nothing loaded for the next account when a reset overtakes the calendar load (%s)', async (action) => {
      let resolveCalendars: (v: unknown) => void = () => {};
      mockGetCalendars.mockImplementationOnce(
        () => new Promise((resolve) => { resolveCalendars = resolve; }),
      );
      if (action === 'extendRange') {
        // A cold start: the window was cached, the calendars not yet loaded.
        useCalendarStore.setState({ loadedRange: { after: '2026-02-01', before: '2026-03-01' } });
      }
      const load = useCalendarStore.getState()[action]('2026-03-01', '2026-03-31');

      useCalendarStore.getState().reset();
      resolveCalendars([]);
      await load;

      expect(useCalendarStore.getState().loadedRange).toBeNull();
      expect(useCalendarStore.getState().calendars).toEqual([]);
    });
  });

  describe('handleStateChange', () => {
    it('should refetch when CalendarEvent state changes for the account', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' } as any],
        loadedRange: { after: '2026-03-01', before: '2026-03-31' },
      });
      mockQueryEvents.mockResolvedValue([]);

      await useCalendarStore.getState().handleStateChange({
        '@type': 'StateChange',
        changed: { 'acc-1': { CalendarEvent: 'state-2' } },
      });

      expect(mockQueryEvents).toHaveBeenCalled();
    });

    it('should refetch calendars when Calendar state changes', async () => {
      mockGetCalendars.mockResolvedValue([{ id: 'cal-1' }]);

      await useCalendarStore.getState().handleStateChange({
        '@type': 'StateChange',
        changed: { 'acc-1': { Calendar: 'state-2' } },
      });

      expect(mockGetCalendars).toHaveBeenCalled();
    });

    it('should ignore unrelated changes', async () => {
      await useCalendarStore.getState().handleStateChange({
        '@type': 'StateChange',
        changed: { 'acc-1': { Email: 'state-2' } },
      });

      expect(mockGetCalendars).not.toHaveBeenCalled();
      expect(mockQueryEvents).not.toHaveBeenCalled();
    });

    it('should ignore changes for other accounts', async () => {
      await useCalendarStore.getState().handleStateChange({
        '@type': 'StateChange',
        changed: { 'other-acc': { CalendarEvent: 'state-2' } },
      });

      expect(mockQueryEvents).not.toHaveBeenCalled();
    });
  });

  describe('toggleCalendarVisibility', () => {
    it('should add to hidden when previously visible', () => {
      useCalendarStore.getState().toggleCalendarVisibility('cal-1');
      expect(useCalendarStore.getState().hiddenCalendarIds).toEqual(['cal-1']);
    });

    it('should remove from hidden when previously hidden', () => {
      useCalendarStore.setState({ hiddenCalendarIds: ['cal-1'] });
      useCalendarStore.getState().toggleCalendarVisibility('cal-1');
      expect(useCalendarStore.getState().hiddenCalendarIds).toEqual([]);
    });
  });

  describe('selectors', () => {
    it('selectVisibleCalendars filters out hidden calendars', () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' } as any, { id: 'cal-2' } as any],
        hiddenCalendarIds: ['cal-1'],
      });
      expect(selectVisibleCalendars(useCalendarStore.getState())).toEqual([
        { id: 'cal-2' },
      ]);
    });

    it('selectVisibleEvents filters out events whose calendars are all hidden', () => {
      useCalendarStore.setState({
        events: [
          { id: 'a', calendarIds: { 'cal-1': true } } as any,
          { id: 'b', calendarIds: { 'cal-2': true } } as any,
          { id: 'c', calendarIds: { 'cal-1': true, 'cal-2': true } } as any,
        ],
        hiddenCalendarIds: ['cal-1'],
      });
      const visible = selectVisibleEvents(useCalendarStore.getState());
      expect(visible.map((e) => e.id)).toEqual(['b', 'c']);
    });
  });

  describe('createEvent', () => {
    it('should create and append event', async () => {
      useCalendarStore.setState({ events: [{ id: 'ev1' } as any] });
      const created = { id: 'ev-new', title: 'Lunch' };
      mockCreateEvent.mockResolvedValue(created);

      const result = await useCalendarStore.getState().createEvent(
        { title: 'Lunch', start: '2026-03-30T12:00:00' },
        'cal-1',
      );

      expect(result).toEqual(created);
      expect(useCalendarStore.getState().events).toHaveLength(2);
    });

    it('re-reads the created event and expands a recurring series across the loaded range', async () => {
      useCalendarStore.setState({
        events: [],
        loadedRange: { after: '2026-03-01T00:00:00Z', before: '2026-03-10T00:00:00Z' },
      });
      mockCreateEvent.mockResolvedValue({ id: 'ev-new', title: 'Standup', start: '2026-03-02T09:00:00' });
      mockGetEvents.mockResolvedValue([{
        id: 'ev-new',
        uid: 'u',
        title: 'Standup',
        start: '2026-03-02T09:00:00',
        utcStart: '2026-03-02T08:00:00Z',
        utcEnd: '2026-03-02T08:30:00Z',
        duration: 'PT30M',
        calendarIds: { 'cal-1': true },
        recurrenceRules: [{ frequency: 'daily', count: 3 }],
      }]);

      const result = await useCalendarStore.getState().createEvent(
        { title: 'Standup', start: '2026-03-02T09:00:00' },
        'cal-1',
      );

      expect(mockGetEvents).toHaveBeenCalledWith(['ev-new'], 'acc-1');
      expect(result.utcStart).toBe('2026-03-02T08:00:00Z');
      const events = useCalendarStore.getState().events;
      expect(events).toHaveLength(3);
      expect(events.every((e) => e.originalId === 'ev-new' && !!e.recurrenceId)).toBe(true);
    });
  });

  describe('updateEvent', () => {
    it('should update and merge in state', async () => {
      useCalendarStore.setState({
        events: [{ id: 'ev1', title: 'Meeting' } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().updateEvent('ev1', { title: 'Updated Meeting' } as any);

      expect(useCalendarStore.getState().events[0].title).toBe('Updated Meeting');
    });

    it('shows a single event at its new time at once, also when it cannot be read again', async () => {
      const event = {
        id: 'ev1', title: 'Meeting', start: '2026-04-01T09:00:00', duration: 'PT1H', timeZone: 'Europe/Berlin',
        utcStart: '2026-04-01T07:00:00Z', utcEnd: '2026-04-01T08:00:00Z',
      };
      useCalendarStore.setState({ events: [event as any] });
      mockUpdateEvent.mockResolvedValue(undefined);
      const shown = () => getEventStartDate(useCalendarStore.getState().events[0]).getTime();
      const before = shown();

      mockGetEvents.mockRejectedValueOnce(new Error('offline'));
      await useCalendarStore.getState().updateEvent('ev1', { start: '2026-04-01T11:00:00' } as any);
      expect(shown() - before).toBe(2 * 60 * 60 * 1000);

      mockGetEvents.mockResolvedValueOnce([{
        ...event, start: '2026-04-01T12:00:00', utcStart: '2026-04-01T10:00:00Z', utcEnd: '2026-04-01T11:00:00Z',
      }]);
      await useCalendarStore.getState().updateEvent('ev1', { start: '2026-04-01T12:00:00' } as any);
      expect(useCalendarStore.getState().events[0].utcStart).toBe('2026-04-01T10:00:00Z');
    });

    it('should resolve expanded occurrence id back to master id when updating', async () => {
      useCalendarStore.setState({
        events: [{ id: 'master:2026-04-01T09:00:00', originalId: 'master', title: 'Daily' } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().updateEvent(
        'master:2026-04-01T09:00:00',
        { title: 'New' } as any,
      );

      // The third arg is the iMIP scheduling flag — undefined here since the
      // event has no participants to notify. The fourth is the owning
      // account — undefined for primary-account events.
      expect(mockUpdateEvent).toHaveBeenCalledWith('master', { title: 'New' }, undefined, 'acc-1');
    });
  });

  describe('setDefaultCalendar', () => {
    it('flips isDefault to the chosen calendar within the same account', async () => {
      useCalendarStore.setState({
        calendars: [
          { id: 'cal-1', name: 'A', isDefault: true } as any,
          { id: 'cal-2', name: 'B' } as any,
          { id: 'cal-3', name: 'Shared', isShared: true, accountId: 'acc-2', isDefault: true } as any,
        ],
      });
      mockSetDefaultCalendar.mockResolvedValue(undefined);

      await useCalendarStore.getState().setDefaultCalendar('cal-2');

      expect(mockSetDefaultCalendar).toHaveBeenCalledWith('cal-2', 'acc-1');
      const calendars = useCalendarStore.getState().calendars;
      expect(calendars.find((c) => c.id === 'cal-1')?.isDefault).toBe(false);
      expect(calendars.find((c) => c.id === 'cal-2')?.isDefault).toBe(true);
      // Defaults in other accounts are untouched.
      expect(calendars.find((c) => c.id === 'cal-3')?.isDefault).toBe(true);
    });
  });

  describe('updateTask in shared calendars (#1204)', () => {
    const calendars = [
      { id: 'own', name: 'Own' },
      { id: 'acc-2:shared', originalId: 'shared', accountId: 'acc-2', isShared: true, name: 'Team' },
      { id: 'acc-2:other', originalId: 'other', accountId: 'acc-2', isShared: true, name: 'Team 2' },
    ] as any[];

    it('moves a task within a shared account under the raw calendar id', async () => {
      useCalendarStore.setState({
        calendars,
        tasks: [{ id: 'acc-2:t1', originalId: 't1', accountId: 'acc-2', calendarIds: { 'acc-2:shared': true } } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);
      await useCalendarStore.getState().updateTask('acc-2:t1', { calendarIds: { 'acc-2:other': true } });
      expect(mockUpdateEvent).toHaveBeenCalledWith('t1', { calendarIds: { other: true } }, undefined, 'acc-2');
      expect(mockCreateEvent).not.toHaveBeenCalled();
    });

    it('moves an own task into a shared calendar by making it there and removing the original', async () => {
      useCalendarStore.setState({
        calendars,
        tasks: [{ id: 't1', calendarIds: { own: true }, title: 'Pay' } as any],
      });
      mockGetEvents.mockResolvedValue([{
        id: 't1', '@type': 'Task', uid: 'u-1', title: 'Pay', calendarIds: { own: true }, sequence: 2, created: 'x',
      }]);
      mockCreateEvent.mockResolvedValue({ id: 'n1' });
      mockDeleteEvents.mockResolvedValue(undefined);
      await useCalendarStore.getState().updateTask('t1', { calendarIds: { 'acc-2:shared': true }, title: 'Pay rent' });

      expect(mockUpdateEvent).not.toHaveBeenCalled();
      const [created, calendarId, , account] = mockCreateEvent.mock.calls[0];
      expect(calendarId).toBe('shared');
      expect(account).toBe('acc-2');
      expect(created).toMatchObject({ '@type': 'Task', uid: 'u-1', title: 'Pay rent' });
      expect(created).not.toHaveProperty('id');
      expect(created).not.toHaveProperty('sequence');
      expect(mockDeleteEvents).toHaveBeenCalledWith(['t1'], undefined, 'acc-1');
      // Created first: a failed create leaves the task where it was.
      expect(mockCreateEvent.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteEvents.mock.invocationCallOrder[0]);
    });
  });

  describe('deleteEvent', () => {
    it('should remove event from list', async () => {
      useCalendarStore.setState({
        events: [{ id: 'ev1' } as any, { id: 'ev2' } as any],
      });
      mockDeleteEvents.mockResolvedValue(undefined);

      await useCalendarStore.getState().deleteEvent('ev1');

      expect(useCalendarStore.getState().events).toHaveLength(1);
      expect(useCalendarStore.getState().events[0].id).toBe('ev2');
    });

    it('sends no scheduling message for a meeting with attendees when asked not to (a cancelled one)', async () => {
      const participants = {
        o: { roles: { owner: true }, calendarAddress: 'mailto:boss@example.com' },
        me: { roles: { attendee: true }, calendarAddress: 'mailto:me@example.com' },
      };
      useCalendarStore.setState({ events: [{ id: 'ev1', participants } as any] });
      mockDeleteEvents.mockResolvedValue(undefined);

      await useCalendarStore.getState().deleteEvent('ev1', { sendSchedulingMessages: false });
      expect(mockDeleteEvents).toHaveBeenLastCalledWith(['ev1'], false, 'acc-1');

      useCalendarStore.setState({ events: [{ id: 'ev2', participants } as any] });
      await useCalendarStore.getState().deleteEvent('ev2');
      expect(mockDeleteEvents).toHaveBeenLastCalledWith(['ev2'], true, 'acc-1');
    });

    it('should drop every expanded occurrence of a destroyed master and refetch', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1', name: 'Personal' } as any],
        loadedRange: { after: '2026-03-01T00:00:00Z', before: '2026-03-31T00:00:00Z' },
        events: [
          { id: 'ev1:a', originalId: 'ev1', recurrenceId: 'a', recurrenceRules: [{ frequency: 'daily' }] } as any,
          { id: 'ev1:b', originalId: 'ev1', recurrenceId: 'b', recurrenceRules: [{ frequency: 'daily' }] } as any,
          { id: 'ev2' } as any,
        ],
      });
      mockGetEvents.mockResolvedValueOnce([
        { id: 'ev1', start: '2026-03-02T09:00:00', recurrenceRules: [{ frequency: 'daily' }] },
      ]);
      mockDeleteEvents.mockResolvedValue(undefined);
      mockQueryEvents.mockResolvedValue([]);

      // "All events": the master is looked up for the tapped occurrence.
      const master = await useCalendarStore.getState().getMasterEvent(
        useCalendarStore.getState().events[0],
      );
      await useCalendarStore.getState().deleteEvent(master!.id);

      expect(mockDeleteEvents).toHaveBeenCalledWith(['ev1'], undefined, 'acc-1');
      // The visible range was reloaded (empty here).
      expect(mockQueryEvents).toHaveBeenCalled();
    });

    it('deletes just the tapped occurrence of a series expanded on the device', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1', name: 'Personal' } as any],
        events: [
          {
            id: 'ev1:2026-03-02T09:00:00', originalId: 'ev1', recurrenceId: '2026-03-02T09:00:00',
            start: '2026-03-02T09:00:00', recurrenceRules: [{ frequency: 'daily' }],
          } as any,
          {
            id: 'ev1:2026-03-03T09:00:00', originalId: 'ev1', recurrenceId: '2026-03-03T09:00:00',
            start: '2026-03-03T09:00:00', recurrenceRules: [{ frequency: 'daily' }],
            recurrenceOverrides: { '2026-03-05T09:00:00': { title: 'Moved' } },
          } as any,
        ],
      });
      mockUpdateEvent.mockResolvedValue(undefined);
      mockQueryEvents.mockResolvedValue([]);

      await useCalendarStore.getState().deleteEvent('ev1:2026-03-02T09:00:00');
      await useCalendarStore.getState().deleteEvent('ev1:2026-03-03T09:00:00');

      expect(mockDeleteEvents).not.toHaveBeenCalled();
      // No overrides yet: a pointer into the missing map would fail, so the
      // whole map is sent.
      expect(mockUpdateEvent).toHaveBeenNthCalledWith(
        1, 'ev1', { recurrenceOverrides: { '2026-03-02T09:00:00': { excluded: true } } }, undefined, 'acc-1',
      );
      expect(mockUpdateEvent).toHaveBeenNthCalledWith(
        2, 'ev1', { 'recurrenceOverrides/2026-03-03T09:00:00': { excluded: true } }, undefined, 'acc-1',
      );
    });
  });

  describe('importEvents', () => {
    it('links UIDs that exist in another calendar instead of skipping them and whitelists properties (#113)', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' }, { id: 'cal-2' }] as any,
        loadedRange: { after: '2026-03-01T00:00:00Z', before: '2026-03-31T00:00:00Z' },
      });
      mockQueryEvents.mockResolvedValue(['e1', 'e2']);
      mockGetIdentities.mockResolvedValue([
        { id: 'e1', uid: 'uid-elsewhere', calendarIds: { 'cal-1': true } },
        { id: 'e2', uid: 'uid-here', calendarIds: { 'cal-2': true } },
      ]);
      mockUpdateEvent.mockResolvedValue(undefined);
      const batch = calendarApi.batchCreateEvents as ReturnType<typeof vi.fn>;
      batch.mockResolvedValue({ created: 1, refused: [] });

      const { imported: count, refused } = await useCalendarStore.getState().importEvents(
        [
          { uid: 'uid-elsewhere', title: 'Linked', start: '2026-03-02T09:00:00' },
          { uid: 'uid-here', title: 'Dup', start: '2026-03-02T09:00:00' },
          {
            uid: 'uid-new', title: 'New', start: '2026-03-03T00:00:00', showWithoutTime: true,
            duration: 'PT23H59M59S', timeZone: 'Europe/Berlin', utcStart: '2026-03-03T00:00:00Z',
            participants: { p: { email: 'x@y', sendTo: { imip: 'mailto:x@y' }, roles: { attendee: true } } },
          } as any,
        ],
        'cal-2',
      );

      // The UID in cal-1 is linked into cal-2; the one already in cal-2 is skipped.
      expect(mockUpdateEvent).toHaveBeenCalledWith('e1', { calendarIds: { 'cal-1': true, 'cal-2': true } }, undefined, 'acc-1');
      expect(count).toBe(2);
      expect(refused).toEqual([]);
      const created = batch.mock.calls[0][0][0];
      expect(created.duration).toBe('P1D');
      expect(created.timeZone).toBeUndefined();
      expect(created.utcStart).toBeUndefined();
      expect(created.participants.p.calendarAddress).toBe('mailto:x@y');
      expect(created.participants.p.sendTo).toBeUndefined();
    });
  });

  describe('importEvents refusals', () => {
    const batch = () => calendarApi.batchCreateEvents as ReturnType<typeof vi.fn>;

    beforeEach(() => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' }, { id: 'cal-2' }] as any,
        loadedRange: { after: '2026-03-01T00:00:00Z', before: '2026-03-31T00:00:00Z' },
      });
    });

    it('lists the events the server refused next to the imported count', async () => {
      mockQueryEvents.mockResolvedValue([]);
      batch().mockResolvedValue({
        created: 1,
        refused: [{ index: 1, reason: 'invalidProperties (participants)' }],
      });

      const result = await useCalendarStore.getState().importEvents(
        [
          { uid: 'a', title: 'Fine', start: '2026-03-02T09:00:00' },
          { uid: 'b', title: 'Broken', start: '2026-03-03T09:00:00' },
        ],
        'cal-1',
      );

      expect(result.imported).toBe(1);
      expect(result.refused).toEqual([
        { event: expect.objectContaining({ title: 'Broken' }), reason: 'invalidProperties (participants)' },
      ]);
    });

    it('maps refusals in a later chunk back to the right event', async () => {
      mockQueryEvents.mockResolvedValue([]);
      batch()
        .mockResolvedValueOnce({ created: 50, refused: [] })
        .mockResolvedValueOnce({ created: 1, refused: [{ index: 1, reason: 'forbidden' }] });
      const events = Array.from({ length: 52 }, (_, i) => ({
        uid: `u${i}`, title: `E${i}`, start: '2026-03-02T09:00:00',
      }));

      const result = await useCalendarStore.getState().importEvents(events, 'cal-1');

      expect(result.imported).toBe(51);
      expect(result.refused.map((r) => r.event.title)).toEqual(['E51']);
    });

    it('reports a link into the target calendar that the server refused', async () => {
      mockQueryEvents.mockResolvedValue(['e1']);
      mockGetIdentities.mockResolvedValue([{ id: 'e1', uid: 'shared', calendarIds: { 'cal-1': true } }]);
      mockUpdateEvent.mockRejectedValue(new Error('forbidden'));

      await expect(
        useCalendarStore.getState().importEvents([{ uid: 'shared', title: 'Linked' }], 'cal-2'),
      ).rejects.toMatchObject({
        name: 'ImportRefusedError',
        refused: [{ event: expect.objectContaining({ title: 'Linked' }), reason: 'forbidden' }],
      });
    });

    it('rejects with every refusal when nothing got in, so callers never read it as a duplicate', async () => {
      mockQueryEvents.mockResolvedValue([]);
      batch().mockRejectedValue(new Error('unknown calendar'));

      const promise = useCalendarStore.getState().importEvents(
        [
          { uid: 'a', title: 'One', start: '2026-03-02T09:00:00' },
          { uid: 'b', title: 'Two', start: '2026-03-03T09:00:00' },
        ],
        'cal-1',
      );

      await expect(promise).rejects.toBeInstanceOf(ImportRefusedError);
      await expect(promise).rejects.toThrow('2 events could not be imported: unknown calendar');
      await expect(promise).rejects.toMatchObject({
        refused: [
          { event: expect.objectContaining({ title: 'One' }), reason: 'unknown calendar' },
          { event: expect.objectContaining({ title: 'Two' }), reason: 'unknown calendar' },
        ],
      });
    });

    it('resolves with nothing imported and nothing refused when every event is already there', async () => {
      mockQueryEvents.mockResolvedValue(['e1']);
      mockGetIdentities.mockResolvedValue([{ id: 'e1', uid: 'dup', calendarIds: { 'cal-1': true } }]);

      await expect(
        useCalendarStore.getState().importEvents([{ uid: 'dup', title: 'Dup' }], 'cal-1'),
      ).resolves.toEqual({ imported: 0, refused: [] });
      expect(batch()).not.toHaveBeenCalled();
    });
  });

  describe('server-side recurrence expansion', () => {
    const RANGE = { after: '2026-03-01T00:00:00Z', before: '2026-03-31T00:00:00Z' };
    const weekly = [{ frequency: 'weekly' }];

    beforeEach(() => {
      mockSupportsSynthetic.mockResolvedValue(true);
    });

    afterEach(() => {
      mockSupportsSynthetic.mockResolvedValue(false);
      mockHydrate.mockImplementation(async (events: unknown[]) => events);
    });

    it('lets a server that takes synthetic ids expand the range, keeping the asked-for calendars', async () => {
      useCalendarStore.setState({ calendars: [{ id: 'cal-1' }, { id: 'cal-2' }] as any });
      mockQueryExpanded.mockResolvedValue(['s1', 's2', 's3']);
      mockGetEvents.mockResolvedValue([
        { id: 's1', baseEventId: 'base', recurrenceId: '2026-03-02T09:00:00', start: '2026-03-02T09:00:00', calendarIds: { 'cal-1': true } },
        { id: 's2', baseEventId: 'base', recurrenceId: '2026-03-09T09:00:00', start: '2026-03-09T09:00:00', calendarIds: { 'cal-1': true } },
        { id: 's3', baseEventId: 'other', start: '2026-03-03T09:00:00', calendarIds: { 'cal-2': true } },
      ]);
      mockHydrate.mockImplementation(async (events: any[]) =>
        events.map((e) => (e.recurrenceId ? { ...e, recurrenceRules: weekly } : e)));

      await useCalendarStore.getState().fetchEvents(['cal-1'], RANGE.after, RANGE.before);

      expect(mockQueryExpanded).toHaveBeenCalledWith(RANGE.after, RANGE.before, undefined);
      expect(mockQueryEvents).not.toHaveBeenCalled();
      expect(mockGetEvents).toHaveBeenCalledWith(['s1', 's2', 's3'], undefined, { expanded: true });
      expect(mockHydrate.mock.calls[0][0].map((e: any) => e.id)).toEqual(['s1', 's2']);
      // Hydrated occurrences carry the rule but are not expanded again.
      expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['s1', 's2']);
    });

    it('expands on the device when the server will not expand the range', async () => {
      useCalendarStore.setState({ calendars: [{ id: 'cal-1' }] as any });
      mockQueryExpanded.mockResolvedValue(null);
      mockQueryEvents.mockResolvedValue(['m']);
      mockGetEvents.mockResolvedValue([
        { id: 'm', uid: 'u', start: '2026-03-02T09:00:00', recurrenceRules: weekly, calendarIds: { 'cal-1': true } },
      ]);

      await useCalendarStore.getState().fetchEvents(['cal-1'], RANGE.after, RANGE.before);

      expect(mockGetEvents).toHaveBeenCalledWith(['m'], undefined);
      const events = useCalendarStore.getState().events;
      expect(events.length).toBeGreaterThan(1);
      expect(events.every((e) => e.originalId === 'm')).toBe(true);
    });

    const serverOccurrence = {
      id: 's1', baseEventId: 'base', recurrenceId: '2026-03-02T09:00:00', start: '2026-03-02T09:00:00',
      duration: 'PT1H', title: 'Standup', recurrenceRules: weekly, recurrenceOverrides: null,
      locations: { l: { name: 'Room 1' } }, sequence: 2, calendarIds: { 'cal-1': true },
      utcStart: '2026-03-02T08:00:00Z', useDefaultAlerts: false,
    };

    it('writes a change to one server occurrence through its synthetic id and reloads the range', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' }] as any,
        loadedRange: RANGE,
        events: [
          serverOccurrence as any,
          { ...serverOccurrence, id: 's2', recurrenceId: '2026-03-09T09:00:00' } as any,
        ],
      });
      mockUpdateEvent.mockResolvedValue(undefined);
      mockQueryExpanded.mockResolvedValue([]);

      await useCalendarStore.getState().updateEvent('s1', {
        title: 'Moved standup', start: '2026-03-02T10:00:00', calendarIds: { 'cal-1': true },
        recurrenceRules: weekly as any, useDefaultAlerts: false,
      });

      // A new override also carries the occurrence's details; series-level
      // and refused keys are left out.
      expect(mockUpdateEvent).toHaveBeenCalledWith('s1', {
        title: 'Moved standup',
        start: '2026-03-02T10:00:00',
        locations: { l: { name: 'Room 1' } },
        sequence: 2,
      }, undefined, 'acc-1');
      expect(mockQueryExpanded).toHaveBeenCalled();
    });

    it('falls back to an override on the base event when the server refuses synthetic ids', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' }] as any,
        events: [serverOccurrence as any, { ...serverOccurrence, id: 's2', recurrenceId: '2026-03-09T09:00:00' } as any],
      });
      mockUpdateEvent
        .mockRejectedValueOnce(new Error('Updating synthetic ids is not yet supported.'))
        .mockResolvedValue(undefined);

      try {
        await useCalendarStore.getState().updateEvent('s1', { title: 'Moved' });
        expect(mockUpdateEvent).toHaveBeenLastCalledWith('base', {
          recurrenceOverrides: {
            '2026-03-02T09:00:00': {
              start: '2026-03-02T09:00:00',
              duration: 'PT1H',
              title: 'Moved',
              locations: { l: { name: 'Room 1' } },
              sequence: 2,
            },
          },
        }, undefined, 'acc-1');

        // Remembered: a delete goes straight to the exclusion.
        await useCalendarStore.getState().deleteEvent('s2');
        expect(mockDeleteEvents).not.toHaveBeenCalled();
        expect(mockUpdateEvent).toHaveBeenLastCalledWith('base', {
          recurrenceOverrides: { '2026-03-09T09:00:00': { excluded: true } },
        }, undefined, 'acc-1');
      } finally {
        useCalendarStore.getState().reset();
      }
    });

    it('deletes one server occurrence through its synthetic id', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' }] as any,
        events: [serverOccurrence as any, { ...serverOccurrence, id: 's2', recurrenceId: '2026-03-09T09:00:00' } as any],
      });
      mockDeleteEvents.mockResolvedValue(undefined);

      await useCalendarStore.getState().deleteEvent('s1');

      expect(mockDeleteEvents).toHaveBeenCalledWith(['s1'], undefined, 'acc-1');
      expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['s2']);
    });

    it('routes a single event\'s synthetic id to the stored event on every server', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1' }] as any,
        events: [{ id: 's5', baseEventId: 'plain', title: 'Once' } as any],
      });
      mockDeleteEvents.mockResolvedValue(undefined);

      await useCalendarStore.getState().deleteEvent('s5');

      expect(mockDeleteEvents).toHaveBeenCalledWith(['plain'], undefined, 'acc-1');
      expect(useCalendarStore.getState().events).toEqual([]);
    });

    it('deletes a shared series through the master fetched for one of its occurrences', async () => {
      const occurrence = {
        id: 'acc-2:s1', originalId: 's1', accountId: 'acc-2', baseEventId: 'base',
        recurrenceId: '2026-03-02T09:00:00', recurrenceRules: weekly, calendarIds: { 'acc-2:cal-9': true },
      };
      useCalendarStore.setState({
        calendars: [{ id: 'acc-2:cal-9', originalId: 'cal-9', accountId: 'acc-2', isShared: true }] as any,
        events: [
          occurrence as any,
          { ...occurrence, id: 'acc-2:s2', originalId: 's2', recurrenceId: '2026-03-09T09:00:00' } as any,
          { id: 'mine' } as any,
        ],
      });
      mockGetEvents.mockResolvedValue([
        { id: 'base', start: '2026-03-02T09:00:00', recurrenceRules: weekly, calendarIds: { 'cal-9': true } },
      ]);
      mockDeleteEvents.mockResolvedValue(undefined);

      const master = await useCalendarStore.getState().getMasterEvent(occurrence as any);
      expect(mockGetEvents).toHaveBeenCalledWith(['base'], 'acc-2');
      expect(master?.id).toBe('acc-2:base');

      await useCalendarStore.getState().deleteEvent(master!.id);

      expect(mockDeleteEvents).toHaveBeenCalledWith(['base'], undefined, 'acc-2');
      expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['mine']);
    });

    it('answers an invitation for the whole series from a server occurrence', async () => {
      useCalendarStore.setState({
        events: [{
          id: 's1', baseEventId: 'base', recurrenceId: '2026-03-02T09:00:00', recurrenceRules: weekly,
          organizerCalendarAddress: 'mailto:org@x', participants: { me: { participationStatus: 'needs-action' } },
        } as any],
      });
      mockRsvpEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().rsvpEvent('s1', 'me', 'accepted');

      expect(mockRsvpEvent).toHaveBeenCalledWith('base', 'me', 'accepted', undefined, 'acc-1');
    });

    it('answers the date supplied by an email outside the loaded window, never its series', async () => {
      const occurrence = {
        id: 'outside', baseEventId: 'base', recurrenceId: '2026-03-02T09:00:00', recurrenceRules: weekly,
        participants: { me: { participationStatus: 'accepted' } },
      } as any;
      mockUpdateEvent.mockResolvedValue(undefined);
      const { rsvpEvent } = useCalendarStore.getState();
      await rsvpEvent(occurrence.id, 'me', 'declined', null, occurrence, 'occurrence');
      expect(mockUpdateEvent).toHaveBeenCalledWith('outside', expect.objectContaining({
        participants: { me: { participationStatus: 'declined' } },
      }), true, 'acc-1');
      await expect(rsvpEvent('base', 'me', 'declined', null, undefined, 'occurrence')).rejects.toThrow();
      expect(mockRsvpEvent).not.toHaveBeenCalled();
    });

    it('answers just one server occurrence through its synthetic id', async () => {
      const participants = {
        org: { calendarAddress: 'mailto:org@x', roles: { owner: true }, participationStatus: 'accepted' },
        me: { calendarAddress: 'mailto:me@x', participationStatus: 'needs-action' },
      };
      useCalendarStore.setState({
        events: [{
          id: 's1', baseEventId: 'base', recurrenceId: '2026-03-02T09:00:00', recurrenceRules: weekly,
          recurrenceOverrides: { '2026-03-02T09:00:00': { title: 'Standup' } }, title: 'Standup',
          organizerCalendarAddress: 'mailto:org@x', sequence: 4, participants,
        } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().rsvpEvent('s1', 'me', 'declined', undefined, undefined, 'occurrence');

      expect(mockRsvpEvent).not.toHaveBeenCalled();
      // The whole participants map, as Stalwart needs it on one occurrence,
      // without the organizer (the series'); sent with scheduling so the
      // organizer hears back.
      expect(mockUpdateEvent).toHaveBeenCalledWith('s1', {
        sequence: 4,
        participants: { ...participants, me: { ...participants.me, participationStatus: 'declined' } },
      }, true, 'acc-1');
      expect(useCalendarStore.getState().events[0].participants?.me.participationStatus).toBe('declined');
    });
  });

  describe('answering one occurrence expanded on the device', () => {
    it('writes the answer as an override on the master', async () => {
      useCalendarStore.setState({
        events: [{
          id: 'ev1:2026-03-02T09:00:00', originalId: 'ev1', recurrenceId: '2026-03-02T09:00:00',
          start: '2026-03-02T09:00:00', duration: 'PT30M', title: 'Standup',
          recurrenceRules: [{ frequency: 'weekly' }], organizerCalendarAddress: 'mailto:org@x',
          participants: { me: { calendarAddress: 'mailto:me@x', participationStatus: 'needs-action' } },
        } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().rsvpEvent(
        'ev1:2026-03-02T09:00:00', 'me', 'tentative', undefined, undefined, 'occurrence',
      );

      expect(mockUpdateEvent).toHaveBeenCalledWith('ev1', {
        recurrenceOverrides: {
          '2026-03-02T09:00:00': {
            start: '2026-03-02T09:00:00',
            duration: 'PT30M',
            title: 'Standup',
            organizerCalendarAddress: 'mailto:org@x',
            participants: { me: { calendarAddress: 'mailto:me@x', participationStatus: 'tentative' } },
          },
        },
      }, true, 'acc-1');
    });
  });

  describe('recurring series mutations', () => {
    it('updateEvent on an occurrence writes an override on the master and refetches the range', async () => {
      useCalendarStore.setState({
        calendars: [{ id: 'cal-1', name: 'Personal' } as any],
        loadedRange: { after: '2026-03-01T00:00:00Z', before: '2026-03-31T00:00:00Z' },
        events: [
          {
            id: 'ev1:a', originalId: 'ev1', recurrenceId: 'a', title: 'Old', start: '2026-03-02T09:00:00',
            duration: 'PT30M', recurrenceRules: [{ frequency: 'daily' }],
            recurrenceOverrides: { b: { title: 'Other' } },
          } as any,
          {
            id: 'ev1:b', originalId: 'ev1', recurrenceId: 'b', title: 'Other', recurrenceRules: [{ frequency: 'daily' }],
            recurrenceOverrides: { b: { title: 'Other' } },
          } as any,
        ],
      });
      mockUpdateEvent.mockResolvedValue(undefined);
      mockQueryEvents.mockResolvedValue(['ev1']);
      mockGetEvents.mockResolvedValue([
        { id: 'ev1', title: 'New', start: '2026-03-02T09:00:00', recurrenceRules: [{ frequency: 'daily', count: 2 }], calendarIds: { 'cal-1': true } },
      ]);

      await useCalendarStore.getState().updateEvent('ev1:a', { title: 'New' });

      // Never the series itself: the change becomes this occurrence's override.
      expect(mockUpdateEvent).toHaveBeenCalledWith('ev1', {
        'recurrenceOverrides/a': { start: '2026-03-02T09:00:00', duration: 'PT30M', title: 'New' },
      }, undefined, 'acc-1');
      // Refetched: siblings now carry the server's state.
      const events = useCalendarStore.getState().events;
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((e) => e.title === 'New')).toBe(true);
    });

    it('updateEvent remaps namespaced calendarIds to the raw server id', async () => {
      useCalendarStore.setState({
        calendars: [
          { id: 'cal-1', name: 'Personal' } as any,
          { id: 'acc-2:cal-9', originalId: 'cal-9', accountId: 'acc-2', name: 'Shared', isShared: true } as any,
        ],
        events: [{ id: 'ev1', calendarIds: { 'cal-1': true } } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().updateEvent('ev1', { calendarIds: { 'acc-2:cal-9': true } });

      expect(mockUpdateEvent).toHaveBeenCalledWith('ev1', { calendarIds: { 'cal-9': true } }, undefined, 'acc-1');
    });

    it('getMasterEvent fetches the master an occurrence points at', async () => {
      useCalendarStore.setState({ calendars: [], events: [] });
      mockGetEvents.mockResolvedValue([{ id: 'ev1', start: '2026-03-02T09:00:00', recurrenceRules: [{ frequency: 'daily' }] }]);

      const master = await useCalendarStore.getState().getMasterEvent({
        id: 'ev1:a', originalId: 'ev1', recurrenceId: 'a', start: '2026-03-04T09:00:00',
      } as any);

      expect(mockGetEvents).toHaveBeenCalledWith(['ev1'], undefined);
      expect(master?.id).toBe('ev1');
      expect(master?.start).toBe('2026-03-02T09:00:00');
    });

    // A copy the app holds - opened from a reminder a while ago, or shown as
    // itself in the grid - may be older than the server's: the scope edits
    // build on its overrides and its SEQUENCE.
    it('getMasterEvent reads a master again from the server', async () => {
      useCalendarStore.setState({ calendars: [], events: [] });
      const ev = { id: 'ev1', recurrenceRules: [{ frequency: 'daily' }], sequence: 1 } as any;
      mockGetEvents.mockResolvedValue([{ ...ev, sequence: 4 }]);

      const master = await useCalendarStore.getState().getMasterEvent(ev);

      expect(mockGetEvents).toHaveBeenCalledWith(['ev1'], undefined);
      expect(master?.sequence).toBe(4);
    });
  });

  describe('rsvpEvent', () => {
    it('answers an event outside the loaded window that the caller hands over (B22)', async () => {
      useCalendarStore.setState({ events: [] });
      mockRsvpEvent.mockResolvedValue(undefined);
      const found = { id: 'ev9', uid: 'inv@example.com', start: '2027-01-10T09:00:00' } as any;

      await useCalendarStore.getState().rsvpEvent(
        'ev9', 'p1', 'accepted', { imip: 'mailto:boss@example.com' }, found,
      );

      // No organizer on the event: repaired from the invitation's replyTo.
      expect(mockRsvpEvent).toHaveBeenCalledWith(
        'ev9', 'p1', 'accepted', 'mailto:boss@example.com', 'acc-1',
      );
    });

    it('prefers the loaded copy of the event', async () => {
      useCalendarStore.setState({
        events: [{
          id: 'acc-2:ev1', originalId: 'ev1', accountId: 'acc-2',
          organizerCalendarAddress: 'mailto:boss@example.com',
          participants: { p1: { participationStatus: 'needs-action' } },
        } as any],
      });
      mockRsvpEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().rsvpEvent('acc-2:ev1', 'p1', 'declined', { imip: 'mailto:x@example.com' });

      expect(mockRsvpEvent).toHaveBeenCalledWith('ev1', 'p1', 'declined', undefined, 'acc-2');
      expect(useCalendarStore.getState().events[0].participants?.p1.participationStatus).toBe('declined');
    });
  });

  describe('toggleTaskComplete', () => {
    it('completes a task without sending progressUpdated, which Stalwart rejects (#958)', async () => {
      useCalendarStore.setState({
        tasks: [{ id: 't1', '@type': 'Task', progress: 'needs-action' } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().toggleTaskComplete('t1');

      expect(mockUpdateEvent).toHaveBeenCalledWith(
        't1',
        { progress: 'completed', percentComplete: 100 },
        undefined,
        'acc-1',
      );
      expect(useCalendarStore.getState().tasks[0].progress).toBe('completed');
    });

    it('reopens a completed task as needs-action on its owning account', async () => {
      useCalendarStore.setState({
        tasks: [{ id: 'acc-2:t1', originalId: 't1', accountId: 'acc-2', progress: 'completed' } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().toggleTaskComplete('acc-2:t1');

      expect(mockUpdateEvent).toHaveBeenCalledWith(
        't1',
        { progress: 'needs-action', percentComplete: 0 },
        undefined,
        'acc-2',
      );
      expect(useCalendarStore.getState().tasks[0].progress).toBe('needs-action');
    });

    it('reopens a cancelled task, which the tasks sheet shows as ticked', async () => {
      useCalendarStore.setState({
        tasks: [{ id: 't1', progress: 'cancelled' } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().toggleTaskComplete('t1');

      expect(mockUpdateEvent).toHaveBeenCalledWith(
        't1',
        { progress: 'needs-action', percentComplete: 0 },
        undefined,
        'acc-1',
      );
    });

    it('flips the task at once and reverts it when the server refuses', async () => {
      useCalendarStore.setState({
        tasks: [{ id: 't1', progress: 'needs-action', percentComplete: 20 } as any],
      });
      let reject!: (err: Error) => void;
      mockUpdateEvent.mockReturnValue(new Promise((_, r) => { reject = r; }));

      const pending = useCalendarStore.getState().toggleTaskComplete('t1');
      expect(useCalendarStore.getState().tasks[0].progress).toBe('completed');

      reject(new Error('invalidProperties'));
      await expect(pending).rejects.toThrow('invalidProperties');
      expect(useCalendarStore.getState().tasks[0]).toMatchObject({
        progress: 'needs-action',
        percentComplete: 20,
      });
    });

    // #1621: a weekly task was gone for good after one tick.
    const weekly = {
      id: 'acc-2:t9', originalId: 't9', accountId: 'acc-2', '@type': 'Task', title: 'Bins',
      progress: 'needs-action', due: '2026-11-02T09:00:00',
      recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly' }],
    };

    it('ticks one occurrence of a repeating task through the series overrides', async () => {
      useCalendarStore.setState({ tasks: [{ ...weekly } as any] });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().toggleTaskComplete('acc-2:t9', '2026-11-09T09:00:00');

      expect(mockUpdateEvent).toHaveBeenCalledWith(
        't9',
        { recurrenceOverrides: { '2026-11-09T09:00:00': { progress: 'completed' } } },
        undefined,
        'acc-2',
      );
      const task = useCalendarStore.getState().tasks[0];
      expect(task.progress).toBe('needs-action');
      expect(task.recurrenceOverrides).toEqual({ '2026-11-09T09:00:00': { progress: 'completed' } });
    });

    it('unticks an occurrence through a patch path when the series has overrides', async () => {
      useCalendarStore.setState({
        tasks: [{ ...weekly, recurrenceOverrides: { '2026-11-09T09:00:00': { progress: 'completed', title: 'Bins (glass)' } } } as any],
      });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().toggleTaskComplete('acc-2:t9', '2026-11-09T09:00:00');

      expect(mockUpdateEvent).toHaveBeenCalledWith(
        't9',
        { 'recurrenceOverrides/2026-11-09T09:00:00': { progress: 'needs-action', title: 'Bins (glass)' } },
        undefined,
        'acc-2',
      );
    });

    // A floating all-day series that Stalwart 0.16 read back as the bare override.
    const daily = {
      id: 't7', '@type': 'Task', title: 'Water plants', description: 'Balcony',
      progress: 'needs-action', due: '2026-11-12T00:00:00', showWithoutTime: true,
      recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'daily' }],
    };

    it('moves a floating all-day series into the calendar zone with the tick on a server that misreads its overrides', async () => {
      useSettingsStore.setState({ calendarTimeZone: 'Europe/Berlin' } as any);
      mockMisreadsAllDayOverrides.mockReturnValue(true);
      mockUpdateEventInSteps.mockResolvedValue(undefined);
      useCalendarStore.setState({ tasks: [{ ...daily } as any] });

      await useCalendarStore.getState().toggleTaskComplete('t7', '2026-11-13T00:00:00');

      expect(mockUpdateEvent).not.toHaveBeenCalled();
      expect(mockUpdateEventInSteps).toHaveBeenCalledWith('t7', [
        { due: null },
        {
          due: '2026-11-12T00:00:00', timeZone: 'Europe/Berlin', showWithoutTime: true,
          recurrenceOverrides: { '2026-11-13T00:00:00': { progress: 'completed' } },
        },
      ], undefined, 'acc-1');
      expect(useCalendarStore.getState().tasks[0]).toMatchObject({
        title: 'Water plants', due: '2026-11-12T00:00:00', showWithoutTime: true, timeZone: 'Europe/Berlin',
        recurrenceOverrides: { '2026-11-13T00:00:00': { progress: 'completed' } },
      });
      mockMisreadsAllDayOverrides.mockReturnValue(false);
    });

    it('puts the dates back when the server refuses the tick after clearing them', async () => {
      useSettingsStore.setState({ calendarTimeZone: 'Europe/Berlin' } as any);
      mockMisreadsAllDayOverrides.mockReturnValue(true);
      mockUpdateEventInSteps.mockRejectedValue(new Error('refused'));
      mockUpdateEvent.mockResolvedValue(undefined);
      useCalendarStore.setState({ tasks: [{ ...daily } as any] });

      await expect(useCalendarStore.getState().toggleTaskComplete('t7', '2026-11-13T00:00:00')).rejects.toThrow('refused');

      expect(mockUpdateEvent).toHaveBeenCalledWith('t7', { due: '2026-11-12T00:00:00', start: null }, undefined, 'acc-1');
      const task = useCalendarStore.getState().tasks[0];
      expect(task.timeZone).toBeUndefined();
      expect(task.recurrenceOverrides).toBeUndefined();
      mockMisreadsAllDayOverrides.mockReturnValue(false);
    });

    it('writes a floating all-day tick as it is on a server that reads its overrides', async () => {
      mockMisreadsAllDayOverrides.mockReturnValue(false);
      useCalendarStore.setState({ tasks: [{ ...daily } as any] });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().toggleTaskComplete('t7', '2026-11-13T00:00:00');

      expect(mockUpdateEventInSteps).not.toHaveBeenCalled();
      expect(mockUpdateEvent).toHaveBeenCalledWith(
        't7', { recurrenceOverrides: { '2026-11-13T00:00:00': { progress: 'completed' } } }, undefined, 'acc-1',
      );
    });

    it('checking off the series moves it to its next due date and keeps it open', async () => {
      useCalendarStore.setState({ tasks: [{ ...weekly } as any] });
      mockUpdateEvent.mockResolvedValue(undefined);

      await useCalendarStore.getState().toggleTaskComplete('acc-2:t9');

      expect(mockUpdateEvent).toHaveBeenCalledWith(
        't9',
        { progress: 'needs-action', due: '2026-11-09T09:00:00' },
        undefined,
        'acc-2',
      );
      expect(useCalendarStore.getState().tasks[0]).toMatchObject({ progress: 'needs-action', due: '2026-11-09T09:00:00' });
    });
  });
});

// Stalwart 1.0 checks what one occurrence carries (jmap/src/calendar_event/
// validate.rs). Through a synthetic id, a series property must repeat the
// base event's value; inside an override written on the base event it is
// refused whatever its value. 0.16.20-0.16.23 drop such keys silently, and
// older 0.16 store them on the override.
describe('editing one occurrence of a series', () => {
  const SERIES_PROPERTIES = [
    '@type', 'method', 'organizerCalendarAddress', 'privacy', 'prodId', 'recurrenceId',
    'recurrenceIdTimeZone', 'sentBy', 'uid', 'recurrenceOverrides', 'recurrenceRule',
  ];
  // The stored series, organized as Apple Calendar writes it (no CLASS).
  const BASE: Record<string, unknown> = { id: 'base', uid: 'series@example.com', organizerCalendarAddress: 'mailto:org@example.com' };
  const participants = {
    org: { calendarAddress: 'mailto:org@example.com', roles: { owner: true }, participationStatus: 'accepted' },
    me: { calendarAddress: 'mailto:me@example.com', participationStatus: 'needs-action' },
  };

  const seriesKeysIn = (entry: unknown) => Object.keys((entry ?? {}) as object)
    .filter((key) => SERIES_PROPERTIES.includes(key.split('/')[0]));

  /** CalendarEvent/set updates of a Stalwart 1.0 server holding BASE. */
  function stalwart10Update() {
    return async (id: string, patch: Record<string, unknown>) => {
      if (id !== BASE.id) {
        for (const key of seriesKeysIn(patch)) {
          if (JSON.stringify(patch[key] ?? null) !== JSON.stringify(BASE[key] ?? null)) {
            throw new JMAPMethodError('invalidProperties', 'This property cannot be modified on a single occurrence.');
          }
        }
        return;
      }
      for (const [key, value] of Object.entries(patch)) {
        if (key.split('/')[0] !== 'recurrenceOverrides') continue;
        const entries = key === 'recurrenceOverrides' ? Object.values(value as object) : [value];
        const [refused] = entries.flatMap(seriesKeysIn);
        if (refused) throw new JMAPMethodError('invalidProperties', `${refused} cannot be set inside recurrenceOverrides.`);
      }
    };
  }

  const serverOccurrence = (partial: Record<string, unknown> = {}) => ({
    id: 's1', baseEventId: 'base', uid: 'series@example.com', recurrenceId: '2026-03-02T09:00:00',
    start: '2026-03-02T09:00:00', duration: 'PT1H', title: 'Standup', recurrenceRules: [{ frequency: 'weekly' }],
    recurrenceOverrides: { '2026-03-02T09:00:00': { title: 'Standup' } }, calendarIds: { 'cal-1': true },
    organizerCalendarAddress: 'mailto:org@example.com', participants, sequence: 2,
    ...partial,
  });
  // Expanded on the device (a server without synthetic ids, or a range the
  // server would not expand): changes become overrides on the base event.
  const deviceOccurrence = (partial: Record<string, unknown> = {}) => ({
    id: 'base:2026-03-02T09:00:00', originalId: 'base', uid: 'series@example.com', recurrenceId: '2026-03-02T09:00:00',
    start: '2026-03-02T09:00:00', duration: 'PT1H', title: 'Standup', recurrenceRules: [{ frequency: 'weekly' }],
    recurrenceOverrides: null, calendarIds: { 'cal-1': true },
    organizerCalendarAddress: 'mailto:org@example.com', participants, sequence: 2,
    ...partial,
  });

  beforeEach(() => {
    useCalendarStore.getState().reset();
    useCalendarStore.setState({ calendars: [{ id: 'cal-1' }] as any });
    mockQueryEvents.mockResolvedValue([]);
  });

  it('sends one occurrence nothing of the series through its synthetic id on Stalwart 1.0', async () => {
    mockUpdateEvent.mockImplementation(stalwart10Update());
    useCalendarStore.setState({ events: [serverOccurrence() as any] });

    // What the editor sent before: the organizer in another spelling, which
    // an alias or a letter case gives.
    await useCalendarStore.getState().updateEvent('s1', {
      title: 'Renamed', organizerCalendarAddress: 'mailto:ORG@example.com', calendarIds: { 'cal-1': true },
    });

    expect(mockUpdateEvent).toHaveBeenCalledTimes(1);
    const [id, patch] = mockUpdateEvent.mock.calls[0];
    expect(id).toBe('s1');
    expect(seriesKeysIn(patch)).toEqual([]);
    expect(patch.title).toBe('Renamed');
  });

  it('answers one occurrence without the organizer through its synthetic id on Stalwart 1.0', async () => {
    mockUpdateEvent.mockImplementation(stalwart10Update());
    useCalendarStore.setState({ events: [serverOccurrence() as any] });

    await useCalendarStore.getState().rsvpEvent('s1', 'me', 'declined', undefined, undefined, 'occurrence');

    expect(mockUpdateEvent).toHaveBeenCalledTimes(1);
    expect(mockUpdateEvent.mock.calls[0][1]).not.toHaveProperty('organizerCalendarAddress');
  });

  it('writes an override on the base event once more without series keys when Stalwart 1.0 refuses them, and remembers', async () => {
    mockUpdateEvent.mockImplementation(stalwart10Update());
    useCalendarStore.setState({ events: [deviceOccurrence() as any] });

    await useCalendarStore.getState().updateEvent('base:2026-03-02T09:00:00', { title: 'Moved' });

    expect(mockUpdateEvent).toHaveBeenCalledTimes(2);
    const [first, second] = mockUpdateEvent.mock.calls.map((call) => call[1].recurrenceOverrides['2026-03-02T09:00:00']);
    expect(first).toMatchObject({ organizerCalendarAddress: 'mailto:org@example.com' });
    expect(second).toEqual({
      start: '2026-03-02T09:00:00', duration: 'PT1H', title: 'Moved', participants, sequence: 2,
    });

    // The next override goes out without them straight away.
    mockUpdateEvent.mockClear();
    await useCalendarStore.getState().rsvpEvent('base:2026-03-02T09:00:00', 'me', 'accepted', undefined, undefined, 'occurrence');
    expect(mockUpdateEvent).toHaveBeenCalledTimes(1);
    expect(seriesKeysIn(mockUpdateEvent.mock.calls[0][1].recurrenceOverrides['2026-03-02T09:00:00'])).toEqual([]);
  });

  it('keeps the override payload on 0.16: the organizer, in one write', async () => {
    mockUpdateEvent.mockImplementation(async () => undefined);
    useCalendarStore.setState({ events: [deviceOccurrence() as any] });

    await useCalendarStore.getState().rsvpEvent('base:2026-03-02T09:00:00', 'me', 'tentative', undefined, undefined, 'occurrence');

    expect(mockUpdateEvent).toHaveBeenCalledTimes(1);
    expect(mockUpdateEvent).toHaveBeenCalledWith('base', {
      recurrenceOverrides: {
        '2026-03-02T09:00:00': {
          start: '2026-03-02T09:00:00',
          duration: 'PT1H',
          title: 'Standup',
          sequence: 2,
          organizerCalendarAddress: 'mailto:org@example.com',
          participants: { ...participants, me: { ...participants.me, participationStatus: 'tentative' } },
        },
      },
    }, true, 'acc-1');
  });

  it('keeps the 0.16.19 fallback payload for a server that rejects synthetic ids', async () => {
    mockUpdateEvent
      .mockRejectedValueOnce(new Error('Updating synthetic ids is not yet supported.'))
      .mockImplementation(async () => undefined);
    useCalendarStore.setState({ events: [serverOccurrence({ recurrenceOverrides: { '2026-03-09T09:00:00': {} } }) as any] });

    await useCalendarStore.getState().rsvpEvent('s1', 'me', 'accepted', undefined, undefined, 'occurrence');

    // The synthetic attempt leaves the organizer out, the override has it.
    expect(mockUpdateEvent.mock.calls[0][1]).not.toHaveProperty('organizerCalendarAddress');
    expect(mockUpdateEvent.mock.calls[1][0]).toBe('base');
    expect(mockUpdateEvent.mock.calls[1][1]['recurrenceOverrides/2026-03-02T09:00:00'])
      .toMatchObject({ organizerCalendarAddress: 'mailto:org@example.com' });
  });

  it('passes other refusals of an override on the base event through on Stalwart 1.0', async () => {
    mockUpdateEvent.mockImplementation(async () => {
      throw new JMAPMethodError('forbidden', 'You do not have access to this calendar.');
    });
    useCalendarStore.setState({ events: [deviceOccurrence() as any] });

    await expect(useCalendarStore.getState().updateEvent('base:2026-03-02T09:00:00', { title: 'Moved' }))
      .rejects.toThrow('You do not have access to this calendar.');
    expect(mockUpdateEvent).toHaveBeenCalledTimes(1);
  });
});

describe('prepareImportedEvent', () => {
  // #837: CalendarEvent/parse drops a DTEND equal to DTSTART, and stored
  // without a duration Stalwart ends the event at 23:59:59.
  it('imports a timed event without a duration as lasting zero seconds', () => {
    expect(prepareImportedEvent({ uid: 'z', start: '2026-03-02T09:00:00', timeZone: 'Europe/Berlin' }).duration).toBe('PT0S');
    expect(prepareImportedEvent({ uid: 'h', start: '2026-03-02T09:00:00', duration: 'PT1H' }).duration).toBe('PT1H');
    expect(prepareImportedEvent({ uid: 't', '@type': 'Task', start: '2026-03-02T09:00:00' })).not.toHaveProperty('duration');
  });

  it('keeps a private event private', () => {
    const event = { uid: 'p', start: '2026-03-02T09:00:00', duration: 'PT1H' };
    expect(prepareImportedEvent({ ...event, privacy: 'secret' }).privacy).toBe('secret');
    expect(prepareImportedEvent({ ...event, privacy: 'public' })).not.toHaveProperty('privacy');
  });
});
