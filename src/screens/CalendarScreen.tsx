import React from 'react';
import {
  Alert,
  AppState,
  I18nManager,
  View,
  Text,
  StyleSheet,
  Pressable,
  ActivityIndicator,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useHeaderBesideWindowControls } from '../lib/window-controls';
import { useFocusEffect } from '@react-navigation/native';
import { monthButtonAccessibilityLabel } from '../lib/calendar-a11y';
import { useBackWhileFocused } from '../lib/use-back-while-focused';
import { chosenSharedDefault, rememberSharedDefault } from '../lib/collection-defaults';
import { useAuthStore } from '../stores/auth-store';
import { TASK_CHIP_ID_PREFIX, multiDayCount } from '../lib/calendar-time-grid';
import { taskChips, visibleTasks } from '../lib/calendar-tasks';
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns3,
  ListChecks,
  Search,
  Columns1, LayoutGrid, LayoutList, Calendar as CalendarIcon,
} from '../components/icons';
import { HeaderMenuButton, headerLeadingButton, screenHeaderRow } from '../components/ScreenHeader';
import {
  addDays,
  subDays,
  addWeeks,
  subWeeks,
  type Locale,
} from 'date-fns';
import { useCalendarLocale } from '../lib/calendar-locale';
import { dayNumberLabel, monthTitle, type CalendarSystem } from '../lib/calendar-system';
import { displayNow } from '../lib/calendar-timezone';
import { spacing, radius, typography, type ThemePalette } from '../theme/tokens';
import { useColors } from '../theme/colors';
import {
  CalendarAccountChangedError,
  OccurrenceNotFoundAgainError,
  calendarOperationScope,
  useCalendarStore,
} from '../stores/calendar-store';
import { useSettingsStore } from '../stores/settings-store';
import { appendEventNote } from '../lib/calendar-event-note';
import { toast } from '../stores/toast-store';
import { MonthView } from '../components/calendar/MonthView';
import { MonthScrollView } from '../components/calendar/MonthScrollView';
import { WeekView } from '../components/calendar/WeekView';
import { TimeGridScrollView } from '../components/calendar/TimeGridScrollView';
import { AgendaView } from '../components/calendar/AgendaView';
import { PhoneWeekStrip } from '../components/calendar/PhoneWeekStrip';
import { isInactiveEvent } from '../lib/calendar-participants';
import { gridReplyState } from '../lib/calendar-reply-state';
import { EventDetailSheet } from '../components/calendar/EventDetailSheet';
import { EventModal, type UnsavedEdits } from '../components/calendar/EventModal';
import {
  RecurrenceScopeDialog,
  type RecurrenceEditScope,
} from '../components/calendar/RecurrenceScopeDialog';
import { CalendarSidebarDrawer, type DrawerViewOption } from '../components/calendar/CalendarSidebarDrawer';
import { ScreenDrawer } from '../components/Drawers';
import { DrawerEdgeSwipe } from '../components/DrawerEdgeSwipe';
import { closeDrawer, openDrawer } from '../stores/drawer-store';
import { useStableHandler } from '../lib/use-stable-handler';
import { CalendarFab } from '../components/calendar/CalendarFab';
import { MonthDropdown } from '../components/calendar/MonthDropdown';
import { TasksSheet } from '../components/calendar/TasksSheet';
import { ICalImportSheet } from '../components/calendar/ICalImportSheet';
import { ICalSubscriptionSheet } from '../components/calendar/ICalSubscriptionSheet';
import { CalendarEditSheet, type CalendarEditValues } from '../components/calendar/CalendarEditSheet';
import { CalendarShareSheet } from '../components/calendar/CalendarShareSheet';
import { CalendarSearchSheet } from '../components/calendar/CalendarSearchSheet';
import {
  computeScrollWindow,
  fixedScrollWindowState,
  freshScrollWindowState,
  growScrollWindow,
  loadedPartOfWindow,
  normalizeScrollWindowState,
  parseDayKey,
  scrollWindowLoadRange,
  windowStateForJump,
  type CalendarFocus,
  type DayRange,
  type ScrollViewMode,
  type ScrollWindowOptions,
  type ScrollWindowState,
} from '../lib/calendar-scroll-window';
import { coversRange, createRangeLoader, withLoadedId } from '../lib/calendar-range-cache';
import { saveOfferingWithoutInvitations } from '../lib/calendar-scheduling-denied';
import { currentStoreEpoch, isSameLoginEpoch } from '../lib/store-epoch';
import { newEventStart, shownDays } from '../lib/calendar-new-event';
import {
  duplicateEventData,
  applySharedCalendarColors,
  buildEventDayIndex,
  changedCalendarFields,
  dayKey,
  getEventStartDate,
  getPrimaryCalendarId,
  autoAssignSharedCalendarColors,
  sharedCalendarColorKey,
} from '../lib/calendar-utils';
import { buildReplyTo } from '../lib/calendar-invitation';
import { isRecurringSeriesMember } from '../lib/recurrence-overrides';
import { deleteOccurrence, saveOccurrenceEdit, type SeriesEdit } from '../lib/recurrence-scope-edit';
import { participantLimitMessage } from '../lib/calendar-participants';
import { maxParticipantsPerEvent, type CalendarUpdates } from '../api/calendar';
import { useContactNameResolver } from '../lib/contact-name-resolver';
import { generateBirthdayEvents, createBirthdayCalendar, BIRTHDAY_CALENDAR_ID } from '../lib/birthday-calendar';
import { moveCalendar } from '../lib/calendar-sort';
import { useContactsStore } from '../stores/contacts-store';
import { useLocaleStore } from '../stores/locale-store';
import { useUserCalendarAddresses } from '../lib/calendar-user-addresses';
import { useCalendarSubscriptionsStore } from '../stores/calendar-subscriptions-store';
import { startCalendarNotificationSync } from '../lib/calendar-notifications';
import { useCalendarReminderOpen } from '../lib/calendar-reminder-open';
import {
  parseCalendarLinkDate,
  usePendingCalendarDate,
  type CalendarDateLink,
} from '../navigation/pending-calendar-date';
import { shareEventICS } from '../lib/calendar-ics-export';
import * as Clipboard from 'expo-clipboard';
import type { Calendar, CalendarEvent } from '../api/types';
import { OrgAnnouncementBanner } from '../components/OrgAnnouncementBanner';
import { OfflineBanner } from '../components/OfflineBanner';

type ViewMode = 'month' | 'week' | '3day' | 'day' | 'agenda';

// The three-day grid scrolls through the same window of days as the day view.
function windowMode(mode: ViewMode): ScrollViewMode {
  return mode === '3day' ? 'day' : mode;
}

// A window without free scrolling: one period, the multi-day grid's days.
function fixedWindowFor(mode: ViewMode, anchor: Date, multiDays: number): ScrollWindowState {
  const state = fixedScrollWindowState(windowMode(mode), anchor);
  return mode === '3day' ? { ...state, after: multiDays - 1 } : state;
}
type PendingAction =
  | {
      kind: 'edit';
      event: CalendarEvent;
      updates: Partial<CalendarEvent>;
      calendarId: string;
      sendScheduling?: boolean;
      // The attendee rows and date changes the scope builds its write from.
      edit?: SeriesEdit;
    }
  | { kind: 'delete'; event: CalendarEvent }
  | {
      kind: 'rsvp';
      event: CalendarEvent;
      participantId: string;
      status: 'accepted' | 'declined' | 'tentative';
    }
  | null;

// Events are loaded this many days past either end of the visible window, so
// the next arrow press or edge usually finds them there already.
const RANGE_MARGIN_DAYS = 14;

// The month on screen; the year only when it isn't this year. Jalali
// months and years in Persian, as the webmail's toolbar shows them.
export function headerTitle(date: Date, locale: Locale, system: CalendarSystem): string {
  const sameYear = system.year(date) === system.year(displayNow());
  return monthTitle(date, system, locale, !sameYear);
}

