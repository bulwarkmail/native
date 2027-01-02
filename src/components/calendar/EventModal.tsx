import React from 'react';
import {
  View,
  Text,
  ScrollView,
  TextInput,
  Pressable,
  StyleSheet,
  Platform,
  Alert as NativeAlert,
  type LayoutChangeEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SafeAreaView } from '../../lib/window-controls';
import {
  X,
  Calendar as CalendarIcon,
  Clock,
  MapPin,
  Video,
  Repeat,
  Bell,
  Plus,
  Users,
  Trash2,
  AlignLeft,
  AlertTriangle,
  EyeOff,
} from '../icons';
import { addHours, addMinutes, format } from 'date-fns';
import type {
  Alert,
  Calendar,
  CalendarEvent,
  RecurrenceRule,
} from '../../api/types';
import { radius, spacing, typography, type ThemePalette } from '../../theme/tokens';
import { useColors, useCvdColor } from '../../theme/colors';
import { useAuthStore } from '../../stores/auth-store';
import { toast } from '../../stores/toast-store';
import { currentStoreEpoch, isSameLoginEpoch } from '../../lib/store-epoch';
import {
  getCalendarColor,
  getPrimaryCalendarId,
  reopenedEdit,
  timePattern,
} from '../../lib/calendar-utils';
import { displayNow } from '../../lib/calendar-timezone';
import { editorTimesChanged, editorTimesFromEvent, endForMovedStart, eventTimeFieldsToSave } from '../../lib/event-editor-times';
import { detectLocation, detectVideoUrl, locationFieldsToSave } from '../../lib/event-editor-locations';
import { timesWithoutAllDay, type TimeSpan } from '../../lib/event-editor-all-day';
import { useSettingsStore } from '../../stores/settings-store';
import { CalendarAccountChangedError } from '../../stores/calendar-store';
import { canCreateEventsIn } from '../../lib/calendar-editability';
import { useCalendarLocale } from '../../lib/calendar-locale';
import { formatCalendarDay } from '../../lib/calendar-system';
import {
  alertsToReminders,
  calendarDefaultAlerts,
  editableReminders,
  reminderFieldsToSave,
  preservedAlerts,
  withOwnAlertIds,
  formatReminder,
  REMINDER_PRESETS,
  REMINDER_UNIT_MINUTES,
  type Reminder,
  type ReminderUnit,
} from '../../lib/calendar-alerts';
import { buildRecurrenceSummary, isSimpleRecurrenceRule, recurrenceRulesEqual } from '../../lib/recurrence';
import {
  participantFieldsToSave,
  participantLimitMessage,
  seedAttendees,
  userOrganizes,
  withAttendee,
  type Attendee,
} from '../../lib/calendar-participants';
import type { SeriesEdit } from '../../lib/recurrence-scope-edit';
import { Button } from '..';
import { ParticipantInput } from './ParticipantInput';
import { attendeesWithTyped } from '../../lib/calendar-participant-suggestions';
import { ParticipantAvailability } from './ParticipantAvailability';
import { editorAvailabilityWindow } from '../../lib/calendar-free-busy';
import { useContactNameResolver } from '../../lib/contact-name-resolver';
import { DateTimePickerDialog } from './DateTimePickerDialog';
import { RecurrenceEditor } from './RecurrenceEditor';
import { MODAL_ORIENTATIONS } from '../../lib/modal-orientations';
import { SafeAreaModal } from '../SafeAreaModal';
import { useKeyboardObstruction } from '../../lib/use-keyboard-obstruction';
import { editorKeyboardInset } from '../../lib/calendar-editor-keyboard';
import ToggleSwitch from '../ToggleSwitch';
import { askBeforeDiscard, editorFormChanged, editorFormSnapshot, editorTimesSnapshot } from '../../lib/calendar-editor-discard';
import { saveOfferingWithoutInvitations } from '../../lib/calendar-scheduling-denied';
import { recipientsToConfirm } from '../../lib/outgoing/external-recipients';
import { confirmExternalRecipientsAlert } from '../../lib/outgoing/confirm-external-alert';
import { descriptionAsText, descriptionFieldsToSave } from '../../lib/calendar-description';
import { savedStatusFields } from '../../lib/calendar-event-form-values';
import { useCollectionNames } from '../../lib/use-collection-names';

type RecurrenceOption = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';

const RECURRENCE_OPTIONS: { value: RecurrenceOption; key: string; fallback: string }[] = [
  { value: 'none', key: 'calendar.recurrence.none', fallback: 'Does not repeat' },
  { value: 'daily', key: 'calendar.recurrence.daily', fallback: 'Daily' },
  { value: 'weekly', key: 'calendar.recurrence.weekly', fallback: 'Weekly' },
  { value: 'monthly', key: 'calendar.recurrence.monthly', fallback: 'Monthly' },
  { value: 'yearly', key: 'calendar.recurrence.yearly', fallback: 'Yearly' },
  { value: 'custom', key: 'calendar.recurrence.custom', fallback: 'Custom…' },
];

/** Unsaved edits of an event the editor opens on again. */
export interface UnsavedEdits {
  updates: Partial<CalendarEvent>;
  sendScheduling?: boolean;
  edit?: SeriesEdit;
}

interface EventModalProps {
  visible: boolean;
  /** The event as stored: what changed is measured against it. */
  event?: CalendarEvent | null;
  /** Fills the form with these edits of `event`, still unsaved. */
  edits?: UnsavedEdits | null;
  calendars: Calendar[];
  defaultDate?: Date;
  defaultCalendarId?: string;
  // Login address + identities + aliases; the first one is the organizer
  // address of invitations sent from this editor.
  currentUserEmails?: string[];
  // Client-side iCal subscriptions are read-only targets (#762).
  isSubscriptionCalendar?: (calendarId: string) => boolean;
  /** The server's maxParticipantsPerEvent, for a warning; null when not advertised. */
  maxParticipants?: number | null;
  onSave: (
    data: Partial<CalendarEvent>,
    calendarId: string,
    // `edit`: what the save knows beyond its patch, for the scope a series
    // edit goes to (the attendee rows, what changed about its dates).
    options?: { sendSchedulingMessages?: boolean; edit?: SeriesEdit },
  ) => void | Promise<void>;
  onDelete?: (event: CalendarEvent) => void;
  onClose: () => void;
}

