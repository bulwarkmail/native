import React from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator } from 'react-native';
import { openExternalUrl } from '../../lib/open-url';
import {
  CalendarPlus, Check, HelpCircle, X, MapPin, Video, Clock, AlertTriangle,
  ChevronDown,
  RosetteDiscountCheck,
  CalendarEvent as CalendarEventIcon, CalendarX, User,
} from '../icons';
import { format, isSameDay } from 'date-fns';
import type { Calendar, Email, CalendarEvent } from '../../api/types';
import { spacing, radius, typography, type ThemePalette } from '../../theme/tokens';
import { useColors, useCvdColor } from '../../theme/colors';
import { fetchCalendarBlobText, findEventsByUid, parseCalendarBlob } from '../../api/calendar';
import { loadEventsInRange, useCalendarStore } from '../../stores/calendar-store';
import { useSettingsStore } from '../../stores/settings-store';
import { useLocaleStore } from '../../stores/locale-store';
import { useAuthStore } from '../../stores/auth-store';
import { toast } from '../../stores/toast-store';
import { currentStoreEpoch, isSameLoginEpoch } from '../../lib/store-epoch';
import {
  asksForAnswer,
  calendarInvitationKey,
  findCalendarAttachment,
  findOwnEventByUid,
  findParticipantByEmail,
  getInvitationDisplayRange,
  getInvitationMethod,
  getInvitationTrustAssessment,
  getOrganizerName,
  invitationZoneLabel,
  isFromOrganizerOf,
  isResponseOnly,
  storedOrganizerEmail,
  buildReplyTo,
  type InvitationMethod,
  type InvitationTrustAssessment,
} from '../../lib/calendar-invitation';
import { useUserCalendarAddresses } from '../../lib/calendar-user-addresses';
import { useInternalMailDomains } from '../../lib/avatar-internal-domains';
import { isOrganizer, participantLimitMessage } from '../../lib/calendar-participants';
import { canCreateEventsIn } from '../../lib/calendar-editability';
import { getCalendarColor, timePattern } from '../../lib/calendar-utils';
import { getDateFnsLocale } from '../../lib/calendar-locale';
import { useCalendarSubscriptionsStore } from '../../stores/calendar-subscriptions-store';
import {
  canRemoveCancelled as canRemoveCancelledMeeting,
  cancellationTargets,
  planCancellationRemoval,
  removeCancelledMeeting,
  sameRecurrenceId,
  type CancellationRemoval,
} from '../../lib/calendar-cancellation';
import { invitationOccurrence, loadInvitationOccurrence } from '../../lib/invitation-occurrence';

const lookupDate = (request: Partial<CalendarEvent>) => loadInvitationOccurrence(request,
  (after, before) => loadEventsInRange(useCalendarStore.getState().calendars, [], after, before));

type BannerState = 'loading' | 'parsed' | 'done' | 'error';
type RsvpStatus = 'accepted' | 'tentative' | 'declined';

interface Props {
  email: Email;
  // Account the email lives in (a shared mailbox's owner); the .ics blob is
  // parsed against it. Undefined for the user's own mailboxes.
  jmapAccountId?: string;
  /** The banner doesn't show all the file of this invitation (calendarInvitationKey) holds. */
  onFileNeeded?: (invitationKey: string) => void;
}

// Literal t() calls so the keys are harvested into the catalog.
function trustReasonText(
  reason: NonNullable<InvitationTrustAssessment['reason']>,
  t: (key: string, fallback?: string) => string,
): string {
  switch (reason) {
    case 'sender_mismatch_unverified':
      return t(
        'calendar.invitation.trust_sender_mismatch_unverified',
        'The sender does not match the organizer and the message is not authenticated.',
      );
    case 'authentication_failed':
      return t('calendar.invitation.trust_authentication_failed', 'This message failed sender authentication (SPF/DKIM/DMARC).');
    case 'sender_mismatch':
      return t('calendar.invitation.trust_sender_mismatch', 'The sender differs from the event organizer.');
    case 'authentication_missing':
      return t('calendar.invitation.trust_authentication_missing', 'The sender could not be verified.');
  }
}

