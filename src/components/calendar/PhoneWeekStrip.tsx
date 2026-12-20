import React from 'react';
import {
  I18nManager,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { addDays, format, isSameDay, startOfWeek } from 'date-fns';
import type { Calendar, CalendarEvent } from '../../api/types';
import { getEventDayBounds, dayKey } from '../../lib/calendar-utils';
import { isDisplayToday } from '../../lib/calendar-timezone';
import { useCalendarLocale } from '../../lib/calendar-locale';
import { dayNumberLabel, fullDateLabel } from '../../lib/calendar-system';
import { useColors, useCvdColor } from '../../theme/colors';
import { getEventColor } from '../../lib/calendar-utils';
import type { ThemePalette } from '../../theme/tokens';

/** At most this many dots under a day; more events add none. */
export const WEEK_STRIP_DOTS = 3;

export interface WeekStripDot {
  color: string;
  /** Not answered, declined or cancelled: drawn as a ring. */
  hollow: boolean;
}

/**
 * The dots under each day of the week starting `weekStart`: one per event
 * on that day in the order given, at most WEEK_STRIP_DOTS. Pure, for testing.
 */
export function weekStripDots(
  weekStart: Date,
  events: CalendarEvent[],
  dotOf: (event: CalendarEvent) => WeekStripDot,
): Map<string, WeekStripDot[]> {
  const days = new Map<string, WeekStripDot[]>();
  for (let i = 0; i < 7; i++) {
    days.set(dayKey(addDays(weekStart, i)), []);
  }
  const weekEnd = addDays(weekStart, 7);
  for (const event of events) {
    let bounds: { startDay: Date; endDay: Date };
    try {
      bounds = getEventDayBounds(event);
    } catch {
      continue;
    }
    if (isNaN(bounds.startDay.getTime()) || isNaN(bounds.endDay.getTime())) continue;
    if (bounds.endDay < weekStart || bounds.startDay >= weekEnd) continue;
    const cursor = new Date(Math.max(bounds.startDay.getTime(), weekStart.getTime()));
    while (cursor <= bounds.endDay && cursor < weekEnd) {
      const dots = days.get(dayKey(cursor));
      if (dots && dots.length < WEEK_STRIP_DOTS) dots.push(dotOf(event));
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  return days;
}

interface PhoneWeekStripProps {
  /** The day the list shows at its top; its week is the one drawn. */
  day: Date;
  weekStartsOn: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  events: CalendarEvent[];
  calendars: Calendar[];
  /** Whether an event is drawn hollow (not answered, declined, cancelled). */
  isHollow: (event: CalendarEvent) => boolean;
  onPickDay: (day: Date) => void;
  /** Called with -7 or 7 when the user swipes horizontally across the strip. */
  onStepWeek?: (days: number) => void;
}

const SWIPE_DISTANCE = 40;

/**
 * The week above the phone's calendar list: weekday, date and up to three
 * dots per day, today filled in, the day at the top of the list marked.
 * Tapping picks a day; swiping horizontally steps the week.
 */
export function PhoneWeekStrip({
  day,
  weekStartsOn,
  events,
  calendars,
  isHollow,
  onPickDay,
  onStepWeek,
}: PhoneWeekStripProps) {
  const c = useColors();
  const paint = useCvdColor();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const { locale, system } = useCalendarLocale();

  const weekStart = React.useMemo(
    () => startOfWeek(day, { weekStartsOn }),
    [day, weekStartsOn],
  );
  const dots = React.useMemo(
    () =>
      weekStripDots(weekStart, events, (event) => ({
        color: paint(getEventColor(event, calendars)),
        hollow: isHollow(event),
      })),
    [weekStart, events, calendars, paint, isHollow],
  );

  const onStepWeekRef = React.useRef(onStepWeek);
  onStepWeekRef.current = onStepWeek;

  const panResponder = React.useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gs) =>
          !!onStepWeekRef.current && Math.abs(gs.dx) > 12 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.5,
        onPanResponderRelease: (_evt, gs) => {
          if (!onStepWeekRef.current || Math.abs(gs.dx) < SWIPE_DISTANCE) return;
          const step = gs.dx < 0 ? 7 : -7;
          onStepWeekRef.current(I18nManager.isRTL ? -step : step);
        },
      }),
    [],
  );

  return (
    <View style={styles.strip} {...panResponder.panHandlers}>
      {Array.from({ length: 7 }, (_, i) => {
        const date = addDays(weekStart, i);
        const key = dayKey(date);
        const today = isDisplayToday(date);
        const current = isSameDay(date, day);
        const dayDots = dots.get(key) ?? [];
        return (
          <Pressable
            key={key}
            style={styles.cell}
            onPress={() => onPickDay(date)}
            accessibilityRole="button"
            accessibilityLabel={fullDateLabel(date, system, locale)}
            accessibilityState={{ selected: current }}
          >
            <Text style={[styles.weekday, today && styles.weekdayToday]} numberOfLines={1}>
              {format(date, 'EEE', { locale })}
            </Text>
            <View style={[styles.dayCircle, today ? styles.dayCircleToday : current ? styles.dayCircleCurrent : undefined]}>
              <Text
                style={[
                  styles.dayNumber,
                  today ? styles.dayNumberToday : current ? styles.dayNumberCurrent : undefined,
                ]}
              >
                {dayNumberLabel(date, system)}
              </Text>
            </View>
            <View style={styles.dotRow} importantForAccessibility="no-hide-descendants">
              {dayDots.map((dot, idx) => (
                <View
                  key={idx}
                  style={[
                    styles.dot,
                    dot.hollow
                      ? { borderWidth: 1.5, borderColor: dot.color }
                      : { backgroundColor: dot.color },
                  ]}
                />
              ))}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    strip: {
      flexDirection: 'row',
      paddingHorizontal: 4,
      paddingBottom: 6,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      backgroundColor: c.background,
    },
    cell: {
      flex: 1,
      minHeight: 64,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
    },
    weekday: {
      fontSize: 12,
      lineHeight: 16,
      color: c.textMuted,
    },
    weekdayToday: {
      color: c.primary,
    },
    dayCircle: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dayCircleToday: {
      backgroundColor: c.primary,
    },
    dayCircleCurrent: {
      backgroundColor: c.muted,
    },
    dayNumber: {
      fontSize: 16,
      lineHeight: 20,
      fontVariant: ['tabular-nums'],
      color: c.text,
    },
    dayNumberToday: {
      color: c.primaryForeground,
      fontWeight: '600',
    },
    dayNumberCurrent: {
      color: c.text,
      fontWeight: '600',
    },
    dotRow: {
      height: 6,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 2,
    },
    dot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
  });
}