// A time already on the hour or half hour (a tapped slot) stays as it is.
function nextHalfHour(d: Date): Date {
  const date = new Date(d);
  const min = date.getMinutes();
  if (min % 30 === 0 && date.getSeconds() === 0 && date.getMilliseconds() === 0) return date;
  const add = min < 30 ? 30 - min : 60 - min;
  date.setMinutes(date.getMinutes() + add, 0, 0);
  return date;
}

function detectRecurrence(event: CalendarEvent | null | undefined): RecurrenceOption {
  const rule = event?.recurrenceRules?.[0];
  if (!rule) return 'none';
  if (event?.recurrenceRules?.length === 1 && isSimpleRecurrenceRule(rule)) {
    const f = rule.frequency.toLowerCase();
    if (f === 'daily' || f === 'weekly' || f === 'monthly' || f === 'yearly') {
      return f as RecurrenceOption;
    }
  }
  // Anything the simple presets can't represent is edited via the custom
  // recurrence editor.
  return 'custom';
}

function recurrenceFromOption(opt: RecurrenceOption): CalendarEvent['recurrenceRules'] | undefined {
  if (opt === 'none') return undefined;
  return [{ frequency: opt, interval: 1 }];
}

export function EventModal({
  visible,
  event,
  edits,
  calendars,
  defaultDate,
  defaultCalendarId,
  currentUserEmails = [],
  isSubscriptionCalendar,
  maxParticipants = null,
  onSave,
  onDelete,
  onClose,
}: EventModalProps) {
  const c = useColors();
  const collectionNames = useCollectionNames();
  const paint = useCvdColor();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const { locale, t } = useCalendarLocale();
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  const originRef = React.useRef({ login: activeAccountId, epoch: currentStoreEpoch() });
  const wasVisibleRef = React.useRef(false);
  React.useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      originRef.current = { login: useAuthStore.getState().activeAccountId, epoch: currentStoreEpoch() };
    } else if (visible && !isSameLoginEpoch(originRef.current.login, originRef.current.epoch, activeAccountId)) {
      onClose();
    }
    wasVisibleRef.current = visible;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, activeAccountId]);
  const timeFormat = useSettingsStore((s) => s.calendarTimeFormat);
  const timeLabelPattern = timePattern(timeFormat);
  const isEdit = !!event;
  const resolveContactName = useContactNameResolver();

  // The keyboard covered the bottom fields (location, description; #81).
  // iOS: the scroll view insets itself and scrolls the focused field into
  // view (automaticallyAdjustKeyboardInsets). Android: the edge-to-edge
  // dialog does not resize for the keyboard, so the scroll view ends above
  // it, and Android's ScrollView brings the focused field back into view
  // when it shrinks.
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardObstruction(insets.bottom);
  const fullHeight = React.useRef(0);
  const [containerHeight, setContainerHeight] = React.useState(0);
  const onContainerLayout = (e: LayoutChangeEvent) => {
    const { height } = e.nativeEvent.layout;
    if (keyboard === 0) fullHeight.current = height;
    setContainerHeight(height);
  };
  const keyboardInset = Platform.OS === 'android'
    ? editorKeyboardInset(keyboard, insets.bottom, fullHeight.current - containerHeight)
    : 0;

  const [title, setTitle] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [allDay, setAllDay] = React.useState(false);
  const [start, setStart] = React.useState<Date>(() => nextHalfHour(defaultDate ?? displayNow()));
  const [end, setEnd] = React.useState<Date>(() => addHours(nextHalfHour(defaultDate ?? displayNow()), 1));
  // The times the form had when All-day was switched on in it.
  const timedBefore = React.useRef<TimeSpan | null>(null);
  // New events land in the explicitly requested calendar, else the account's
  // default calendar, else the first one.
  // Never default new events into a subscription / read-only calendar (#762).
  const fallbackCalendarId =
    defaultCalendarId
    || calendars.find((cal) => cal.isDefault && !cal.isShared && canCreateEventsIn(cal, isSubscriptionCalendar))?.id
    || calendars.find((cal) => canCreateEventsIn(cal, isSubscriptionCalendar))?.id
    || calendars[0]?.id
    || '';
  const [calendarId, setCalendarId] = React.useState<string>(fallbackCalendarId);
  // Attendee rows only — the organizer participant is rebuilt on save.
  const [attendees, setAttendees] = React.useState<Attendee[]>([]);
  // The text in the participant field: Save invites an address left there.
  const [participantDraft, setParticipantDraft] = React.useState('');
  const [recurrence, setRecurrence] = React.useState<RecurrenceOption>('none');
  const [customRule, setCustomRule] = React.useState<RecurrenceRule | null>(null);
  const [recurrenceEditorOpen, setRecurrenceEditorOpen] = React.useState(false);
  // The rule the custom editor opens on: a daily, monthly... repeat starts as
  // that, not as the editor's weekly default.
  const ruleToEdit = React.useMemo(
    () => (recurrence === 'custom' ? customRule : recurrenceFromOption(recurrence)?.[0] ?? null),
    [recurrence, customRule],
  );
  // What the open custom editor stands for: it counts without Done too,
  // unless the rule it opened on was only looked at.
  const [openRule, setOpenRule] = React.useState<RecurrenceRule | null>(null);
  const editedRule = recurrenceEditorOpen && openRule !== ruleToEdit ? openRule : null;
  const chosenRecurrence = editedRule ? 'custom' : recurrence;
  const chosenRule = editedRule ?? customRule;
  const [reminders, setReminders] = React.useState<Reminder[]>([]);
  // A new event starts on its calendar's default reminders (#1209) until
  // the user customizes them.
  const [useDefaults, setUseDefaults] = React.useState(false);
  const onDefaults = !event && useDefaults;
  // Alerts the picker can't show (absolute / end-relative / non-display)
  // ride along untouched so a save never drops them.
  const [preserved, setPreserved] = React.useState<Record<string, Alert>>({});
  const [customAmount, setCustomAmount] = React.useState('30');
  const [customUnit, setCustomUnit] = React.useState<ReminderUnit>('minutes');
  const [customReminderOpen, setCustomReminderOpen] = React.useState(false);
  // "Send invitations" (webmail default: on) decides sendSchedulingMessages.
  const [sendInvitations, setSendInvitations] = React.useState(true);
  const [location, setLocation] = React.useState('');
  const [videoUrl, setVideoUrl] = React.useState('');
  const [freeBusyStatus, setFreeBusyStatus] = React.useState<'busy' | 'free'>('busy');
  const [freeBusyTouched, setFreeBusyTouched] = React.useState(false);
  const [privacy, setPrivacy] = React.useState<'public' | 'private' | 'secret'>('public');
  const [eventStatus, setEventStatus] = React.useState<'confirmed' | 'tentative' | 'cancelled'>('confirmed');
  const [recurrenceOpen, setRecurrenceOpen] = React.useState(false);
  const [reminderPickerOpen, setReminderPickerOpen] = React.useState(false);
  const [calendarOpen, setCalendarOpen] = React.useState(false);
  const [showStartDate, setShowStartDate] = React.useState(false);
  const [showStartTime, setShowStartTime] = React.useState(false);
  const [showEndDate, setShowEndDate] = React.useState(false);
  const [showEndTime, setShowEndTime] = React.useState(false);
  const [saving, setSaving] = React.useState(false);

  // The event window the attendees' free/busy is checked against.
  const availabilityWindow = React.useMemo(
    () => editorAvailabilityWindow({ allDay, start, end }),
    [allDay, start, end],
  );

  // What the form holds against what it opened with: Close and Back ask
  // before they drop changes (webmail 13f9f27c4).
  const formSnapshot = React.useMemo(() => editorFormSnapshot({
    participantDraft: participantDraft.trim(),
    title, description, times: editorTimesSnapshot({ allDay, start, end }), calendarId, attendees,
    recurrence: chosenRecurrence, customRule: chosenRule,
    reminders, useDefaults, preserved, sendInvitations, location, videoUrl, freeBusyStatus, privacy, eventStatus,
  }), [participantDraft,
    title, description, allDay, start, end, calendarId, attendees, chosenRecurrence, chosenRule,
    reminders, useDefaults, preserved, sendInvitations, location, videoUrl, freeBusyStatus, privacy, eventStatus]);
  const [baseline, setBaseline] = React.useState<string | null>(null);
  // The form as it was before any edit, for when the editor opens on them again.
  const openedForm = React.useRef<string | null>(null);
  // Before the reset below: the reset clears the baseline after this took
  // the form of the render before it, and the next render takes the
  // seeded form.
  React.useEffect(() => {
    if (!visible) {
      if (baseline !== null) setBaseline(null);
      return;
    }
    if (baseline === null) {
      originRef.current = { login: useAuthStore.getState().activeAccountId, epoch: currentStoreEpoch() };
    }
    if (baseline === null) {
      if (!edits || openedForm.current === null) openedForm.current = formSnapshot;
      setBaseline(openedForm.current);
    }
  }, [visible, baseline, formSnapshot, edits]);
  const dirty = visible && editorFormChanged(baseline, formSnapshot);
  const requestClose = () => askBeforeDiscard(dirty, t, onClose);

  // Reset the form when the editor opens or switches to another event only.
  // `calendars` and `currentUserEmails` get new identities when a calendar
  // push or the alias lookup lands, which used to wipe what the user typed.
  const originalGuests = React.useMemo(() => seedAttendees(event, currentUserEmails), [event, currentUserEmails]);
  const hadGuests = originalGuests.length > 0;
  const formKey = visible ? event?.id ?? 'new' : null;
  React.useEffect(() => {
    if (!visible) return;
    setBaseline(null);
    if (event) {
      const shown = edits ? reopenedEdit(event, edits.updates) : event;
      setTitle(shown.title || '');
      // An HTML description is shown and edited as its text.
      setDescription(descriptionAsText(shown));
      // In the calendar's time zone, like the grid and the detail sheet.
      const times = editorTimesFromEvent(shown);
      setAllDay(times.allDay);
      setStart(times.start);
      setEnd(times.end);
      setCalendarId(getPrimaryCalendarId(shown) || calendars[0]?.id || '');
      setAttendees(seedAttendees(shown, currentUserEmails));
      const detected = detectRecurrence(shown);
      setRecurrence(detected);
      setCustomRule(detected === 'custom' ? shown.recurrenceRules?.[0] ?? null : null);
      setRecurrenceEditorOpen(false);
      setReminders(editableReminders(shown.alerts));
      setUseDefaults(false);
      setPreserved(preservedAlerts(shown.alerts));
      setSendInvitations(!edits || edits.sendScheduling !== false || (!hadGuests && !edits.edit?.attendees.length));
      setCustomReminderOpen(false);
      setLocation(detectLocation(shown));
      setVideoUrl(detectVideoUrl(shown));
      setFreeBusyStatus(shown.freeBusyStatus === 'free' ? 'free' : 'busy');
      setFreeBusyTouched(true);
      setPrivacy(shown.privacy === 'private' || shown.privacy === 'secret' ? shown.privacy : 'public');
      setEventStatus(shown.status === 'tentative' || shown.status === 'cancelled' ? shown.status : 'confirmed');
    } else {
      const d = nextHalfHour(defaultDate ?? displayNow());
      setTitle('');
      setDescription('');
      setAllDay(false);
      setStart(d);
      setEnd(addHours(d, 1));
      setCalendarId(fallbackCalendarId);
      setAttendees([]);
      setRecurrence('none');
      setCustomRule(null);
      setRecurrenceEditorOpen(false);
      setReminders([]);
      setUseDefaults(true);
      setPreserved({});
      setSendInvitations(true);
      setCustomReminderOpen(false);
      setLocation('');
      setVideoUrl('');
      setFreeBusyStatus('busy');
      setFreeBusyTouched(false);
      setPrivacy('public');
      setEventStatus('confirmed');
    }
    setParticipantDraft('');
    timedBefore.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formKey]);

  // The calendars can arrive after a new-event form opened.
  React.useEffect(() => {
    if (visible && !calendarId && fallbackCalendarId) {
      setCalendarId(fallbackCalendarId);
      // Not a change of the user's.
      setBaseline(null);
    }
  }, [visible, calendarId, fallbackCalendarId]);

  React.useEffect(() => {
    if (allDay) {
      // `end` is the inclusive last day for all-day events, so a one-day
      // event has end === start (not the next day).
      const s = new Date(start);
      s.setHours(0, 0, 0, 0);
      const e = new Date(end);
      e.setHours(0, 0, 0, 0);
      if (e < s) e.setTime(s.getTime());
      setStart(s);
      setEnd(e);
    }
    if (!event && !freeBusyTouched) {
      setFreeBusyStatus(allDay ? 'free' : 'busy');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDay]);

  const updateStart = (next: Date) => {
    setStart(next);
    setEnd(endForMovedStart({ allDay, start, end }, next));
  };

  const updateEnd = (next: Date) => {
    if (allDay) {
      setEnd(next < start ? new Date(start) : next);
    } else if (next <= start) {
      setEnd(addMinutes(start, 15));
    } else {
      setEnd(next);
    }
  };

  // Off gives back the times the switch took: all-day sets both to midnight.
  const switchAllDay = (next: boolean) => {
    if (next) {
      timedBefore.current = { start, end };
    } else {
      const times = timesWithoutAllDay({ start, end }, timedBefore.current, nextHalfHour(displayNow()));
      setStart(times.start);
      setEnd(times.end);
    }
    setAllDay(next);
  };

  // An event without an organizer, organized under one of the user's
  // addresses, or the owner's meeting in a calendar shared with the user
  // (isOrigin); not an invitation someone else sent.
  const organizes = userOrganizes(event, currentUserEmails);

  const handleSave = async () => {
    if (!title.trim() || !calendarId) return;
    const invitees = attendeesWithTyped(attendees, participantDraft);
    if (!invitees) {
      NativeAlert.alert(
        t('contacts.form.invalid_email_title', 'Invalid email'),
        t('contacts.form.invalid_email_message', '"{address}" is not a valid email address.', { address: participantDraft.trim() }),
      );
      return;
    }
    setSaving(true);
    try {
      // JSON drops `undefined`, so a cleared field must be sent as an explicit
      // `null` when editing or the server keeps the old value.
      const had = (key: keyof CalendarEvent): boolean => {
        const v = event?.[key];
        return !!v && (typeof v !== 'object' || Object.keys(v as object).length > 0);
      };
      const clearedOr = <T,>(value: T | undefined, key: keyof CalendarEvent): T | null | undefined =>
        value !== undefined ? value : isEdit && had(key) ? null : undefined;

      // A custom editor left untouched returns the same rule object.
      // Keep any additional rules too, also after cancelling the scope choice.
      const shownRules = edits?.updates.recurrenceRules === undefined
        ? event?.recurrenceRules : edits.updates.recurrenceRules;
      const recurrenceRules =
        chosenRecurrence === 'custom'
          ? chosenRule
            ? chosenRule === shownRules?.[0] ? shownRules : [chosenRule]
            : undefined
          : recurrenceFromOption(chosenRecurrence);
      // The calendars' default alerts: a change of the reminders turns them
      // off for the event, and its alerts must not take their ids.
      const defaultAlertIds = calendars
        .filter((cal) => cal.id === calendarId || !!event?.calendarIds?.[cal.id])
        .flatMap((cal) => [...Object.keys(cal.defaultAlertsWithTime ?? {}), ...Object.keys(cal.defaultAlertsWithoutTime ?? {})]);
      const data: Partial<CalendarEvent> = {
        title: title.trim(),
        // An HTML description the user did not touch stays as it was; an
        // edited one is saved as text, labelled text/plain.
        ...descriptionFieldsToSave(event, description, isEdit),
        // The times shown are in the calendar's zone; this converts them back
        // into the event's own zone and keeps untouched ones as stored.
        ...eventTimeFieldsToSave({ allDay, start, end }, event),
        recurrenceRules: clearedOr(recurrenceRules, 'recurrenceRules'),
        // Untouched reminders are not sent: an event on its calendar's
        // default alerts keeps them.
        // A new event on its calendar's defaults: the server copies them
        // into it (sending them as alerts too would double them).
        ...(onDefaults
          ? { useDefaultAlerts: true }
          : reminderFieldsToSave(event, reminders, preserved, defaultAlertIds)),
        // Only when their text changed: the event can hold more places and
        // links than the two fields show.
        ...locationFieldsToSave(event, location, videoUrl),
        ...savedStatusFields(event, { freeBusyStatus, privacy, status: eventStatus }),
      };
      // What changes about when the event happens: moved by the user as its
      // organizer, the attendees are asked again. The dates are those of
      // the event the editor was opened on - one occurrence of a series -
      // whose own rule is not this save's to change.
      const timesMoved = !!event && editorTimesChanged({ allDay, start, end }, event);
      const ruleChanged = !!event && !recurrenceRulesEqual(event.recurrenceRules, recurrenceRules);
      // An invitation the user received keeps its organizer; only an event
      // without one is organized by the user.
      Object.assign(data, participantFieldsToSave(event, invitees, {
        userEmail: currentUserEmails[0],
        userEmails: currentUserEmails,
        resolveName: resolveContactName,
        rescheduled: timesMoved || (!event?.recurrenceId && ruleChanged),
      }));
      if (data.recurrenceRules === null) {
        // Dropping the rule leaves per-occurrence data dangling.
        if (had('recurrenceOverrides')) data.recurrenceOverrides = null;
        if (had('excludedRecurrenceRules')) data.excludedRecurrenceRules = null;
      }
      for (const key of Object.keys(data) as (keyof CalendarEvent)[]) {
        if (data[key] === undefined) delete data[key];
      }
      // Only the organizer sends: on an invitation someone else sent, a
      // save would reach the organizer as a reply.
      const send = organizes && (hadGuests || invitees.length > 0) && sendInvitations;
      // Invitations are mail too: newly invited people outside the
      // organisation get the same confirm as a message (webmail
      // confirmInvitationRecipients). Back keeps the editor open, nothing saved.
      if (send) {
        const known = new Set(originalGuests.map((a) => a.email.trim().toLowerCase()));
        const invited = invitees.map((a) => a.email).filter((email) => email && !known.has(email.trim().toLowerCase()));
        const external = invited.length > 0
          ? await recipientsToConfirm({ to: invited, cc: [], bcc: [], identityEmail: currentUserEmails[0] }).catch(() => [])
          : [];
        if (!(await confirmExternalRecipientsAlert(external, t))) return;
      }
      if (!isSameLoginEpoch(originRef.current.login, originRef.current.epoch, useAuthStore.getState().activeAccountId)) {
        toast.error(t('account.not_connected', "This account isn't connected"));
        onClose();
        return;
      }
      // A server that refuses to send the invitations refuses the whole
      // save: offer to keep the event without them.
      const saved = await saveOfferingWithoutInvitations((sendSchedulingMessages) => onSave(data, calendarId, {
        sendSchedulingMessages,
        // The dates as shown: a series moves by the occurrence's move, on
        // its own clock (lib/recurrence-scope-edit).
        edit: { attendees: invitees, when: { allDay, start, end }, ruleChanged },
      }), send, t);
      if (!saved) return;
      onClose();
    } catch (err) {
      // The account changed under the save: the event is the previous
      // account's, and the calendar shows another one now.
      if (err instanceof CalendarAccountChangedError) {
        onClose();
        return;
      }
      // The editor stays open with everything typed, and says why.
      NativeAlert.alert(
        t('calendar.notifications.event_error', 'Failed to save event'),
        participantLimitMessage(err, t) ?? (err instanceof Error ? err.message : undefined),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = () => {
    if (event && onDelete) onDelete(event);
  };

  const selectedCalendar = calendars.find((c) => c.id === calendarId);
  // Calendars offered as create/move targets: writable, non-subscription, in
  // the same account as the event being edited (a cross-account move would
  // need delete + recreate), plus the event's current calendar so an
  // in-place edit never blanks the picker (#762).
  const selectableCalendars = React.useMemo(() => {
    const eventAccount = event ? (event.accountId ?? null) : null;
    return calendars.filter((c) => {
      if (c.id === calendarId) return true;
      if (!canCreateEventsIn(c, isSubscriptionCalendar)) return false;
      if (event && (c.accountId ?? null) !== eventAccount) return false;
      return true;
    });
  }, [calendars, calendarId, event, isSubscriptionCalendar]);
  const recurrenceOption = RECURRENCE_OPTIONS.find((o) => o.value === chosenRecurrence);
  const recurrenceLabel =
    chosenRecurrence === 'custom'
      ? (chosenRule && buildRecurrenceSummary(chosenRule, t, locale)) || t('calendar.recurrence.custom', 'Custom…')
      : recurrenceOption
        ? t(recurrenceOption.key, recurrenceOption.fallback)
        : t('calendar.recurrence.none', 'Does not repeat');

  const addReminder = (minutesBefore: number) => {
    setReminderPickerOpen(false);
    setReminders((prev) =>
      prev.some((r) => r.minutesBefore === minutesBefore)
        ? prev
        : [...prev, { minutesBefore }].sort((a, b) => b.minutesBefore - a.minutesBefore),
    );
  };
  const removeReminder = (minutesBefore: number) => {
    setReminders((prev) => prev.filter((r) => r.minutesBefore !== minutesBefore));
  };
  const availablePresets = REMINDER_PRESETS.filter(
    (p) => !reminders.some((r) => r.minutesBefore === p),
  );
  // The selected calendar's defaults, for an event with a time or all day.
  const calendarDefaults = calendarDefaultAlerts(selectedCalendar, allDay);
  const defaultReminders = alertsToReminders(calendarDefaults);
  // Start the event's own reminders from the defaults, to change them.
  const customizeReminders = () => {
    setReminders(editableReminders(calendarDefaults));
    // Under ids of their own: Stalwart 1.0 drops an event's alert under a
    // default alert's id.
    const kept = preservedAlerts(calendarDefaults);
    setPreserved(withOwnAlertIds(Object.values(kept), Object.keys(calendarDefaults)));
    setUseDefaults(false);
  };

  return (
    <SafeAreaModal supportedOrientations={MODAL_ORIENTATIONS}
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={requestClose}
    >
      <SafeAreaView style={styles.container} edges={['top', 'bottom']} onLayout={onContainerLayout}>
        <View style={styles.header}>
          <Pressable
            onPress={requestClose}
            hitSlop={8}
            style={styles.headerBtn}
            accessibilityRole="button"
            accessibilityLabel={t('common.close', 'Close')}
          >
            <X size={20} color={c.text} />
          </Pressable>
          <Text style={styles.headerTitle}>
            {isEdit ? t('calendar.events.edit', 'Edit event') : t('calendar.events.new_event', 'New event')}
          </Text>
          <Button
            variant="default"
            size="sm"
            onPress={handleSave}
            disabled={!title.trim() || !calendarId}
            loading={saving}
          >
            {t('calendar.form.save', 'Save')}
          </Button>
        </View>

        <ScrollView
          style={[styles.body, keyboardInset > 0 && { marginBottom: keyboardInset }]}
          contentContainerStyle={styles.bodyContent}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <TextInput
            accessibilityLabel={t('calendar.form.title', 'Title')}
            value={title}
            onChangeText={setTitle}
            placeholder={t('calendar.form.title', 'Title')}
            placeholderTextColor={c.mutedForeground}
            style={styles.titleInput}
          />

          <Section
            icon={<CalendarIcon size={16} color={c.textMuted} />}
            label={t('calendar.form.calendar_select', 'Calendar')}
          >
            <Pressable
              style={styles.fieldButton}
              onPress={() => setCalendarOpen((v) => !v)}
            >
              <View style={styles.calendarRow}>
                {selectedCalendar && (
                  <View
                    style={[
                      styles.calendarSwatch,
                      { backgroundColor: paint(getCalendarColor(selectedCalendar)) },
                    ]}
                  />
                )}
                <Text style={styles.fieldText}>
                  {selectedCalendar ? collectionNames.calendar(selectedCalendar) : t('calendar.form.calendar_select', 'Calendar')}
                </Text>
              </View>
            </Pressable>
            {calendarOpen && (
              <View style={styles.popover}>
                {selectableCalendars.map((c) => (
                  <Pressable
                    key={c.id}
                    style={[
                      styles.popoverRow,
                      c.id === calendarId && styles.popoverRowActive,
                    ]}
                    onPress={() => {
                      setCalendarId(c.id);
                      setCalendarOpen(false);
                    }}
                  >
                    <View
                      style={[
                        styles.calendarSwatch,
                        { backgroundColor: paint(getCalendarColor(c)) },
                      ]}
                    />
                    <Text style={styles.popoverRowText}>{collectionNames.calendar(c)}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </Section>

          <Section icon={<Clock size={16} color={c.textMuted} />} label={t('calendar.form.time', 'Time')}>
            <View style={styles.allDayRow}>
              <Text style={styles.fieldText}>{t('calendar.form.all_day_event', 'All-day event')}</Text>
              <ToggleSwitch
                value={allDay}
                onValueChange={switchAllDay}
                accessibilityLabel={t('calendar.form.all_day_event', 'All-day event')}
              />
            </View>

            <View style={styles.dateRow}>
              <Text style={styles.dateLabel}>{t('calendar.form.start_date', 'Start date')}</Text>
              <View style={styles.datePickers}>
                <Pressable
                  style={styles.dateBtn}
                  onPress={() => setShowStartDate(true)}
                >
                  <Text style={styles.dateText}>{formatCalendarDay(start, locale, 'weekdayMonthDay')}</Text>
                </Pressable>
                {!allDay && (
                  <Pressable
                    style={styles.dateBtn}
                    onPress={() => setShowStartTime(true)}
                  >
                    <Text style={styles.dateText}>{format(start, timeLabelPattern, { locale })}</Text>
                  </Pressable>
                )}
              </View>
            </View>

            <View style={styles.dateRow}>
              <Text style={styles.dateLabel}>{t('calendar.form.end_date', 'End date')}</Text>
              <View style={styles.datePickers}>
                <Pressable
                  style={styles.dateBtn}
                  onPress={() => setShowEndDate(true)}
                >
                  <Text style={styles.dateText}>{formatCalendarDay(end, locale, 'weekdayMonthDay')}</Text>
                </Pressable>
                {!allDay && (
                  <Pressable
                    style={styles.dateBtn}
                    onPress={() => setShowEndTime(true)}
                  >
                    <Text style={styles.dateText}>{format(end, timeLabelPattern, { locale })}</Text>
                  </Pressable>
                )}
              </View>
            </View>
          </Section>

          <Section icon={<Repeat size={16} color={c.textMuted} />} label={t('calendar.recurrence.title', 'Recurrence')}>
            <Pressable
              style={styles.fieldButton}
              onPress={() => setRecurrenceOpen((v) => !v)}
            >
              <Text style={styles.fieldText}>{recurrenceLabel}</Text>
            </Pressable>
            {recurrenceOpen && (
              <View style={styles.popover}>
                {RECURRENCE_OPTIONS.map((opt) => (
                  <Pressable
                    key={opt.value}
                    style={[
                      styles.popoverRow,
                      opt.value === chosenRecurrence && styles.popoverRowActive,
                    ]}
                    onPress={() => {
                      setRecurrenceOpen(false);
                      if (opt.value === 'custom') {
                        setRecurrenceEditorOpen(true);
                        return;
                      }
                      setRecurrence(opt.value);
                      setCustomRule(null);
                      setRecurrenceEditorOpen(false);
                    }}
                  >
                    <Text style={styles.popoverRowText}>{t(opt.key, opt.fallback)}</Text>
                  </Pressable>
                ))}
              </View>
            )}
            {recurrenceEditorOpen && (
              <RecurrenceEditor
                rule={ruleToEdit}
                eventStart={start}
                onChange={setOpenRule}
                onSave={(rule) => {
                  setCustomRule(rule);
                  setRecurrence('custom');
                  setRecurrenceEditorOpen(false);
                }}
                onCancel={() => setRecurrenceEditorOpen(false)}
              />
            )}
            {recurrence === 'custom' && customRule && !recurrenceEditorOpen && (
              <Pressable style={styles.addRow} onPress={() => setRecurrenceEditorOpen(true)}>
                <Text style={styles.addRowText}>{t('calendar.recurrence.edit_custom', 'Edit custom recurrence')}</Text>
              </Pressable>
            )}
          </Section>

          <Section icon={<Bell size={16} color={c.textMuted} />} label={t('calendar.alerts.title', 'Reminders')}>
            {onDefaults && (
              <View style={{ gap: spacing.xs }}>
                <Text style={styles.defaultsCaption}>{t('calendar.alerts.calendar_defaults', 'Calendar defaults')}</Text>
                {defaultReminders.length === 0 && (
                  <Text style={styles.defaultsCaption}>{t('calendar.alerts.none', 'No reminders')}</Text>
                )}
                {defaultReminders.map((r) => (
                  <View key={r.minutesBefore} style={styles.reminderRow}>
                    <Text style={styles.fieldText}>{formatReminder(r.minutesBefore, t)}</Text>
                  </View>
                ))}
                <Pressable style={styles.addRow} onPress={customizeReminders} accessibilityRole="button">
                  <Text style={styles.addRowText}>{t('calendar.alerts.customize', 'Customize')}</Text>
                </Pressable>
              </View>
            )}
            {!onDefaults && !event && (
              <Pressable
                style={styles.addRow}
                onPress={() => {
                  setUseDefaults(true);
                  setReminderPickerOpen(false);
                  setCustomReminderOpen(false);
                }}
                accessibilityRole="button"
              >
                <Text style={styles.addRowText}>{t('calendar.alerts.use_defaults', 'Use calendar defaults')}</Text>
              </Pressable>
            )}
            {!onDefaults && reminders.length > 0 && (
              <View style={{ gap: spacing.xs }}>
                {reminders.map((r) => (
                  <View key={r.minutesBefore} style={styles.reminderRow}>
                    <Text style={styles.fieldText}>{formatReminder(r.minutesBefore, t)}</Text>
                    <Pressable
                      onPress={() => removeReminder(r.minutesBefore)}
                      hitSlop={8}
                      style={styles.reminderRemove}
                      accessibilityRole="button"
                      accessibilityLabel={t('calendar.alerts.remove', 'Remove reminder')}
                    >
                      <X size={16} color={c.textMuted} />
                    </Pressable>
                  </View>
                ))}
              </View>
            )}
            {!onDefaults && Object.keys(preserved).length > 0 && (
              <Text style={styles.defaultsCaption}>
                {t('calendar.alerts.kept', "{count, plural, one {# more reminder that can't be edited here is kept} other {# more reminders that can't be edited here are kept}}", { count: Object.keys(preserved).length })}
              </Text>
            )}
            {!onDefaults && availablePresets.length > 0 && (
              <Pressable
                style={styles.addRow}
                onPress={() => setReminderPickerOpen((v) => !v)}
              >
                <Plus size={16} color={c.primary} />
                <Text style={styles.addRowText}>
                  {t('calendar.alerts.add', 'Add reminder')}
                </Text>
              </Pressable>
            )}
            {reminderPickerOpen && (
              <View style={styles.popover}>
                {availablePresets.map((preset) => (
                  <Pressable
                    key={preset}
                    style={styles.popoverRow}
                    onPress={() => addReminder(preset)}
                  >
                    <Text style={styles.popoverRowText}>{formatReminder(preset, t)}</Text>
                  </Pressable>
                ))}
                <Pressable
                  style={styles.popoverRow}
                  onPress={() => { setReminderPickerOpen(false); setCustomReminderOpen(true); }}
                >
                  <Text style={styles.popoverRowText}>{t('calendar.recurrence.custom', 'Custom…')}</Text>
                </Pressable>
              </View>
            )}
            {customReminderOpen && (
              <View style={styles.customReminderRow}>
                <TextInput
                  accessibilityLabel={t('calendar.alerts.amount', 'Reminder amount')}
                  value={customAmount}
                  onChangeText={(v) => setCustomAmount(v.replace(/[^0-9]/g, ''))}
                  keyboardType="number-pad"
                  style={styles.customAmountInput}
                  placeholder="30"
                  placeholderTextColor={c.mutedForeground}
                />
                <View style={styles.customUnits}>
                  {(['minutes', 'hours', 'days', 'weeks'] as ReminderUnit[]).map((unit) => (
                    <Pressable
                      key={unit}
                      onPress={() => setCustomUnit(unit)}
                      style={[styles.unitChip, customUnit === unit && styles.unitChipActive]}
                    >
                      <Text style={[styles.unitChipText, customUnit === unit && styles.unitChipTextActive]}>
                        {t(`calendar.alerts.unit_${unit}_before`, `${unit} before`)}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <Button
                  size="sm"
                  onPress={() => {
                    const amount = parseInt(customAmount, 10);
                    if (!Number.isFinite(amount) || amount < 0) return;
                    addReminder(amount * REMINDER_UNIT_MINUTES[customUnit]);
                    setCustomReminderOpen(false);
                  }}
                >
                  {t('calendar.alerts.add', 'Add reminder')}
                </Button>
              </View>
            )}
          </Section>

          <Section icon={<MapPin size={16} color={c.textMuted} />} label={t('calendar.form.location', 'Location')}>
            <TextInput
              accessibilityLabel={t('calendar.form.location', 'Location')}
              value={location}
              onChangeText={setLocation}
              placeholder={t('calendar.form.location_placeholder', 'Place or address')}
              placeholderTextColor={c.mutedForeground}
              style={styles.fieldInput}
            />
          </Section>

          <Section icon={<Video size={16} color={c.textMuted} />} label={t('calendar.form.meeting_link', 'Meeting link')}>
            <TextInput
              accessibilityLabel={t('calendar.form.meeting_link', 'Meeting link')}
              value={videoUrl}
              onChangeText={setVideoUrl}
              placeholder="https://meet.example.com/…"
              placeholderTextColor={c.mutedForeground}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={styles.fieldInput}
            />
          </Section>

          <Section
            icon={<AlignLeft size={16} color={c.textMuted} />}
            label={t('calendar.form.description', 'Description')}
          >
            <TextInput
              accessibilityLabel={t('calendar.form.description', 'Description')}
              value={description}
              onChangeText={setDescription}
              placeholder={t('calendar.form.description_placeholder', 'Notes, agenda…')}
              placeholderTextColor={c.mutedForeground}
              multiline
              style={styles.descriptionInput}
            />
          </Section>

          <Section
            icon={<Users size={16} color={c.textMuted} />}
            label={t('calendar.participants.title', 'Participants')}
          >
            <ParticipantInput
              attendees={attendees}
              draft={participantDraft}
              onDraftChange={setParticipantDraft}
              onAdd={(a) => setAttendees((prev) => withAttendee(prev, a))}
              onRemove={(email) =>
                setAttendees((prev) => prev.filter((a) => a.email.toLowerCase() !== email.toLowerCase()))
              }
            />
            {/* Only a warning: 0.16 advertises the limit without enforcing
                it, Stalwart 1.0 refuses to save more participants - the
                organizer entry a save adds counts too. */}
            {maxParticipants != null && attendees.length > 0 && attendees.length + 1 > maxParticipants && (
              <View style={styles.limitRow} accessibilityRole="alert">
                <AlertTriangle size={14} color={c.warning} />
                <Text style={styles.limitText}>
                  {t(
                    'calendar.participants.limit_warning',
                    'More than {max, plural, one {# participant} other {# participants}}, including the organizer: the server may refuse to save this event. An administrator can raise the limit.',
                    { max: maxParticipants },
                  )}
                </Text>
              </View>
            )}
            <ParticipantAvailability attendees={attendees} window={availabilityWindow} />
            {organizes && (hadGuests || attendees.length > 0) && (
              <View style={styles.allDayRow}>
                <Text style={[styles.fieldText, { flex: 1 }]}>
                  {t('calendar.participants.send_invitations', 'Send invitations to participants')}
                </Text>
                <ToggleSwitch
                  value={sendInvitations}
                  onValueChange={setSendInvitations}
                  accessibilityLabel={t('calendar.participants.send_invitations', 'Send invitations to participants')}
                />
              </View>
            )}
          </Section>

          <Section icon={<EyeOff size={16} color={c.textMuted} />} label={t('calendar.form.visibility', 'Visibility')}>
            <View style={{ gap: spacing.sm }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm }}>
                <Text style={styles.dateLabel}>{t('calendar.form.show_as', 'Show as')}</Text>
                <View style={{ flexDirection: 'row', gap: spacing.xs }}>
                  {(['busy', 'free'] as const).map((opt) => (
                    <Pressable
                      key={opt}
                      onPress={() => { setFreeBusyStatus(opt); setFreeBusyTouched(true); }}
                      style={[
                        styles.dateBtn,
                        freeBusyStatus === opt && { borderColor: c.primary, backgroundColor: c.primaryBg },
                      ]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: freeBusyStatus === opt }}
                    >
                      <Text style={[styles.dateText, freeBusyStatus === opt && { color: c.primary }]}>
                        {opt === 'busy'
                          ? t('calendar.form.show_as_busy', 'Busy')
                          : t('calendar.form.show_as_free', 'Free')}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm }}>
                <Text style={styles.dateLabel}>{t('calendar.form.visibility', 'Visibility')}</Text>
                <View style={{ flexDirection: 'row', gap: spacing.xs }}>
                  {(['public', 'private', 'secret'] as const).map((opt) => (
                    <Pressable
                      key={opt}
                      onPress={() => setPrivacy(opt)}
                      style={[
                        styles.dateBtn,
                        privacy === opt && { borderColor: c.primary, backgroundColor: c.primaryBg },
                      ]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: privacy === opt }}
                    >
                      <Text style={[styles.dateText, privacy === opt && { color: c.primary }]}>
                        {opt === 'public'
                          ? t('calendar.form.visibility_public', 'Public')
                          : opt === 'private'
                            ? t('calendar.form.visibility_private', 'Private')
                            : t('calendar.form.visibility_secret', 'Hidden')}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm }}>
                <Text style={styles.dateLabel}>{t('calendar.form.status', 'Status')}</Text>
                <View style={{ flexDirection: 'row', gap: spacing.xs }}>
                  {(['confirmed', 'tentative', 'cancelled'] as const).map((opt) => (
                    <Pressable
                      key={opt}
                      onPress={() => setEventStatus(opt)}
                      style={[
                        styles.dateBtn,
                        eventStatus === opt && { borderColor: c.primary, backgroundColor: c.primaryBg },
                      ]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: eventStatus === opt }}
                    >
                      <Text style={[styles.dateText, eventStatus === opt && { color: c.primary }]}>
                        {opt === 'confirmed'
                          ? t('calendar.form.status_confirmed', 'Confirmed')
                          : opt === 'tentative'
                            ? t('calendar.form.status_tentative', 'Tentative')
                            : t('calendar.form.status_cancelled', 'Cancelled')}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            </View>
          </Section>

          {isEdit && onDelete && (
            <Pressable
              style={({ pressed }) => [
                styles.deleteBtn,
                pressed && styles.deleteBtnPressed,
              ]}
              onPress={handleDelete}
            >
              <Trash2 size={16} color={c.error} />
              <Text style={styles.deleteBtnText}>{t('calendar.events.delete', 'Delete event')}</Text>
            </Pressable>
          )}
        </ScrollView>

        {showStartDate && (
          <DateTimePickerDialog
            value={start}
            mode="date"
            onClose={() => setShowStartDate(false)}
            onPick={(d) => {
              const next = new Date(start);
              next.setFullYear(d.getFullYear(), d.getMonth(), d.getDate());
              updateStart(next);
            }}
          />
        )}
        {showStartTime && (
          <DateTimePickerDialog
            value={start}
            mode="time"
            onClose={() => setShowStartTime(false)}
            onPick={(d) => {
              const next = new Date(start);
              next.setHours(d.getHours(), d.getMinutes(), 0, 0);
              updateStart(next);
            }}
          />
        )}
        {showEndDate && (
          <DateTimePickerDialog
            value={end}
            mode="date"
            onClose={() => setShowEndDate(false)}
            onPick={(d) => {
              const next = new Date(end);
              next.setFullYear(d.getFullYear(), d.getMonth(), d.getDate());
              updateEnd(next);
            }}
          />
        )}
        {showEndTime && (
          <DateTimePickerDialog
            value={end}
            mode="time"
            onClose={() => setShowEndTime(false)}
            onPick={(d) => {
              const next = new Date(end);
              next.setHours(d.getHours(), d.getMinutes(), 0, 0);
              updateEnd(next);
            }}
          />
        )}
      </SafeAreaView>
    </SafeAreaModal>
  );
}

function Section({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View style={styles.sectionIcon}>{icon}</View>
        <Text style={styles.sectionLabel}>{label}</Text>
      </View>
      <View style={styles.sectionBody}>{children}</View>
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: c.background },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
    gap: spacing.md,
  },
  headerBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
  },
  headerTitle: { flex: 1, ...typography.h3, color: c.text },

  body: { flex: 1 },
  bodyContent: { padding: spacing.lg, gap: spacing.lg, paddingBottom: spacing.xxxl },

  titleInput: {
    ...typography.h2,
    color: c.text,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
    paddingVertical: spacing.sm,
  },

  section: { gap: spacing.sm },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  sectionIcon: { width: 16 },
  sectionLabel: { ...typography.bodyMedium, color: c.textSecondary },
  sectionBody: { gap: spacing.sm },

  fieldButton: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
    justifyContent: 'center',
  },
  fieldText: { ...typography.body, color: c.text },
  // A text field in the field frame. Without a colour of its own a
  // TextInput draws black, invisible on the dark background (#82).
  fieldInput: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
    ...typography.body,
    color: c.text,
  },
  limitRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
  limitText: { ...typography.caption, color: c.warning, flex: 1 },

  calendarRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  calendarSwatch: { width: 12, height: 12, borderRadius: 6 },

  reminderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
  },
  reminderRemove: { padding: 2 },
  customReminderRow: {
    gap: spacing.sm,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    backgroundColor: c.background,
  },
  customAmountInput: {
    ...typography.body,
    color: c.text,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: c.background,
  },
  customUnits: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  unitChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
  },
  unitChipActive: { backgroundColor: c.primary, borderColor: c.primary },
  unitChipText: { ...typography.caption, color: c.text },
  unitChipTextActive: { color: c.primaryForeground },
  addRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  addRowText: { ...typography.body, color: c.primary },
  defaultsCaption: { ...typography.caption, color: c.textMuted },

  popover: {
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    backgroundColor: c.popover,
    overflow: 'hidden',
  },
  popoverRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.borderLight,
  },
  popoverRowActive: { backgroundColor: c.primaryBg },
  popoverRowText: { ...typography.body, color: c.text },

  allDayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.sm,
    backgroundColor: c.background,
    borderWidth: 1,
    borderColor: c.border,
  },
  dateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
  },
  dateLabel: { ...typography.body, color: c.textSecondary, flex: 1 },
  datePickers: { flexDirection: 'row', gap: spacing.sm },
  dateBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.xs,
    backgroundColor: c.background,
    borderWidth: 1,
    borderColor: c.border,
  },
  dateText: { ...typography.body, color: c.text },

  descriptionInput: {
    minHeight: 80,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
    color: c.text,
    ...typography.body,
    textAlignVertical: 'top',
  },

  deleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.errorBorder,
    marginTop: spacing.lg,
  },
  deleteBtnPressed: { backgroundColor: c.errorBg },
  deleteBtnText: { ...typography.bodyMedium, color: c.error },
  });
}