export function CalendarInvitationBanner({ email, jmapAccountId, onFileNeeded }: Props) {
  const enabled = useSettingsStore((s) => s.calendarInvitationParsingEnabled);
  const attachment = React.useMemo(() => findCalendarAttachment(email), [email]);
  const invitationKey = calendarInvitationKey(email, attachment, jmapAccountId);
  if (!attachment || !enabled || !invitationKey) return null;
  return (
    <MessageInvitationBanner
      key={invitationKey}
      email={email}
      jmapAccountId={jmapAccountId}
      attachment={attachment}
      invitationKey={invitationKey}
      onFileNeeded={onFileNeeded}
    />
  );
}

function MessageInvitationBanner({
  email,
  jmapAccountId,
  attachment,
  invitationKey,
  onFileNeeded,
}: Props & {
  attachment: NonNullable<ReturnType<typeof findCalendarAttachment>>;
  invitationKey: string;
}) {
  const c = useColors();
  const paint = useCvdColor();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const locale = useLocaleStore((s) => s.locale);
  const dateLocale = getDateFnsLocale(locale);
  const enabled = true;
  const timeFormat = useSettingsStore((s) => s.calendarTimeFormat);
  const calendars = useCalendarStore((s) => s.calendars);
  const storeEvents = useCalendarStore((s) => s.events);
  const subscriptions = useCalendarSubscriptionsStore((s) => s.subscriptions);
  const importEvents = useCalendarStore((s) => s.importEvents);
  const rsvpEvent = useCalendarStore((s) => s.rsvpEvent);
  const deleteEvent = useCalendarStore((s) => s.deleteEvent);
  const updateEvent = useCalendarStore((s) => s.updateEvent);
  // Login address + identities + aliases, so invitations addressed to an
  // alias still show the RSVP buttons. Only an invitation looks the aliases up.
  const currentUserEmails = useUserCalendarAddresses(true);
  // The organisation's other domains (identities plus the policy's
  // externalMail.domains): an invitation handed in from one of them is
  // internal mail too (webmail #1593).
  const internalMailDomains = useInternalMailDomains();
  // The invitation is loaded once per message, account and calendar part;
  // a mark-read or star hands a new `email` for the same one.
  const latest = React.useRef({ email, attachment, onFileNeeded });
  latest.current = { email, attachment, onFileNeeded };

  const [state, setState] = React.useState<BannerState>('loading');
  const [event, setEvent] = React.useState<Partial<CalendarEvent> | null>(null);
  // The invitation's event as found on the server by UID, for one outside
  // the calendar's loaded window.
  const [serverMatch, setServerMatch] = React.useState<CalendarEvent | null>(null);
  const [method, setMethod] = React.useState<InvitationMethod>('unknown');
  const [rsvpStatus, setRsvpStatus] = React.useState<RsvpStatus | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [calendarId, setCalendarId] = React.useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  // What removing a cancelled meeting from the calendar takes, read from the
  // events stored with its uid; null until known (webmail #1425).
  const [cancelRemoval, setCancelRemoval] = React.useState<CancellationRemoval | null>(null);
  const [cancelTargets, setCancelTargets] = React.useState<CalendarEvent[]>([]);
  const originRef = React.useRef({ login: useAuthStore.getState().activeAccountId, epoch: currentStoreEpoch() });

  React.useEffect(() => {
    let cancelled = false;
    const { email: current, attachment: part } = latest.current;
    if (!invitationKey || !part || !enabled) return;
    setState('loading');
    setServerMatch(null);
    (async () => {
      try {
        const events = await parseCalendarBlob(part.blobId, jmapAccountId);
        if (cancelled) return;
        if (events.length === 0) {
          setState('error');
          latest.current.onFileNeeded?.(invitationKey);
          return;
        }
        const parsed = events[0];
        if (events.some((e) => e.uid !== parsed.uid)) latest.current.onFileNeeded?.(invitationKey);
        setEvent(parsed);
        // The store only holds the calendar's loaded window; look the event
        // up on the server so one already there counts as existing and the
        // RSVP goes to it. Best-effort, must not block the banner.
        if (parsed.recurrenceId) {
          if (invitationOccurrence(useCalendarStore.getState().events, parsed) === undefined) {
            lookupDate(parsed).then((found) => { if (!cancelled) setServerMatch(found); }).catch(() => undefined);
          }
        } else if (parsed.uid && !findOwnEventByUid(useCalendarStore.getState().events, parsed.uid)) {
          findEventsByUid(parsed.uid)
            .then((found) => { if (!cancelled && found[0]) setServerMatch(found[0]); })
            .catch(() => undefined);
        }
        // Explicit method (Content-Type params) first; JMAP usually strips
        // them, so fall back to the raw ICS METHOD line before guessing.
        let detected = getInvitationMethod(parsed, { email: current, attachment: part });
        if (detected === 'unknown') {
          const raw = await fetchCalendarBlobText(part.blobId, jmapAccountId);
          if (cancelled) return;
          detected = getInvitationMethod(parsed, { email: current, attachment: part, rawIcs: raw });
        }
        setMethod(detected);
        setState('parsed');
      } catch {
        if (cancelled) return;
        setState('error');
        latest.current.onFileNeeded?.(invitationKey);
      }
    })();
    return () => { cancelled = true; };
  }, [invitationKey, enabled, jmapAccountId]);

  const isCancellation = state !== 'loading' && method === 'cancel';
  React.useEffect(() => {
    setCancelRemoval(null);
    setCancelTargets([]);
    originRef.current = { login: useAuthStore.getState().activeAccountId, epoch: currentStoreEpoch() };
    if (!isCancellation || !event?.uid) return;
    let current = true;
    findEventsByUid(event.uid)
      .then((stored) => {
        if (!current) return;
        setCancelTargets(cancellationTargets(stored, event));
        setCancelRemoval(planCancellationRemoval(stored, event, email));
      })
      .catch(() => { /* no remove action then */ });
    return () => { current = false; };
  }, [isCancellation, event, email]);

  // Import into the account's default calendar; never into a shared calendar,
  // an iCal subscription (the next feed sync would delete the event) or a
  // read-only one. The user can still pick another writable calendar.
  const candidates = React.useMemo(() => {
    const isSubscriptionCalendar = (id: string) => subscriptions.some((s) => s.calendarId === id);
    return calendars.filter((cal) => !cal.isShared && canCreateEventsIn(cal, isSubscriptionCalendar));
  }, [calendars, subscriptions]);
  const targetCalendar: Calendar | undefined =
    candidates.find((cal) => cal.id === calendarId)
    ?? candidates.find((cal) => cal.isDefault)
    ?? candidates[0];

  // Already imported? Look for the UID among the loaded events, then among
  // what the server lookup found.
  const existing = React.useMemo(() => {
    if (!event?.uid) return null;
    if (event.recurrenceId) {
      const match = invitationOccurrence(storeEvents, event);
      return match === undefined ? serverMatch : match;
    }
    return findOwnEventByUid(storeEvents, event.uid) ?? serverMatch;
  }, [storeEvents, event, serverMatch]);

  const trust = React.useMemo(
    () => (event ? getInvitationTrustAssessment(event, email, method, currentUserEmails, internalMailDomains) : null),
    [event, email, method, currentUserEmails, internalMailDomains],
  );

  if (!attachment || !enabled || state === 'error') return null;

  if (state === 'loading') {
    return (
      <View style={styles.banner}>
        <ActivityIndicator size="small" color={c.primary} />
        <Text style={styles.loadingText}>{t('calendar.invitation.reading', 'Reading invitation…')}</Text>
      </View>
    );
  }
  if (!event) return null;

  // In the user's zone, with its name, for an event at a fixed moment; the
  // organizer's wall clock otherwise read as a device time (webmail #1252).
  const range = getInvitationDisplayRange(event);
  let dateLabel: string | null = null;
  if (range) {
    const time = timePattern(timeFormat);
    if (event.showWithoutTime) {
      const day = 'EEEE, MMM d, yyyy';
      dateLabel = format(range.start, day, { locale: dateLocale })
        + (range.end ? ` – ${format(range.end, day, { locale: dateLocale })}` : '');
    } else {
      dateLabel = format(range.start, `EEE, MMM d · ${time}`, { locale: dateLocale });
      if (range.end) {
        dateLabel += ` – ${format(range.end, isSameDay(range.start, range.end) ? time : `EEE, MMM d · ${time}`, { locale: dateLocale })}`;
      }
      const zone = range.instant ? invitationZoneLabel(range.instant, locale) : null;
      if (zone) dateLabel += ` ${zone}`;
    }
  }
  const organizer = getOrganizerName(event);
  const location = event.locations ? Object.values(event.locations)[0]?.name : undefined;
  const videoUri = event.virtualLocations ? Object.values(event.virtualLocations)[0]?.uri : undefined;
  const me = findParticipantByEmail(existing ?? event, currentUserEmails);
  const canRsvp = asksForAnswer(method) && !!me;
  const myExistingStatus = existing && me ? existing.participants?.[me.id]?.participationStatus : undefined;
  const currentStatus: RsvpStatus | null =
    rsvpStatus
    ?? (myExistingStatus === 'accepted' || myExistingStatus === 'tentative' || myExistingStatus === 'declined'
      ? myExistingStatus
      : null);

  const ensureImportedAndRsvp = async (status: RsvpStatus) => {
    if (busy || !targetCalendar) return;
    if (!isSameLoginEpoch(originRef.current.login, originRef.current.epoch, useAuthStore.getState().activeAccountId)) {
      toast.error(t('account.not_connected', "This account isn't connected"));
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      let target = existing;
      if (event.recurrenceId && !target) {
        if (invitationOccurrence(storeEvents, event) === undefined) target = await lookupDate(event);
        if (target) setServerMatch(target);
      } else if (!target) {
        // Make sure the event exists in a local calendar (dedupes by UID),
        // then find it on the server for its id and participant: the store
        // never sees an event outside the loaded window.
        await importEvents([event], targetCalendar.id);
        target = event.uid ? (await findEventsByUid(event.uid))[0] ?? null : null;
        if (target) setServerMatch(target);
      }
      if (!isSameLoginEpoch(originRef.current.login, originRef.current.epoch, useAuthStore.getState().activeAccountId)) return;
      const participant = target ? findParticipantByEmail(target, currentUserEmails) : null;
      // Never claim success when no response went out.
      if (!target || !participant) throw new Error('No event to respond to');
      await rsvpEvent(target.id, participant.id, status, buildReplyTo(event), target,
        event.recurrenceId ? 'occurrence' : 'series');
      setRsvpStatus(status);
      setNotice(t('calendar.invitation.response_sent', 'Response sent'));
      setState('done');
    } catch (err) {
      // Stalwart 1.0 refuses an answer, too, for a meeting over its
      // participant limit: say so rather than "could not".
      setNotice(participantLimitMessage(err, t) ?? t('calendar.invitation.response_error', 'Could not send your response'));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    if (busy || !targetCalendar) return;
    if (!isSameLoginEpoch(originRef.current.login, originRef.current.epoch, useAuthStore.getState().activeAccountId)) {
      toast.error(t('account.not_connected', "This account isn't connected"));
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const { imported } = await importEvents([event], targetCalendar.id);
      setNotice(
        imported > 0
          ? t('calendar.invitation.added', 'Added to calendar')
          : t('calendar.invitation.already_in_calendar', 'Already in your calendar'),
      );
      setState('done');
    } catch (err) {
      setNotice(participantLimitMessage(err, t) ?? t('calendar.invitation.add_error', 'Could not add the event'));
    } finally {
      setBusy(false);
    }
  };

  // Only the organizer of the stored meeting may cancel it, and the message
  // must be verified as theirs.
  const senderAddress = email.from?.[0]?.email?.toLowerCase() ?? '';
  const userIsSender = !!senderAddress && currentUserEmails.some((a) => a.toLowerCase() === senderAddress);
  const cancelFromOrganizer = cancelRemoval?.kind !== 'not_organizer'
    && (cancelTargets.length === 0 || isFromOrganizerOf(cancelTargets, email));
  const cancelRemovable = isCancellation && !userIsSender
    && (cancelRemoval?.kind === 'delete' || cancelRemoval?.kind === 'exclude');
  const canRemoveCancelled = canRemoveCancelledMeeting({
    isCancellation, userIsSender, trustLevel: trust?.level, fromOrganizer: cancelFromOrganizer, removal: cancelRemoval,
  });
  const cancelOrganizer = cancelRemoval?.kind === 'not_organizer'
    ? cancelRemoval.organizer
    : storedOrganizerEmail(cancelTargets);
  const cancelNotice = isCancellation && !userIsSender && cancelRemoval?.kind === 'not_organizer' && cancelOrganizer
    ? t('calendar.invitation.cancel_not_organizer', 'Only {organizer} can cancel this event (sent by {sender}).', { organizer: cancelOrganizer, sender: senderAddress })
    : cancelRemovable && !canRemoveCancelled
      ? t('calendar.invitation.cancel_unverified', 'This cancellation could not be verified as coming from the organizer.')
      : null;
  const cancellationOutdated = isCancellation && cancelRemoval?.kind === 'outdated';

  const handleRemoveCancelled = async () => {
    const cancel = event;
    if (busy || !cancel.uid) return;
    if (!isSameLoginEpoch(originRef.current.login, originRef.current.epoch, useAuthStore.getState().activeAccountId)) {
      toast.error(t('account.not_connected', "This account isn't connected"));
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const removal = await removeCancelledMeeting(cancel, {
        findEventsByUid: (uid) => findEventsByUid(uid),
        deleteEvent,
        updateEvent,
      }, email);
      if (removal.kind !== 'delete' && removal.kind !== 'exclude') {
        setCancelRemoval(removal);
        return;
      }
      // Occurrences of it in view go as well.
      useCalendarStore.setState((s) => ({
        events: s.events.filter((e) => e.uid !== cancel.uid
          || (Boolean(cancel.recurrenceId) && !sameRecurrenceId(e, cancel))),
      }));
      setServerMatch(null);
      setCancelRemoval({ kind: 'none' });
      setNotice(t('calendar.invitation.removed_from_calendar', 'Removed from your calendar.'));
    } catch {
      setNotice(t('calendar.invitation.remove_error', 'Could not remove the event'));
    } finally {
      setBusy(false);
    }
  };

  const trustColor = trust?.level === 'warning' ? c.error : trust?.level === 'caution' ? c.warning : c.success;

  const isReply = isResponseOnly(method);

  return (
    <View style={[styles.banner, !isReply && trust?.level === 'warning' && styles.bannerWarning]}>
      <View style={styles.headerRow}>
        <View style={styles.iconBadge}>
          <CalendarEventIcon size={18} color={c.primary} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.title} numberOfLines={2}>
            {event.title || t('calendar.invitation.title', 'Calendar invitation')}
          </Text>
          {method === 'cancel' && (
            <Text style={styles.cancelled}>{t('calendar.invitation.cancelled', 'This event was cancelled')}</Text>
          )}
          {cancellationOutdated && (
            <Text style={styles.subtitle}>
              {t('calendar.invitation.cancel_outdated', 'Your calendar has a newer version of this event than this cancellation.')}
            </Text>
          )}
          {cancelNotice && (
            <Text style={styles.subtitle}>{cancelNotice}</Text>
          )}
          {method === 'reply' && (
            <Text style={styles.subtitle}>{t('calendar.invitation.reply', 'A participant replied to this invitation')}</Text>
          )}
          {method === 'counter' && (
            <Text style={styles.subtitle}>
              {isOrganizer(existing ?? event, currentUserEmails)
                ? t('email_viewer.calendar_invitation.counter_info_organizer', 'This attendee proposed changes to your event.')
                : t('email_viewer.calendar_invitation.counter_info', 'This message proposes changes to an event.')}
            </Text>
          )}
          {method === 'declinecounter' && (
            <Text style={styles.subtitle}>
              {t('email_viewer.calendar_invitation.declined_counter_info', 'The organizer declined a counter proposal.')}
            </Text>
          )}
          {method === 'refresh' && (
            <Text style={styles.subtitle}>
              {t('email_viewer.calendar_invitation.refresh_info', 'This message requests the latest event details.')}
            </Text>
          )}
        </View>
      </View>

      {trust && !isReply && (
        <View style={[styles.trustRow, { borderColor: trustColor }]}>
          {trust.level === 'trusted' ? (
            <RosetteDiscountCheck size={14} color={trustColor} />
          ) : (
            <AlertTriangle size={14} color={trustColor} />
          )}
          <Text style={[styles.trustText, { color: trustColor }]} numberOfLines={3}>
            {trust.reason
              ? trustReasonText(trust.reason, t)
              : t('calendar.invitation.trust_verified', 'Sender verified')}
          </Text>
        </View>
      )}

      {dateLabel && (
        <Row icon={<Clock size={16} color={c.textMuted} />} text={dateLabel} styles={styles} />
      )}
      {location ? (
        <Row icon={<MapPin size={16} color={c.textMuted} />} text={location} styles={styles} />
      ) : null}
      {videoUri ? (
        <Pressable style={styles.detailRow} onPress={() => { void openExternalUrl(videoUri, { confirm: true }); }}>
          <Video size={16} color={c.textMuted} />
          <Text style={[styles.detailText, { color: c.primary }]} numberOfLines={1}>
            {t('calendar.invitation.join_video', 'Join video call')}
          </Text>
        </Pressable>
      ) : null}
      {organizer ? (
        <Row
          icon={<User size={16} color={c.textMuted} />}
          text={t('email_viewer.calendar_invitation.organizer', 'Organized by {name}', { name: organizer })}
          styles={styles}
        />
      ) : null}
      {/* The time above is the proposed one, not the calendar's. */}
      {existing && state !== 'done' && method !== 'counter' && (
        <Row
          icon={<Check size={16} color={c.success} />}
          text={t('calendar.invitation.already_in_calendar', 'Already in your calendar')}
          styles={styles}
        />
      )}

      {state !== 'done' && !isReply && !existing && targetCalendar && candidates.length > 1 && (
        <View>
          <Pressable style={styles.calendarPicker} onPress={() => setPickerOpen((v) => !v)}>
            <View style={[styles.calendarSwatch, { backgroundColor: paint(getCalendarColor(targetCalendar)) }]} />
            <Text style={styles.calendarPickerText} numberOfLines={1}>{targetCalendar.name}</Text>
            <ChevronDown size={14} color={c.textMuted} />
          </Pressable>
          {pickerOpen && (
            <View style={styles.calendarList}>
              {candidates.map((cal) => (
                <Pressable
                  key={cal.id}
                  style={[styles.calendarRow, cal.id === targetCalendar.id && styles.calendarRowActive]}
                  onPress={() => { setCalendarId(cal.id); setPickerOpen(false); }}
                >
                  <View style={[styles.calendarSwatch, { backgroundColor: paint(getCalendarColor(cal)) }]} />
                  <Text style={styles.calendarPickerText} numberOfLines={1}>{cal.name}</Text>
                </Pressable>
              ))}
            </View>
          )}
        </View>
      )}

      {notice && <Text style={styles.notice}>{notice}</Text>}

      {state !== 'done' && !isReply && (
        <View style={styles.actions}>
          {canRsvp ? (
            <>
              <RsvpBtn label={t('calendar.invitation.accept', 'Yes')} active={currentStatus === 'accepted'} activeColor={c.success}
                icon={<Check size={16} color={currentStatus === 'accepted' ? c.textInverse : c.success} />}
                disabled={busy} onPress={() => ensureImportedAndRsvp('accepted')} c={c} styles={styles} />
              <RsvpBtn label={t('calendar.invitation.tentative', 'Maybe')} active={currentStatus === 'tentative'} activeColor={c.warning}
                icon={<HelpCircle size={16} color={currentStatus === 'tentative' ? c.textInverse : c.warning} />}
                disabled={busy} onPress={() => ensureImportedAndRsvp('tentative')} c={c} styles={styles} />
              <RsvpBtn label={t('calendar.invitation.decline', 'No')} active={currentStatus === 'declined'} activeColor={c.error}
                icon={<X size={16} color={currentStatus === 'declined' ? c.textInverse : c.error} />}
                disabled={busy} onPress={() => ensureImportedAndRsvp('declined')} c={c} styles={styles} />
            </>
          ) : canRemoveCancelled ? (
            <Pressable
              style={[styles.removeBtn, busy && { opacity: 0.5 }]}
              onPress={() => { void handleRemoveCancelled(); }}
              disabled={busy}
              accessibilityRole="button"
            >
              {busy ? (
                <ActivityIndicator size="small" color={c.error} />
              ) : (
                <CalendarX size={16} color={c.error} />
              )}
              <Text style={styles.removeBtnText}>{t('calendar.invitation.remove_from_calendar', 'Remove from calendar')}</Text>
            </Pressable>
          ) : !existing && method !== 'cancel' ? (
            <Pressable
              style={[styles.importBtn, (busy || !targetCalendar) && { opacity: 0.5 }]}
              onPress={() => { void handleImport(); }}
              disabled={busy || !targetCalendar}
            >
              {busy ? (
                <ActivityIndicator size="small" color={c.primaryForeground} />
              ) : (
                <CalendarPlus size={16} color={c.primaryForeground} />
              )}
              <Text style={styles.importBtnText}>{t('calendar.invitation.add_to_calendar', 'Add to calendar')}</Text>
            </Pressable>
          ) : null}
        </View>
      )}

      {!targetCalendar && state !== 'done' && !isReply && (
        <View style={styles.warnRow}>
          <AlertTriangle size={14} color={c.warning} />
          <Text style={styles.warnText}>{t('calendar.invitation.no_writable_calendar', 'No writable calendar available')}</Text>
        </View>
      )}
    </View>
  );
}