export default function CalendarScreen() {
  const besideControls = useHeaderBesideWindowControls();
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const currentUserEmails = useUserCalendarAddresses();
  const resolveContactName = useContactNameResolver();
  const { locale, system } = useCalendarLocale();
  const calendarDefaultView = useSettingsStore((s) => s.calendarDefaultView);
  const sharedCollectionDefaults = useSettingsStore((s) => s.sharedCollectionDefaults);
  const loginAccountId = useAuthStore((s) => s.activeAccountId);
  const calendarShowTimeInMonth = useSettingsStore((s) => s.calendarShowTimeInMonth);
  const showTasksOnCalendar = useSettingsStore((s) => s.showTasksOnCalendar);
  const calendarFirstDayOfWeek = useSettingsStore((s) => s.calendarFirstDayOfWeek);
  const calendarShowWeekNumbers = useSettingsStore((s) => s.calendarShowWeekNumbers);
  const calendarFreeScroll = useSettingsStore((s) => s.calendarFreeScroll);
  const calendarTimeFormat = useSettingsStore((s) => s.calendarTimeFormat);
  const showBirthdayCalendar = useSettingsStore((s) => s.showBirthdayCalendar);
  const birthdayCalendarColor = useSettingsStore((s) => s.birthdayCalendarColor);
  const enableCalendarTasks = useSettingsStore((s) => s.enableCalendarTasks);
  const sharedCalendarColors = useSettingsStore((s) => s.sharedCalendarColors);
  const setSharedCalendarColor = useSettingsStore((s) => s.setSharedCalendarColor);
  const removeSharedCalendarColor = useSettingsStore((s) => s.removeSharedCalendarColor);
  const contacts = useContactsStore((s) => s.contacts);
  const calendarTimeZone = useSettingsStore((s) => s.calendarTimeZone);

  const { width: windowWidth } = useWindowDimensions();
  const isPhone = windowWidth < 600;
  // "Today" is the day on a clock in the calendar's time zone.
  const [selectedDate, setSelectedDate] = React.useState(displayNow);
  const initialViewMode: ViewMode =
    calendarDefaultView === 'week' || calendarDefaultView === 'day' || calendarDefaultView === 'agenda'
      ? calendarDefaultView
      : isPhone
        ? 'agenda'
        : 'month';
  const [viewMode, setViewMode] = React.useState<ViewMode>(initialViewMode);

  // Scroll window (#759, webmail calendar-app): every view shows a window of
  // days around the day the user navigated to (the "focus"). With free
  // scrolling (the default) the views scroll continuously: reaching an edge
  // widens that side and only the new days are fetched. Otherwise a view
  // shows exactly one period. Navigation moves the focus and, when that
  // leaves the window, starts a fresh window there.
  const windowOptions = React.useMemo<ScrollWindowOptions>(
    () => ({ weekStartsOn: calendarFirstDayOfWeek, calendarSystem: system }),
    [calendarFirstDayOfWeek, system],
  );
  const [focus, setFocus] = React.useState<CalendarFocus>(() => ({ date: displayNow(), nonce: 0 }));
  // The day the scrolled view shows at its top, while it differs from the focus.
  const [visibleDate, setVisibleDate] = React.useState<Date | null>(null);
  const [windowState, setWindowState] = React.useState<ScrollWindowState>(
    () => freshScrollWindowState(initialViewMode, displayNow()),
  );
  // The sideways-scrolling week and day grids assume a left-to-right strip;
  // right-to-left layouts keep them paged.
  // Wider windows show more days in the multi-day view.
  const multiDays = multiDayCount(windowWidth);
  const freeScroll =
    calendarFreeScroll
    && ((viewMode !== 'week' && viewMode !== '3day' && viewMode !== 'day') || !I18nManager.isRTL);
  const focusKey = dayKey(focus.date);
  const activeWindowState = React.useMemo(
    () =>
      freeScroll
        ? normalizeScrollWindowState(windowState, windowMode(viewMode), parseDayKey(focusKey))
        : fixedWindowFor(viewMode, parseDayKey(focusKey), multiDays),
    [freeScroll, windowState, viewMode, focusKey, multiDays],
  );
  React.useEffect(() => {
    if (freeScroll && activeWindowState !== windowState) setWindowState(activeWindowState);
  }, [freeScroll, activeWindowState, windowState]);
  const scrollWindow = React.useMemo(
    () => computeScrollWindow(activeWindowState, windowOptions),
    [activeWindowState, windowOptions],
  );
  // Changes whenever a fresh window starts; the views remount on it.
  const windowKey = `${viewMode}:${activeWindowState.anchorKey}`;
  const loadRange = React.useMemo(() => {
    const { after, before } = scrollWindowLoadRange(scrollWindow, RANGE_MARGIN_DAYS);
    return { after: after.toISOString(), before: before.toISOString() };
  }, [scrollWindow]);

  const [detailEvent, setDetailEvent] = React.useState<CalendarEvent | null>(null);
  const [searchVisible, setSearchVisible] = React.useState(false);
  const [modalEvent, setModalEvent] = React.useState<CalendarEvent | null>(null);
  const [modalEdits, setModalEdits] = React.useState<UnsavedEdits | null>(null);
  const [modalDate, setModalDate] = React.useState<Date | undefined>(undefined);
  const [modalVisible, setModalVisible] = React.useState(false);
  // The "New event" block a tap on an empty slot leaves: gone once the
  // editor opens or closes, or the user leaves the tab.
  const [slotDraftReset, setSlotDraftReset] = React.useState(0);
  React.useEffect(() => {
    setSlotDraftReset((n) => n + 1);
  }, [modalVisible]);
  useFocusEffect(
    React.useCallback(() => () => setSlotDraftReset((n) => n + 1), []),
  );
  const [pendingAction, setPendingAction] = React.useState<PendingAction>(null);
  const [tasksVisible, setTasksVisible] = React.useState(false);
  const [importVisible, setImportVisible] = React.useState(false);
  const [subscriptionsVisible, setSubscriptionsVisible] = React.useState(false);

  const hydrate = useCalendarStore((s) => s.hydrate);
  const fetchCalendarsAction = useCalendarStore((s) => s.fetchCalendars);
  const refresh = useCalendarStore((s) => s.refresh);
  const createEvent = useCalendarStore((s) => s.createEvent);
  const updateEvent = useCalendarStore((s) => s.updateEvent);
  const deleteEvent = useCalendarStore((s) => s.deleteEvent);
  const getMasterEvent = useCalendarStore((s) => s.getMasterEvent);
  const rsvpEvent = useCalendarStore((s) => s.rsvpEvent);
  const importEvents = useCalendarStore((s) => s.importEvents);
  const tasks = useCalendarStore((s) => s.tasks);
  const createTask = useCalendarStore((s) => s.createTask);
  const toggleTaskComplete = useCalendarStore((s) => s.toggleTaskComplete);
  const updateTask = useCalendarStore((s) => s.updateTask);
  const deleteTask = useCalendarStore((s) => s.deleteTask);
  // Task to open in the tasks sheet when a task chip on the grid is tapped.
  const [tasksInitialId, setTasksInitialId] = React.useState<string | null>(null);
  // A tapped reminder notification opens its event or task here.
  // Set to jumpTo below; a reminder resolves asynchronously.
  const jumpToRef = React.useRef<(date: Date) => void>(() => {});
  useCalendarReminderOpen({
    onEvent: (event) => {
      setDetailEvent(event);
      // Its day comes into view behind the sheet.
      const start = getEventStartDate(event);
      if (!isNaN(start.getTime())) jumpToRef.current(start);
    },
    onTask: (id) => { setTasksInitialId(id); setTasksVisible(true); },
  });
  const toggleCalendarVisibility = useCalendarStore((s) => s.toggleCalendarVisibility);
  const setDefaultCalendar = useCalendarStore((s) => s.setDefaultCalendar);
  const createCalendar = useCalendarStore((s) => s.createCalendar);
  const updateCalendar = useCalendarStore((s) => s.updateCalendar);
  const reorderCalendars = useCalendarStore((s) => s.reorderCalendars);
  const removeCalendar = useCalendarStore((s) => s.removeCalendar);
  const clearCalendarEvents = useCalendarStore((s) => s.clearCalendarEvents);
  const shareCalendar = useCalendarStore((s) => s.shareCalendar);
  // Calendar management sheets (create / edit / share) opened from the drawer.
  const [calendarEditTarget, setCalendarEditTarget] = React.useState<
    { mode: 'create' } | { mode: 'edit'; calendar: Calendar } | null
  >(null);
  const [shareTarget, setShareTarget] = React.useState<Calendar | null>(null);
  const syncDueSubscriptions = useCalendarSubscriptionsStore((s) => s.syncDue);
  const storeCalendars = useCalendarStore((s) => s.calendars);
  const taskOnlyCalendarIds = useCalendarStore((s) => s.taskOnlyCalendarIds);
  const hiddenCalendarIds = useCalendarStore((s) => s.hiddenCalendarIds);
  const loading = useCalendarStore((s) => s.loading);
  const error = useCalendarStore((s) => s.error);
  const storeEvents = useCalendarStore((s) => s.events);
  const loadedRange = useCalendarStore((s) => s.loadedRange);
  // The days of the window whose events are in (the agenda lists no day it
  // hasn't fetched).
  const loadedWindow = React.useMemo(
    () => loadedPartOfWindow(scrollWindow, loadedRange?.after, loadedRange?.before),
    [scrollWindow, loadedRange],
  );

  // The birthday calendar is a client-side virtual calendar: its events are
  // generated from contacts for the visible range and merged in alongside the
  // server calendars. Toggling it on/off is instant (no refetch).
  const birthdayEvents = React.useMemo(() => {
    if (!showBirthdayCalendar) return [];
    return generateBirthdayEvents(contacts, loadRange.after, loadRange.before);
  }, [showBirthdayCalendar, contacts, loadRange]);

  // Per-viewer recolor (#345): shared calendars get the viewer's local color
  // override applied before anything renders. Personal calendars pass through.
  const displayCalendars = React.useMemo(
    () => applySharedCalendarColors(storeCalendars, sharedCalendarColors),
    [storeCalendars, sharedCalendarColors],
  );

  // Auto-assign a not-yet-used palette color to any freshly shared calendar
  // without a server colour, so multiple shared calendars don't collide on
  // one color (#1414: one with a server colour keeps it). Runs once per
  // calendar, and the user can still overwrite it from the sidebar.
  React.useEffect(() => {
    const assigned = autoAssignSharedCalendarColors(storeCalendars, sharedCalendarColors);
    for (const [key, color] of Object.entries(assigned)) setSharedCalendarColor(key, color);
  }, [storeCalendars, sharedCalendarColors, setSharedCalendarColor]);

  const allCalendars = React.useMemo(
    () => (showBirthdayCalendar ? [...displayCalendars, createBirthdayCalendar(undefined, birthdayCalendarColor)] : displayCalendars),
    [displayCalendars, showBirthdayCalendar, birthdayCalendarColor],
  );
  // Tasks with a due date are overlaid on the grid as chips (webmail's
  // showTasksOnCalendar), a repeating one on every day it is due; tapping one
  // opens the tasks sheet on that task, or offers to tick that one day.
  const taskChipSet = React.useMemo(() => {
    if (!enableCalendarTasks || !showTasksOnCalendar) return { events: [] as CalendarEvent[], targets: new Map() };
    // Only tasks in a calendar or task list the drawer has ticked (#1589).
    return taskChips(visibleTasks(tasks, hiddenCalendarIds), new Date(loadRange.after), new Date(loadRange.before));
  }, [tasks, enableCalendarTasks, showTasksOnCalendar, loadRange, hiddenCalendarIds]);
  const taskEvents = taskChipSet.events;
  const allEvents = React.useMemo(
    () => (birthdayEvents.length > 0 || taskEvents.length > 0
      ? [...storeEvents, ...birthdayEvents, ...taskEvents]
      : storeEvents),
    [storeEvents, birthdayEvents, taskEvents],
  );

  // VTODO-only task lists (Todoist imports, per-project Thunderbird task
  // lists) are sibling CalDAV collections that Calendar/get returns alongside
  // event calendars. Their contents surface in the Tasks sheet, so keep them
  // out of the calendar drawer and out of the event/import calendar pickers —
  // listing them as calendars just produces duplicate/confusing entries. (#28)
  const eventCalendars = React.useMemo(() => {
    if (taskOnlyCalendarIds.length === 0) return allCalendars;
    const taskOnly = new Set(taskOnlyCalendarIds);
    return allCalendars.filter((cal) => !taskOnly.has(cal.id));
  }, [allCalendars, taskOnlyCalendarIds]);
  const chosenDefaultId = React.useMemo(
    () => chosenSharedDefault('calendar', eventCalendars, loginAccountId, sharedCollectionDefaults)?.id,
    [eventCalendars, loginAccountId, sharedCollectionDefaults],
  );

  // Task lists go below the calendars in the drawer while their tasks are on
  // the grid (#1589).
  const drawerTaskLists = React.useMemo(() => {
    if (!enableCalendarTasks || !showTasksOnCalendar || taskOnlyCalendarIds.length === 0) return [];
    const taskOnly = new Set(taskOnlyCalendarIds);
    return allCalendars.filter((cal) => taskOnly.has(cal.id));
  }, [allCalendars, taskOnlyCalendarIds, enableCalendarTasks, showTasksOnCalendar]);

  // The Tasks sheet keeps the full list but with task lists sorted first, so
  // its create-picker (which defaults to the first writable calendar) targets
  // a dedicated task list when the account has one.
  const taskSheetCalendars = React.useMemo(() => {
    if (taskOnlyCalendarIds.length === 0) return allCalendars;
    const taskOnly = new Set(taskOnlyCalendarIds);
    return [...allCalendars].sort(
      (a, b) => Number(taskOnly.has(b.id)) - Number(taskOnly.has(a.id)),
    );
  }, [allCalendars, taskOnlyCalendarIds]);

  const calendars = React.useMemo(
    () => allCalendars.filter((c) => !hiddenCalendarIds.includes(c.id)),
    [allCalendars, hiddenCalendarIds],
  );
  const events = React.useMemo(() => {
    if (hiddenCalendarIds.length === 0) return allEvents;
    const hidden = new Set(hiddenCalendarIds);
    return allEvents.filter((e) => {
      const ids = Object.keys(e.calendarIds || {});
      if (ids.length === 0) return true;
      return ids.some((id) => !hidden.has(id));
    });
  }, [allEvents, hiddenCalendarIds]);
  // Pre-index events by day once. Child views do O(1) map lookups per cell
  // instead of re-filtering the full event list with parseISO per day.
  // The days events fall on depend on the calendar's time zone too.
  const eventsByDay = React.useMemo(
    () => buildEventDayIndex(events),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [events, calendarTimeZone],
  );

  // A new calendar time zone also changes how the server reads floating
  // times and the range bounds: reload what is loaded.
  const loadedTimeZoneRef = React.useRef(calendarTimeZone);
  React.useEffect(() => {
    if (loadedTimeZoneRef.current === calendarTimeZone) return;
    loadedTimeZoneRef.current = calendarTimeZone;
    void refresh();
  }, [calendarTimeZone, refresh]);

  React.useEffect(() => {
    void hydrate();
    void fetchCalendarsAction();
    // Reminders already sync from launch; opening the calendar may also ask
    // for notification permission.
    startCalendarNotificationSync({ askPermission: true });
  }, [hydrate, fetchCalendarsAction]);

  // Refresh iCal subscriptions whose interval elapsed: on mount and whenever
  // the app returns to the foreground (like the webmail's periodic refresh).
  React.useEffect(() => {
    void syncDueSubscriptions();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void syncDueSubscriptions();
    });
    return () => sub.remove();
  }, [syncDueSubscriptions]);

  // Load the window's events: one fetch at a time, and only the days not
  // loaded yet (calendar-store extendRange). `loadingEdge` is the side the
  // last extension asked for, until the wider window is in.
  const [rangeLoading, setRangeLoading] = React.useState(false);
  const [loadingEdge, setLoadingEdge] = React.useState<'start' | 'end' | null>(null);
  const [rangeLoader] = React.useState(() =>
    createRangeLoader(
      (range) => useCalendarStore.getState().extendRange(range.after, range.before),
      (busy) => {
        setRangeLoading(busy);
        if (!busy) setLoadingEdge(null);
      },
    ),
  );
  // Ask again whenever the loaded range changes without covering the
  // window: a refresh that started before an extension landed writes the
  // smaller range back. A failed extension is retried by the next refresh
  // (pull, push, reconnect) or when calendars arrive after sign-in. A
  // covered window costs nothing (extendRange returns at once).
  React.useEffect(() => {
    if (coversRange(useCalendarStore.getState().loadedRange, loadRange) && !rangeLoader.isBusy()) {
      // The wider window is in already: the next extension may start.
      setLoadingEdge(null);
      return;
    }
    void rangeLoader.request(loadRange);
  }, [rangeLoader, loadRange, loadedRange, storeCalendars]);

  const jumpTo = React.useCallback(
    (date: Date) => {
      setSelectedDate(date);
      setVisibleDate(null);
      setFocus((prev) => ({ date, nonce: prev.nonce + 1 }));
      setWindowState((prev) => windowStateForJump(prev, windowMode(viewMode), date, windowOptions));
    },
    [viewMode, windowOptions],
  );
  jumpToRef.current = jumpTo;

  // The grids add their rows for the wider window right away (the events
  // follow); the agenda waits for one extension to load before the next.
  const extendWindow = React.useCallback(
    (side: 'before' | 'after') => {
      setLoadingEdge(side === 'before' ? 'start' : 'end');
      setWindowState((prev) =>
        growScrollWindow(normalizeScrollWindowState(prev, windowMode(viewMode), focus.date), side),
      );
    },
    [viewMode, focus.date],
  );
  const extendWindowStart = React.useCallback(() => extendWindow('before'), [extendWindow]);
  const extendWindowEnd = React.useCallback(() => extendWindow('after'), [extendWindow]);

  // The arrows step from what is on screen, which may have been scrolled
  // away from the focused day.
  const goPrev = React.useCallback(() => {
    const base = visibleDate ?? focus.date;
    jumpTo(
      viewMode === 'week' ? subWeeks(base, 1)
      : viewMode === '3day' ? subDays(base, multiDays)
      : viewMode === 'day' ? subDays(base, 1)
      : system.addMonths(base, -1),
    );
  }, [viewMode, visibleDate, focus.date, jumpTo, multiDays, system]);

  const goNext = React.useCallback(() => {
    const base = visibleDate ?? focus.date;
    jumpTo(
      viewMode === 'week' ? addWeeks(base, 1)
      : viewMode === '3day' ? addDays(base, multiDays)
      : viewMode === 'day' ? addDays(base, 1)
      : system.addMonths(base, 1),
    );
  }, [viewMode, visibleDate, focus.date, jumpTo, multiDays, system]);

  const goToday = React.useCallback(() => {
    jumpTo(displayNow());
  }, [jumpTo]);

  // Set when a day is opened from the month grid: the header then offers the
  // way back to the month in the menu's place, as the webmail does on a phone.
  const [returnToMonth, setReturnToMonth] = React.useState(false);

  // Switching views keeps the period on screen in view.
  const changeViewMode = React.useCallback(
    (mode: ViewMode) => {
      setReturnToMonth(false);
      if (mode === viewMode) return;
      const date = visibleDate ?? focus.date;
      setViewMode(mode);
      setVisibleDate(null);
      setFocus((prev) => ({ date, nonce: prev.nonce + 1 }));
      setWindowState(freshScrollWindowState(windowMode(mode), date));
    },
    [viewMode, visibleDate, focus.date],
  );

  // A `/calendar/<view>/<date>` link (webmail applyCalendarDeepLink): the
  // view it names, on the day it names. Without a view the view on screen
  // stays; `tasks`, a view the phone has as a sheet, opens the task list.
  const applyDateLink = React.useCallback(
    (link: CalendarDateLink) => {
      if (link.view === 'tasks') {
        if (enableCalendarTasks) {
          setTasksInitialId(null);
          setTasksVisible(true);
        }
      }
      const mode: ViewMode = link.view && link.view !== 'tasks' ? link.view : viewMode;
      const date = parseCalendarLinkDate(link.date);
      if (!date) {
        changeViewMode(mode);
        return;
      }
      setSelectedDate(date);
      setReturnToMonth(false);
      setVisibleDate(null);
      setFocus((prev) => ({ date, nonce: prev.nonce + 1 }));
      setWindowState((prev) =>
        mode === viewMode
          ? windowStateForJump(prev, windowMode(mode), date, windowOptions)
          : freshScrollWindowState(windowMode(mode), date),
      );
      setViewMode(mode);
    },
    [enableCalendarTasks, viewMode, changeViewMode, windowOptions],
  );
  const pendingDateLink = usePendingCalendarDate((s) => s.link);
  React.useEffect(() => {
    if (!pendingDateLink) return;
    const link = usePendingCalendarDate.getState().consume();
    if (link) applyDateLink(link);
  }, [pendingDateLink, applyDateLink]);

  // The views, listed at the top of the drawer.
  const viewOptions = React.useMemo<DrawerViewOption[]>(
    () => [
      { key: 'agenda', label: t('calendar.views.schedule', 'Schedule'), Icon: LayoutList },
      { key: 'day', label: t('calendar.views.day', 'Day'), Icon: Columns1 },
      {
        key: '3day',
        label: multiDays === 3
          ? t('calendar.views.three_days', '3 days')
          : t('calendar.views.n_days', '{count, plural, one {# day} other {# days}}', { count: multiDays }),
        Icon: Columns3,
      },
      { key: 'week', label: t('calendar.views.week', 'Week'), Icon: Columns3 },
      { key: 'month', label: t('calendar.views.month', 'Month'), Icon: LayoutGrid },
    ],
    [t, multiDays],
  );

  // The month that drops down under the title; the title follows the month
  // swiped to while it is open.
  const [monthPanelOpen, setMonthPanelOpen] = React.useState(false);
  const [panelMonth, setPanelMonth] = React.useState<Date | null>(null);
  const toggleMonthPanel = React.useCallback(() => {
    setPanelMonth(null);
    setMonthPanelOpen((open) => !open);
  }, []);
  const handlePanelSelect = React.useCallback(
    (date: Date) => {
      setMonthPanelOpen(false);
      setPanelMonth(null);
      jumpTo(date);
    },
    [jumpTo],
  );

  // New tasks open the tasks sheet on an empty editor.
  const [newTask, setNewTask] = React.useState(false);
  const openNewTask = React.useCallback(() => {
    setTasksInitialId(null);
    setNewTask(true);
    setTasksVisible(true);
  }, []);

  // Picking a day only moves the selection; the view stays where it is.
  const handleSelectDate = React.useCallback((date: Date) => {
    setSelectedDate(date);
  }, []);

  // A day in the month grid or a day header in the week grids opens that
  // day, as in Google Calendar.
  const openDay = React.useCallback((date: Date) => {
    setReturnToMonth(viewMode === 'month');
    setSelectedDate(date);
    setViewMode('day');
    setVisibleDate(null);
    setFocus((prev) => ({ date, nonce: prev.nonce + 1 }));
    setWindowState(freshScrollWindowState('day', date));
  }, [viewMode]);

  // Back to the month of the day on screen; Android's back does the same.
  const showBackToMonth = returnToMonth && viewMode === 'day';
  const backToMonth = React.useCallback(() => changeViewMode('month'), [changeViewMode]);
  useBackWhileFocused(showBackToMonth, backToMonth);

  const openCreate = React.useCallback((date?: Date) => {
    setModalEvent(null);
    setModalEdits(null);
    setModalDate(date);
    setModalVisible(true);
  }, []);

  // The store flips the checkbox optimistically and reverts it when the
  // server refuses; say so instead of leaving the user guessing.
  const handleToggleTask = React.useCallback(
    (id: string, recurrenceId?: string) => {
      toggleTaskComplete(id, recurrenceId).catch((err: unknown) => {
        Alert.alert(
          t('calendar.tasks.update_error', 'Failed to update task'),
          err instanceof Error ? err.message : undefined,
        );
      });
    },
    [toggleTaskComplete, t],
  );

  // Task chips route to the tasks sheet; a repeating task's day offers to
  // tick just that day first. Everything else opens the detail sheet.
  const handleSelectEvent = React.useCallback((event: CalendarEvent) => {
    if (event.id.startsWith(TASK_CHIP_ID_PREFIX)) {
      const target = taskChipSet.targets.get(event.id);
      const openTask = () => {
        setTasksInitialId(target?.taskId ?? event.id.slice(TASK_CHIP_ID_PREFIX.length));
        setTasksVisible(true);
      };
      if (!target?.recurrenceId) {
        openTask();
        return;
      }
      const occurrence = target.recurrenceId;
      Alert.alert(event.title || t('calendar.tasks.no_title', '(No title)'), undefined, [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        { text: t('calendar.tasks.open_task', 'Open task'), onPress: openTask },
        {
          text: target.completed
            ? t('calendar.tasks.mark_occurrence_open', 'Mark this day as not done')
            : t('calendar.tasks.mark_occurrence_done', 'Mark this day as done'),
          onPress: () => handleToggleTask(target.taskId, occurrence),
        },
      ]);
      return;
    }
    setDetailEvent(event);
  }, [taskChipSet, t, handleToggleTask]);

  // The "+" button starts on a day the view shows (#139): swiping the grid
  // moves what is on screen, not the selection.
  const monthRowsRef = React.useRef<DayRange | null>(null);
  const handleMonthRows = React.useCallback((rows: DayRange) => {
    monthRowsRef.current = rows;
  }, []);
  const openCreateOnShownDay = React.useCallback(() => {
    // Only the scrolling views report a day; one left over from before
    // free scrolling was turned off is not on screen.
    const scrolledTo = freeScroll ? visibleDate : null;
    const shown = shownDays(viewMode, scrolledTo ?? focus.date, scrolledTo !== null, {
      multiDays,
      weekStartsOn: calendarFirstDayOfWeek,
      calendarSystem: system,
      monthRows: freeScroll ? monthRowsRef.current : null,
    });
    openCreate(newEventStart(selectedDate, shown, displayNow()));
  }, [
    viewMode, freeScroll, visibleDate, focus.date, multiDays, calendarFirstDayOfWeek, system, selectedDate,
    openCreate,
  ]);

  const openEditDirect = React.useCallback((event: CalendarEvent) => {
    setModalEvent(event);
    setModalEdits(null);
    setModalDate(undefined);
    setModalVisible(true);
  }, []);

  // Client-side iCal subscriptions mirror a remote feed into a local
  // calendar; edits there would be wiped by the next sync, so they're
  // read-only targets everywhere (#762).
  const subscriptions = useCalendarSubscriptionsStore((s) => s.subscriptions);
  const isSubscriptionCalendar = React.useCallback(
    (calendarId: string) => subscriptions.some((s) => s.calendarId === calendarId),
    [subscriptions],
  );

  const isReadOnlyEvent = React.useCallback(
    (event: CalendarEvent) =>
      !!event.calendarIds?.[BIRTHDAY_CALENDAR_ID] ||
      Object.keys(event.calendarIds ?? {}).some(isSubscriptionCalendar),
    [isSubscriptionCalendar],
  );

  // Editing a series member opens the editor directly; the this/future/all
  // scope question is asked on save (like webmail), once we know the edits.
  const handleEditFromDetail = React.useCallback((event: CalendarEvent) => {
    if (isReadOnlyEvent(event)) { setDetailEvent(null); return; }
    setDetailEvent(null);
    openEditDirect(event);
  }, [openEditDirect, isReadOnlyEvent]);

  const reportError = React.useCallback(
    (err: unknown) => {
      // The account changed under the write: nothing failed in the account
      // shown now, and the previous one shows what got in when it is back.
      if (err instanceof CalendarAccountChangedError) return;
      Alert.alert(
        t('calendar.notifications.event_error', 'Something went wrong'),
        err instanceof Error ? err.message : undefined,
      );
    },
    [t],
  );

  // A single event is gone for good once deleted; ask first, as the
  // recurrence-scope dialog already does for a series.
  const confirmDeleteEvent = React.useCallback((event: CalendarEvent) => {
    Alert.alert(
      t('calendar.detail.delete_confirm', 'Delete this event?'),
      event.title || undefined,
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('calendar.recurrence_scope.delete', 'Delete'),
          style: 'destructive',
          onPress: () => { deleteEvent(event.id).catch(reportError); },
        },
      ],
    );
  }, [deleteEvent, reportError, t]);

  const handleDeleteFromDetail = React.useCallback((event: CalendarEvent) => {
    if (isReadOnlyEvent(event)) { setDetailEvent(null); return; }
    setDetailEvent(null);
    if (isRecurringSeriesMember(event)) {
      setPendingAction({ kind: 'delete', event });
    } else {
      confirmDeleteEvent(event);
    }
  }, [confirmDeleteEvent, isReadOnlyEvent]);

  // Send an answer and show it in the open detail sheet. 'occurrence'
  // answers just that occurrence of a series.
  const submitRsvp = React.useCallback(
    async (
      ev: CalendarEvent,
      participantId: string,
      status: 'accepted' | 'declined' | 'tentative',
      scope: 'occurrence' | 'series',
    ) => {
      await rsvpEvent(ev.id, participantId, status, buildReplyTo(ev), undefined, scope);
      setDetailEvent((cur) =>
        cur && cur.id === ev.id && cur.participants?.[participantId]
          ? {
              ...cur,
              participants: {
                ...cur.participants,
                [participantId]: { ...cur.participants[participantId], participationStatus: status },
              },
            }
          : cur,
      );
    },
    [rsvpEvent],
  );

  // Open the editor again on the edits of a repeating event that were not
  // saved. The stored event stays next to them: the next save compares with it.
  const reopenEditor = React.useCallback((pending: UnsavedEdits & { event: CalendarEvent }) => {
    const event = withLoadedId(pending.event, useCalendarStore.getState().events);
    if (!event) {
      toast.error(new OccurrenceNotFoundAgainError().message);
      return;
    }
    setModalEvent(event);
    setModalEdits(pending);
    setModalVisible(true);
  }, []);

  const handleScopeSelect = React.useCallback(
    async (scope: RecurrenceEditScope) => {
      const action = pendingAction;
      setPendingAction(null);
      if (!action) return;
      const { event } = action;
      if (action.kind === 'rsvp') {
        try {
          await submitRsvp(event, action.participantId, action.status, scope === 'this' ? 'occurrence' : 'series');
        } catch (err) {
          Alert.alert(
            t('calendar.notifications.rsvp_error', 'Failed to update response'),
            participantLimitMessage(err, t) ?? (err instanceof Error ? err.message : undefined),
          );
        }
        return;
      }
      const origin = { login: useAuthStore.getState().activeAccountId, epoch: currentStoreEpoch() };
      const sameLogin = () => isSameLoginEpoch(origin.login, origin.epoch, useAuthStore.getState().activeAccountId);
      // lib/recurrence-scope-edit: which occurrences change, and how the
      // series, its overrides and its attendees follow.
      const write = async (sendScheduling: boolean) => {
        let target = event;
        if (action.kind === 'edit' && action.sendScheduling && !sendScheduling) {
          // Again, without the invitations: the refused save may have left
          // the occurrence under another id.
          await refresh().catch(() => undefined);
          if (!sameLogin()) throw new CalendarAccountChangedError();
          const loaded = withLoadedId(event, useCalendarStore.getState().events);
          if (!loaded) throw new OccurrenceNotFoundAgainError();
          target = loaded;
        }
        const done = action.kind === 'edit'
          ? await saveOccurrenceEdit(scope, {
            event: target,
            updates: action.updates,
            editor: action.edit,
            calendarId: action.calendarId,
            sendScheduling,
            userEmails: currentUserEmails,
            resolveName: resolveContactName,
          }, { updateEvent, createEvent, getMasterEvent, operationScope: calendarOperationScope })
          : await deleteOccurrence(scope, { event, userEmails: currentUserEmails }, {
            updateEvent, deleteEvent, getMasterEvent, operationScope: calendarOperationScope,
          });
        if (!done) throw new Error('Master event not found');
      };
      try {
        const saved = await saveOfferingWithoutInvitations(write, action.kind === 'edit' && !!action.sendScheduling, t);
        if (!saved && action.kind === 'edit') {
          await refresh().catch(() => undefined);
          if (sameLogin()) reopenEditor(action);
          return;
        }
      } catch (err) {
        // The account changed under the edit: it stopped there (see reportError).
        if (err instanceof CalendarAccountChangedError) return;
        const refreshed = refresh().catch(() => undefined);
        // Back to the editor, with the edits in it and the ids of the refresh
        // - which offline can take long to give up.
        const keepEditing = async (edit: UnsavedEdits & { event: CalendarEvent }) => {
          await Promise.race([refreshed, new Promise((resolve) => setTimeout(resolve, 3000))]);
          if (sameLogin()) reopenEditor(edit);
        };
        Alert.alert(
          t('calendar.notifications.event_error', 'Something went wrong'),
          participantLimitMessage(err, t) ?? (err instanceof Error ? err.message : undefined),
          action.kind === 'edit'
            ? [{ text: t('calendar.discard.keep', 'Keep editing'), onPress: () => { void keepEditing(action); } }]
            : undefined,
        );
        return;
      }
      try {
        await refresh();
      } catch {
        // Best effort — the next navigation refetches anyway.
      }
    },
    [
      pendingAction, updateEvent, deleteEvent, createEvent, getMasterEvent, refresh,
      submitRsvp, t, currentUserEmails, resolveContactName, reopenEditor,
    ],
  );

  const handleSave = React.useCallback(
    async (
      data: Partial<CalendarEvent>,
      calendarId: string,
      options?: { sendSchedulingMessages?: boolean; edit?: SeriesEdit },
    ) => {
      const sendScheduling = options?.sendSchedulingMessages;
      if (modalEvent) {
        const updates: Partial<CalendarEvent> = { ...data };
        // Moving the event to another calendar: the store remaps the store id
        // onto the owning account's raw calendar id.
        if (calendarId && calendarId !== getPrimaryCalendarId(modalEvent)) {
          updates.calendarIds = { [calendarId]: true };
        }
        if (isRecurringSeriesMember(modalEvent)) {
          // Ask which occurrences the edit applies to; the actual write
          // happens in handleScopeSelect.
          setPendingAction({ kind: 'edit', event: modalEvent, updates, calendarId, sendScheduling, edit: options?.edit });
          return;
        }
        await updateEvent(modalEvent.id, updates, { sendSchedulingMessages: sendScheduling });
      } else {
        await createEvent(data, calendarId, { sendSchedulingMessages: sendScheduling });
      }
    },
    [modalEvent, createEvent, updateEvent],
  );

  // Cancelling "which occurrences?" after editing a recurring event goes back
  // to the editor with the edits still in it.
  const cancelScope = React.useCallback(() => {
    const pending = pendingAction;
    setPendingAction(null);
    if (pending?.kind !== 'edit') return;
    reopenEditor(pending);
  }, [pendingAction, reopenEditor]);

  const handleDeleteFromModal = React.useCallback(
    async (event: CalendarEvent) => {
      setModalVisible(false);
      if (isRecurringSeriesMember(event)) {
        setPendingAction({ kind: 'delete', event });
        return;
      }
      confirmDeleteEvent(event);
    },
    [confirmDeleteEvent],
  );

  const onRefresh = React.useCallback(() => refresh(), [refresh]);

  const handleDeleteTask = React.useCallback(
    (id: string) => {
      const run = () => deleteTask(id).catch((err: unknown) => {
        Alert.alert(
          t('calendar.tasks.delete_error', 'Failed to delete task'),
          err instanceof Error ? err.message : undefined,
        );
      });
      Alert.alert(t('calendar.tasks.delete_confirm', 'Delete this task?'), undefined, [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        { text: t('calendar.tasks.delete', 'Delete'), style: 'destructive', onPress: () => { void run(); } },
      ]);
    },
    [deleteTask, t],
  );

  // A quick note from the detail sheet goes under the description with a
  // time stamp (webmail's handleSaveNoteFromDetail).
  const handleSaveNoteFromDetail = React.useCallback(
    async (event: CalendarEvent, note: string) => {
      // An HTML description gets the note as HTML and stays text/html.
      const fields = appendEventNote(event, note, displayNow());
      try {
        await updateEvent(event.id, fields);
        setDetailEvent((current) => (current?.id === event.id ? { ...current, ...fields } : current));
        toast.success(t('calendar.detail.note_saved', 'Note saved'));
        return true;
      } catch (err) {
        reportError(err);
        return false;
      }
    },
    [updateEvent, reportError, t],
  );

  // Clone the event one day later and open it in the editor (webmail's
  // handleDuplicateFromDetail).
  const handleDuplicateFromDetail = React.useCallback(
    async (event: CalendarEvent) => {
      setDetailEvent(null);
      const data = duplicateEventData(event);
      const calendarId = getPrimaryCalendarId(event) || '';
      try {
        const created = await createEvent(data, calendarId);
        const stored = useCalendarStore.getState().events.find((e) => e.id === created.id) ?? created;
        openEditDirect(stored);
      } catch (err) {
        reportError(err);
      }
    },
    [createEvent, openEditDirect, reportError],
  );

  const handleExportFromDetail = React.useCallback(
    async (event: CalendarEvent) => {
      try {
        // An occurrence is exported as its series, with the series' own start.
        const series = isRecurringSeriesMember(event) ? await getMasterEvent(event) : null;
        await shareEventICS(series ?? event);
      } catch (err) {
        reportError(err);
      }
    },
    [getMasterEvent, reportError],
  );

  const handleCopyLink = React.useCallback(
    (_event: CalendarEvent, link: string) => {
      Clipboard.setStringAsync(link).catch(reportError);
    },
    [reportError],
  );

  const handleCalendarEditSave = React.useCallback(
    async (values: CalendarEditValues) => {
      if (!calendarEditTarget) return;
      if (calendarEditTarget.mode === 'create') {
        await createCalendar(values.name, values.color, values.description);
      } else {
        // Only what the user changed: an untouched colour another client
        // wrote may be one Stalwart 1.0 refuses.
        const changes: CalendarUpdates = changedCalendarFields(calendarEditTarget.calendar, values);
        // The default reminders come only when the user changed them.
        if (values.defaultAlertsWithTime) changes.defaultAlertsWithTime = values.defaultAlertsWithTime;
        if (values.defaultAlertsWithoutTime) changes.defaultAlertsWithoutTime = values.defaultAlertsWithoutTime;
        if (Object.keys(changes).length > 0) await updateCalendar(calendarEditTarget.calendar.id, changes);
      }
    },
    [calendarEditTarget, createCalendar, updateCalendar],
  );

  const handleSetCalendarColor = React.useCallback(
    (cal: Calendar, color: string) => {
      if (cal.id === BIRTHDAY_CALENDAR_ID) {
        useSettingsStore.getState().updateSetting('birthdayCalendarColor', color);
        return;
      }
      if (cal.isShared) {
        // Per-viewer recolor (#345): the owner's colour is left alone.
        setSharedCalendarColor(sharedCalendarColorKey(cal), color);
        return;
      }
      updateCalendar(cal.id, { color }).catch(reportError);
    },
    [setSharedCalendarColor, updateCalendar, reportError],
  );

  const handleMoveCalendar = React.useCallback(
    (cal: Calendar, targetId: string) => {
      const orderedIds = moveCalendar(storeCalendars, cal.id, targetId);
      if (orderedIds) reorderCalendars(orderedIds).catch(reportError);
    },
    [storeCalendars, reorderCalendars, reportError],
  );

  const handleClearCalendar = React.useCallback(
    (cal: Calendar) => {
      Alert.alert(
        t('calendar.management.clear_title', 'Remove all events?'),
        t(
          'calendar.management.clear_description',
          'Every event in this calendar will be deleted. Events that also belong to another calendar are only unlinked.',
        ),
        [
          { text: t('common.cancel', 'Cancel'), style: 'cancel' },
          {
            text: t('calendar.management.clear_confirm', 'Remove all'),
            style: 'destructive',
            onPress: () => { clearCalendarEvents(cal.id).catch(reportError); },
          },
        ],
      );
    },
    [t, clearCalendarEvents, reportError],
  );

  const handleDeleteCalendar = React.useCallback(
    (cal: Calendar) => {
      Alert.alert(
        t('calendar.management.delete_title', 'Delete calendar?'),
        t(
          'calendar.management.delete_description',
          'The calendar and all of its events will be deleted. This cannot be undone.',
        ),
        [
          { text: t('common.cancel', 'Cancel'), style: 'cancel' },
          {
            text: t('common.delete', 'Delete'),
            style: 'destructive',
            onPress: () => { removeCalendar(cal.id).catch(reportError); },
          },
        ],
      );
    },
    [t, removeCalendar, reportError],
  );

  const selectDrawerView = useStableHandler((key: string) => {
    closeDrawer();
    setMonthPanelOpen(false);
    changeViewMode(key as ViewMode);
  });
  const refreshFromDrawer = useStableHandler(() => {
    closeDrawer();
    void onRefresh();
  });
  const openImport = useStableHandler(() => { closeDrawer(); setImportVisible(true); });
  const openSubscriptions = useStableHandler(() => { closeDrawer(); setSubscriptionsVisible(true); });
  const openCalendarCreate = useStableHandler(() => { closeDrawer(); setCalendarEditTarget({ mode: 'create' }); });
  const openCalendarEdit = useStableHandler((cal: Calendar) => {
    closeDrawer();
    setCalendarEditTarget({ mode: 'edit', calendar: cal });
  });
  const openCalendarShare = useStableHandler((cal: Calendar) => { closeDrawer(); setShareTarget(cal); });
  const handleSetDefaultCalendar = useStableHandler((cal: Calendar) => {
    rememberSharedDefault('calendar', cal, useAuthStore.getState().activeAccountId);
    if (!cal.isShared) setDefaultCalendar(cal.id).catch(reportError);
  });
  // Drop the local override; the auto-assign effect picks a fresh
  // unused color (so it never reverts to a collision).
  const handleResetCalendarColor = useStableHandler((cal: Calendar) => {
    removeSharedCalendarColor(sharedCalendarColorKey(cal));
  });

  const titleDate = (monthPanelOpen && panelMonth) || visibleDate || focus.date;
  const isStripEventHollow = React.useCallback(
    (event: CalendarEvent) =>
      isInactiveEvent(event, currentUserEmails) || gridReplyState(event, currentUserEmails) !== null,
    [currentUserEmails],
  );
  const handleStepWeek = React.useCallback(
    (days: number) => jumpTo(addDays(visibleDate || focus.date, days)),
    [jumpTo, visibleDate, focus.date],
  );

  const screen = (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <View style={besideControls(styles.header)}>
        {showBackToMonth ? (
          <Pressable
            onPress={backToMonth}
            hitSlop={8}
            style={headerLeadingButton}
            accessibilityRole="button"
            accessibilityLabel={t('calendar.back_to_month', 'Back to month')}
          >
            <ArrowLeft size={22} color={c.text} />
          </Pressable>
        ) : (
          <HeaderMenuButton
            onPress={() => openDrawer('calendar')}
            hitSlop={8}
            accessibilityLabel={t('calendar.nav_open_menu', 'Open menu')}
          />
        )}
        <Pressable
          onPress={toggleMonthPanel}
          style={styles.titleBtn}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={monthButtonAccessibilityLabel(titleDate, system, locale, t)}
          accessibilityState={{ expanded: monthPanelOpen }}
        >
          <Text style={styles.headerTitle} numberOfLines={1}>
            {headerTitle(titleDate, locale, system)}
          </Text>
          <View style={monthPanelOpen && styles.chevronOpen}>
            <ChevronDown size={18} color={c.textSecondary} />
          </View>
        </Pressable>
        <View style={styles.headerActions}>
          {loading && (
            <ActivityIndicator size="small" color={c.textMuted} style={styles.headerSpinner} />
          )}
          <Pressable
            style={styles.headerBtn}
            onPress={() => {
              setMonthPanelOpen(false);
              setSearchVisible(true);
            }}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('calendar.search.title', 'Search events')}
          >
            <Search size={20} color={c.text} />
          </Pressable>
          {/* Without free scrolling the views don't swipe: keep arrows. */}
          {!freeScroll && (
            <>
              <Pressable
                onPress={goPrev}
                style={styles.headerBtn}
                hitSlop={4}
                accessibilityRole="button"
                accessibilityLabel={t('calendar.nav_prev', 'Previous')}
              >
                <ChevronLeft size={22} color={c.text} />
              </Pressable>
              <Pressable
                onPress={goNext}
                style={styles.headerBtn}
                hitSlop={4}
                accessibilityRole="button"
                accessibilityLabel={t('calendar.nav_next', 'Next')}
              >
                <ChevronRight size={22} color={c.text} />
              </Pressable>
            </>
          )}
          <Pressable
            style={styles.headerBtn}
            onPress={() => {
              setMonthPanelOpen(false);
              goToday();
            }}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('calendar.events.go_to_today', 'Go to today')}
          >
            <CalendarIcon size={24} color={c.text} />
            <Text style={styles.todayIconText} allowFontScaling={false}>
              {dayNumberLabel(displayNow(), system)}
            </Text>
          </Pressable>
          {enableCalendarTasks && (
            <Pressable
              style={styles.headerBtn}
              onPress={() => setTasksVisible(true)}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={t('calendar.views.tasks', 'Tasks')}
            >
              <ListChecks size={22} color={c.text} />
            </Pressable>
          )}
        </View>
      </View>
      <OfflineBanner />
      <OrgAnnouncementBanner />

      {monthPanelOpen && (
        <MonthDropdown
          month={titleDate}
          selectedDate={selectedDate}
          eventsByDay={eventsByDay}
          calendars={calendars}
          weekStartsOn={calendarFirstDayOfWeek}
          onMonthChange={setPanelMonth}
          onSelectDate={handlePanelSelect}
        />
      )}

      {error && (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      )}

      <View style={styles.content}>
        {viewMode === 'month' && freeScroll && (
          <MonthScrollView
            key={windowKey}
            focus={focus}
            window={scrollWindow}
            onExtendStart={scrollWindow.canExtendStart ? extendWindowStart : undefined}
            onExtendEnd={scrollWindow.canExtendEnd ? extendWindowEnd : undefined}
            onVisibleDateChange={setVisibleDate}
            onVisibleRowsChange={handleMonthRows}
            selectedDate={selectedDate}
            events={events}
            eventsByDay={eventsByDay}
            calendars={calendars}
            weekStartsOn={calendarFirstDayOfWeek}
            showWeekNumbers={calendarShowWeekNumbers}
            showTimeInMonthView={calendarShowTimeInMonth}
            timeFormat={calendarTimeFormat}
            currentUserEmails={currentUserEmails}
            onSelectDate={openDay}
            onLongPressDate={openCreate}
          />
        )}
        {viewMode === 'month' && !freeScroll && (
          <MonthView
            currentDate={focus.date}
            selectedDate={selectedDate}
            events={events}
            eventsByDay={eventsByDay}
            calendars={calendars}
            weekStartsOn={calendarFirstDayOfWeek}
            showWeekNumbers={calendarShowWeekNumbers}
            showTimeInMonthView={calendarShowTimeInMonth}
            fill
            timeFormat={calendarTimeFormat}
            currentUserEmails={currentUserEmails}
            onSelectDate={openDay}
            onLongPressDate={openCreate}
          />
        )}
        {(viewMode === 'day' || viewMode === '3day' || (viewMode === 'week' && freeScroll)) && (
          <TimeGridScrollView
            key={windowKey}
            mode={viewMode}
            multiDays={multiDays}
            focus={focus}
            window={scrollWindow}
            onExtendStart={freeScroll && scrollWindow.canExtendStart ? extendWindowStart : undefined}
            onExtendEnd={freeScroll && scrollWindow.canExtendEnd ? extendWindowEnd : undefined}
            onVisibleDateChange={freeScroll ? setVisibleDate : undefined}
            selectedDate={selectedDate}
            events={events}
            eventsByDay={eventsByDay}
            calendars={calendars}
            weekStartsOn={calendarFirstDayOfWeek}
            timeFormat={calendarTimeFormat}
            currentUserEmails={currentUserEmails}
            onSelectDate={viewMode === 'day' ? handleSelectDate : openDay}
            onSelectEvent={handleSelectEvent}
            onCreateAtTime={openCreate}
            draftResetKey={slotDraftReset}
          />
        )}
        {viewMode === 'week' && !freeScroll && (
          <WeekView
            weekDate={focus.date}
            selectedDate={selectedDate}
            events={events}
            eventsByDay={eventsByDay}
            calendars={calendars}
            weekStartsOn={calendarFirstDayOfWeek}
            timeFormat={calendarTimeFormat}
            currentUserEmails={currentUserEmails}
            onSelectDate={openDay}
            onSelectEvent={handleSelectEvent}
            onCreateAtTime={openCreate}
          />
        )}
        {viewMode === 'agenda' && (
          <>
            {isPhone && (
              <PhoneWeekStrip
                day={visibleDate || focus.date}
                weekStartsOn={calendarFirstDayOfWeek}
                events={events}
                calendars={calendars}
                isHollow={isStripEventHollow}
                onPickDay={jumpTo}
                onStepWeek={handleStepWeek}
              />
            )}
            <AgendaView
              key={windowKey}
              focus={focus}
              window={scrollWindow}
              loaded={loadedWindow}
              onExtendStart={scrollWindow.canExtendStart && freeScroll ? extendWindowStart : undefined}
              onExtendEnd={scrollWindow.canExtendEnd && freeScroll ? extendWindowEnd : undefined}
              loadingEdge={loadingEdge}
              isLoading={rangeLoading}
              onVisibleDateChange={setVisibleDate}
              events={events}
              eventsByDay={eventsByDay}
              calendars={calendars}
              timeFormat={calendarTimeFormat}
              weekStartsOn={calendarFirstDayOfWeek}
              currentUserEmails={currentUserEmails}
              onSelectEvent={handleSelectEvent}
              onCreateAt={openCreate}
              phone={isPhone}
            />
          </>
        )}
      </View>

      <CalendarFab
        onNewEvent={openCreateOnShownDay}
        onNewTask={enableCalendarTasks ? openNewTask : undefined}
      />

      <EventDetailSheet
        event={detailEvent}
        calendars={calendars}
        timeFormat={calendarTimeFormat}
        currentUserEmails={currentUserEmails}
        isSubscriptionCalendar={isSubscriptionCalendar}
        onClose={() => setDetailEvent(null)}
        onEdit={handleEditFromDetail}
        onDelete={handleDeleteFromDetail}
        onDuplicate={detailEvent && isReadOnlyEvent(detailEvent)
          ? undefined
          : (ev) => { void handleDuplicateFromDetail(ev); }}
        onExport={handleExportFromDetail}
        onCopyLink={handleCopyLink}
        onSaveNote={handleSaveNoteFromDetail}
        onRsvp={async (ev, participantId, status) => {
          // An answer on one occurrence of a series asks whether it covers
          // just that occurrence or the whole series (webmail #1086).
          if (ev.recurrenceId) {
            setPendingAction({ kind: 'rsvp', event: ev, participantId, status });
            return;
          }
          try {
            await submitRsvp(ev, participantId, status, 'series');
          } catch (err) {
            Alert.alert(
              t('calendar.notifications.rsvp_error', 'Failed to update response'),
              participantLimitMessage(err, t) ?? (err instanceof Error ? err.message : undefined),
            );
          }
        }}
      >
        {/* The sheet stays open behind this question, so it is asked from inside it. */}
        <RecurrenceScopeDialog
          visible={pendingAction?.kind === 'rsvp' && pendingAction.event.id === detailEvent?.id}
          actionType="rsvp"
          onSelect={handleScopeSelect}
          onClose={cancelScope}
        />
      </EventDetailSheet>

      <EventModal
        visible={modalVisible}
        event={modalEvent}
        edits={modalEdits}
        calendars={eventCalendars}
        defaultDate={modalDate}
        defaultCalendarId={chosenDefaultId}
        currentUserEmails={currentUserEmails}
        isSubscriptionCalendar={isSubscriptionCalendar}
        maxParticipants={maxParticipantsPerEvent(modalEvent?.accountId)}
        onSave={handleSave}
        onDelete={handleDeleteFromModal}
        onClose={() => setModalVisible(false)}
      />

      <RecurrenceScopeDialog
        visible={!!pendingAction && pendingAction.kind !== 'rsvp'}
        seriesOnly={pendingAction?.kind === 'edit' &&
          (!!pendingAction.updates.calendarIds || !!pendingAction.edit?.ruleChanged)}
        actionType={pendingAction?.kind ?? 'edit'}
        onSelect={handleScopeSelect}
        onClose={cancelScope}
      />

      <ScreenDrawer name="calendar">
        <CalendarSidebarDrawer
          views={viewOptions}
          activeView={viewMode}
          onSelectView={selectDrawerView}
          onRefresh={refreshFromDrawer}
          calendars={eventCalendars}
          taskLists={drawerTaskLists}
          hiddenCalendarIds={hiddenCalendarIds}
          chosenDefaultId={chosenDefaultId}
          onToggle={toggleCalendarVisibility}
          onClose={closeDrawer}
          onImport={openImport}
          onManageSubscriptions={openSubscriptions}
          onCreate={openCalendarCreate}
          onSetDefault={handleSetDefaultCalendar}
          onSetColor={handleSetCalendarColor}
          onResetColor={handleResetCalendarColor}
          onRename={openCalendarEdit}
          onShare={openCalendarShare}
          onClear={handleClearCalendar}
          onDelete={handleDeleteCalendar}
          onMove={handleMoveCalendar}
          isSubscriptionCalendar={isSubscriptionCalendar}
        />
      </ScreenDrawer>

      <TasksSheet
        visible={tasksVisible}
        tasks={tasks}
        calendars={taskSheetCalendars}
        timeFormat={calendarTimeFormat}
        initialTaskId={tasksInitialId}
        startNew={newTask}
        onClose={() => { setTasksVisible(false); setTasksInitialId(null); setNewTask(false); }}
        onCreate={createTask}
        onUpdate={updateTask}
        onToggle={handleToggleTask}
        onDelete={handleDeleteTask}
      />

      <ICalImportSheet
        visible={importVisible}
        // Import batch-creates against the primary account, so only offer the
        // user's own event calendars (no shared calendars, no task lists) as
        // targets.
        calendars={eventCalendars.filter(
          (cal) => !cal.isShared && cal.id !== BIRTHDAY_CALENDAR_ID,
        )}
        onClose={() => setImportVisible(false)}
        onImport={importEvents}
      />

      <ICalSubscriptionSheet
        visible={subscriptionsVisible}
        onClose={() => setSubscriptionsVisible(false)}
      />

      <CalendarEditSheet
        visible={!!calendarEditTarget}
        calendar={calendarEditTarget?.mode === 'edit' ? calendarEditTarget.calendar : null}
        onSave={handleCalendarEditSave}
        onClose={() => setCalendarEditTarget(null)}
      />

      <CalendarSearchSheet
        visible={searchVisible}
        calendars={calendars}
        timeFormat={calendarTimeFormat}
        currentUserEmails={currentUserEmails}
        onSelectEvent={handleSelectEvent}
        onClose={() => setSearchVisible(false)}
      />

      <CalendarShareSheet
        calendar={shareTarget}
        onShare={shareCalendar}
        onClose={() => setShareTarget(null)}
      />
    </SafeAreaView>
  );
  return <DrawerEdgeSwipe drawer="calendar">{screen}</DrawerEdgeSwipe>;
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: c.background },

  header: {
    ...screenHeaderRow,
    gap: spacing.sm,
  },
  headerBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
  },
  titleBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    minHeight: 40,
  },
  headerTitle: { ...typography.h3, color: c.text, flexShrink: 1 },
  chevronOpen: { transform: [{ rotate: '180deg' }] },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  // Today's date inside the calendar icon, below its rings.
  todayIconText: {
    position: 'absolute',
    top: 18,
    left: 0,
    right: 0,
    textAlign: 'center',
    fontSize: 10,
    lineHeight: 12,
    fontWeight: '700',
    color: c.text,
  },

  errorBanner: {
    backgroundColor: c.errorBg,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  errorText: { ...typography.caption, color: c.error },

  content: { flex: 1 },
  headerSpinner: { marginRight: spacing.xs },
  });
}
