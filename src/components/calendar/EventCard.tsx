import React from 'react';
import { View, Text, StyleSheet, Pressable, useWindowDimensions } from 'react-native';
import { Clock, EyeOff, Lock, MapPin, Users } from '../icons';
import { format, startOfDay, addDays } from 'date-fns';
import type { Calendar, CalendarEvent } from '../../api/types';
import { radius, spacing, typography, type ThemePalette } from '../../theme/tokens';
import { useColors, useCvdColor } from '../../theme/colors';
import {
  eventTimeRange,
  getEventColor,
  isTimedEventFullDayOnDate,
  timePattern,
  type TimeFormat,
} from '../../lib/calendar-utils';
import { useCalendarLocale } from '../../lib/calendar-locale';
import { isInactiveEvent } from '../../lib/calendar-participants';
import { gridReplyState, gridTitle } from '../../lib/calendar-reply-state';
import { useLocaleStore } from '../../stores/locale-store';
import { EventGlyph } from './EventGlyph';

interface EventCardProps {
  event: CalendarEvent;
  calendars: Calendar[];
  timeFormat?: TimeFormat;
  /** The user's addresses, to draw events they declined as inactive. */
  currentUserEmails?: string[];
  onPress?: (event: CalendarEvent) => void;
  onLongPress?: (event: CalendarEvent) => void;
  /** The day the row is listed under: a timed event filling it reads as all day. */
  day?: Date;
  /** `phone`: start time, vertical color bar, title, and muted location. */
  variant?: 'list' | 'phone';
}

function participantCount(event: CalendarEvent): number {
  return event.participants ? Object.keys(event.participants).length : 0;
}

/**
 * Scale the phone agenda time column with the user's font scale so longer
 * localized all-day labels (such as German "Ganztägig") stay on one line.
 */
export function phoneTimeColumnWidth(fontScale: number): number {
  return Math.round(76 * Math.max(1, Math.min(fontScale, 1.5)));
}

/**
 * An event as an agenda row: in `list` mode a dot in the calendar colour
 * before the title; in `phone` mode a start-time column, a vertical bar, the
 * title and muted location (matching webmail's phone agenda).
 */