function Row({
  icon, text, styles,
}: {
  icon: React.ReactNode;
  text: string;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <View style={styles.detailRow}>
      {icon}
      <Text style={styles.detailText} numberOfLines={2}>{text}</Text>
    </View>
  );
}

function RsvpBtn({
  label, icon, active, activeColor, disabled, onPress, c, styles,
}: {
  label: string;
  icon: React.ReactNode;
  active: boolean;
  activeColor: string;
  disabled?: boolean;
  onPress: () => void;
  c: ThemePalette;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={[
        styles.rsvpBtn,
        active && { backgroundColor: activeColor, borderColor: activeColor },
        disabled && { opacity: 0.5 },
      ]}
    >
      {icon}
      <Text style={[styles.rsvpBtnText, active && { color: c.textInverse }]}>{label}</Text>
    </Pressable>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    banner: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.md,
      padding: spacing.md,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface,
      gap: spacing.xs,
    },
    bannerWarning: { borderColor: c.errorBorder, backgroundColor: c.errorBg },
    loadingText: { ...typography.caption, color: c.textMuted },
    headerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.xs },
    iconBadge: {
      width: 32, height: 32, borderRadius: radius.sm,
      backgroundColor: c.primaryBg, alignItems: 'center', justifyContent: 'center',
    },
    title: { ...typography.bodySemibold, color: c.text },
    subtitle: { ...typography.caption, color: c.textMuted, marginTop: 2 },
    cancelled: { ...typography.caption, color: c.error, marginTop: 2 },
    trustRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radius.sm,
      borderWidth: 1,
      marginBottom: spacing.xs,
    },
    trustText: { ...typography.caption, flex: 1 },
    detailRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: 2 },
    detailText: { flex: 1, ...typography.caption, color: c.textSecondary },
    calendarPicker: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: 6,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.background,
      marginTop: spacing.xs,
    },
    calendarPickerText: { ...typography.caption, color: c.text, flex: 1 },
    calendarSwatch: { width: 10, height: 10, borderRadius: 5 },
    calendarList: {
      marginTop: 4,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: radius.sm,
      backgroundColor: c.background,
      overflow: 'hidden',
    },
    calendarRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
    },
    calendarRowActive: { backgroundColor: c.primaryBg },
    notice: { ...typography.captionMedium, color: c.primary, marginTop: spacing.xs },
    actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
    rsvpBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.background,
    },
    rsvpBtnText: { ...typography.caption, color: c.text },
    importBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
      backgroundColor: c.primary,
    },
    importBtnText: { ...typography.bodyMedium, color: c.primaryForeground },
    removeBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: c.errorBorder,
      backgroundColor: c.background,
    },
    removeBtnText: { ...typography.bodyMedium, color: c.error },
    warnRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: spacing.xs },
    warnText: { ...typography.caption, color: c.warning },
  });
}