export function EventCard({
  event,
  calendars,
  timeFormat,
  currentUserEmails,
  onPress,
  onLongPress,
  day,
  variant = 'list',
}: EventCardProps) {
  const c = useColors();
  const paint = useCvdColor();
  const { fontScale } = useWindowDimensions();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const { locale, t } = useCalendarLocale();
  const tp = useLocaleStore((s) => s.t);
  const color = paint(getEventColor(event, calendars));
  const range = eventTimeRange(event);
  const { start, end } = range;
  const allDay = range.allDay || (!!day && isTimedEventFullDayOnDate(event, day));
  const fmt = timePattern(timeFormat);
  const time = allDay
    ? t('calendar.events.all_day', 'All day')
    : `${format(start, fmt, { locale })} – ${format(end, fmt, { locale })}`;
  const count = participantCount(event);
  const location = event.locations ? Object.values(event.locations)[0]?.name : undefined;
  const inactive = isInactiveEvent(event, currentUserEmails);

  if (variant === 'phone') {
    const replyState = inactive ? null : gridReplyState(event, currentUserEmails);
    const dayStart = day ? startOfDay(day) : null;
    const isUntil = !allDay && !!dayStart && start < dayStart && end < addDays(dayStart, 1);
    const phoneTime = allDay
      ? t('calendar.events.all_day', 'All day')
      : isUntil
        ? tp('ux_p3_pim_cal.agenda_until', 'until {time}', { time: format(end, fmt, { locale }) })
        : format(start, fmt, { locale });
    const barStyle =
      replyState === 'tentative'
        ? { borderWidth: 1.5, borderStyle: 'dashed' as const, borderColor: color }
        : inactive || replyState
          ? { borderWidth: 1.5, borderColor: color }
          : { backgroundColor: color };

    return (
      <Pressable
        style={({ pressed }) => [styles.phoneRow, pressed && styles.rowPressed]}
        onPress={() => onPress?.(event)}
        onLongPress={() => onLongPress?.(event)}
        accessibilityRole="button"
      >
        <Text style={[styles.phoneTime, { width: phoneTimeColumnWidth(fontScale) }]} numberOfLines={2}>
          {phoneTime}
        </Text>
        <View style={[styles.phoneBar, barStyle]} />
        <View style={styles.phoneBody}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Text style={[styles.phoneTitle, inactive && styles.titleInactive, { flexShrink: 1 }]} numberOfLines={1}>
              <EventGlyph event={event} size={14} color={inactive ? c.mutedForeground : c.text} />
              {event.title || t('calendar.events.no_title', '(No title)')}
            </Text>
            {event.privacy === 'private' ? (
              <View accessibilityLabel={t('calendar.form.visibility_private', 'Private')}>
                <Lock size={12} color={c.textMuted} />
              </View>
            ) : event.privacy === 'secret' ? (
              <View accessibilityLabel={t('calendar.form.visibility_secret', 'Hidden')}>
                <EyeOff size={12} color={c.textMuted} />
              </View>
            ) : null}
          </View>
          {(replyState || location) && (
            <View style={styles.phoneMeta}>
              {replyState === 'needs-action' ? (
                <Text style={styles.phoneReply}>{t('ux_pim_grid.reply', 'Reply')}</Text>
              ) : replyState === 'tentative' ? (
                <Text style={styles.phoneMetaText}>{t('ux_pim_event.status_tentative', 'Maybe')}</Text>
              ) : null}
              {location ? (
                <Text style={styles.phoneMetaText} numberOfLines={1}>
                  {location}
                </Text>
              ) : null}
            </View>
          )}
        </View>
      </Pressable>
    );
  }

  return (
    <Pressable
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      onPress={() => onPress?.(event)}
      onLongPress={() => onLongPress?.(event)}
    >
      <View style={[styles.dot, inactive ? [styles.dotHollow, { borderColor: color }] : { backgroundColor: color }]} />
      <View style={styles.body}>
        <View style={styles.headerRow}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flex: 1 }}>
            <Text style={[styles.title, inactive && styles.titleInactive, { flexShrink: 1 }]} numberOfLines={1}>
              <EventGlyph event={event} size={14} color={inactive ? c.mutedForeground : c.text} />
              {gridTitle(event, event.title || t('calendar.events.no_title', '(No title)'), currentUserEmails)}
            </Text>
            {event.privacy === 'private' ? (
              <View accessibilityLabel={t('calendar.form.visibility_private', 'Private')}>
                <Lock size={12} color={c.textMuted} />
              </View>
            ) : event.privacy === 'secret' ? (
              <View accessibilityLabel={t('calendar.form.visibility_secret', 'Hidden')}>
                <EyeOff size={12} color={c.textMuted} />
              </View>
            ) : null}
          </View>
          {allDay && (
            <Text style={styles.allDayText} numberOfLines={1}>
              {t('calendar.events.all_day', 'All day')}
            </Text>
          )}
          {event.status === 'tentative' && (
            <Text style={styles.allDayText} numberOfLines={1}>
              {t('calendar.detail.tentative', 'Tentative')}
            </Text>
          )}
        </View>
        {!allDay && (
          <View style={styles.detailRow}>
            <Clock size={12} color={c.textMuted} />
            <Text style={styles.detailText}>{time}</Text>
          </View>
        )}
        {location ? (
          <View style={styles.detailRow}>
            <MapPin size={12} color={c.textMuted} />
            <Text style={styles.detailText} numberOfLines={1}>
              {location}
            </Text>
          </View>
        ) : null}
        {count > 0 && (
          <View style={styles.detailRow}>
            <Users size={12} color={c.textMuted} />
            <Text style={styles.detailText}>
              {t('calendar.participants.count', '{count, plural, one {# participant} other {# participants}}', { count })}
            </Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}

const EVENT_DOT = 9;

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  // Bleeds into the list's side padding so the dot lines up with the day
  // headers while the pressed highlight keeps some room around the text.
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    marginHorizontal: -spacing.sm,
    borderRadius: radius.sm,
  },
  rowPressed: { backgroundColor: c.surfaceHover },
  // Centred on the title's line (bodyMedium, 20px).
  dot: {
    width: EVENT_DOT,
    height: EVENT_DOT,
    borderRadius: EVENT_DOT / 2,
    marginTop: (typography.bodyMedium.lineHeight - EVENT_DOT) / 2,
  },
  dotHollow: { borderWidth: 1.5 },
  body: { flex: 1, gap: 4 },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: { ...typography.bodyMedium, color: c.text, flex: 1, minWidth: 0 },
  titleInactive: { textDecorationLine: 'line-through', color: c.mutedForeground },
  allDayText: { ...typography.caption, color: c.textMuted, flexShrink: 0 },
  detailRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  detailText: { ...typography.caption, color: c.textMuted, flexShrink: 1 },
  phoneRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: 12,
    paddingHorizontal: spacing.lg,
    paddingVertical: 8,
  },
  phoneTime: {
    paddingTop: 1,
    fontSize: 14,
    lineHeight: 20,
    fontVariant: ['tabular-nums'],
    color: c.textMuted,
  },
  phoneBar: {
    width: 3.5,
    borderRadius: 2,
  },
  phoneBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  phoneTitle: {
    fontSize: 16,
    lineHeight: 20,
    fontWeight: '500',
    color: c.text,
  },
  phoneMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minWidth: 0,
  },
  phoneReply: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: '500',
    color: c.primary,
  },
  phoneMetaText: {
    fontSize: 14,
    lineHeight: 18,
    color: c.textMuted,
    flexShrink: 1,
  },
  });
}
