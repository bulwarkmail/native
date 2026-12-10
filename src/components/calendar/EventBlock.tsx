import React from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions, type StyleProp, type ViewStyle } from 'react-native';
import { TINTED_BAR_WIDTH, type EventBlockColors } from '../../lib/event-colors';
import { EVENT_TIME_LINE_HEIGHT, EVENT_TITLE_LINE_HEIGHT, timedTitleLines } from '../../lib/calendar-time-grid';
import { EventGlyph } from './EventGlyph';

type GlyphEvent = React.ComponentProps<typeof EventGlyph>['event'];

// Events in the week and day grids, shared by the paged WeekView and the
// scrolling TimeGridScrollView. Every event is a solid block of its calendar
// colour with a label colour computed from it; declined and cancelled ones
// are outlined on the page ground with a struck-through title
// (repos/branding/APP.md, "Calendar events"). Callers get the colours from
// eventBlockColors().

/** Corner radius of event blocks and bars. */
export const EVENT_RADIUS = 2;

// Corners on a side the event continues past (the day before or after, the
// week before or after) stay square.
function corners(
  axis: 'vertical' | 'horizontal',
  continuesBefore: boolean,
  continuesAfter: boolean,
  r: number,
): ViewStyle {
  const before = continuesBefore ? 0 : r;
  const after = continuesAfter ? 0 : r;
  return axis === 'vertical'
    ? {
      borderTopLeftRadius: before,
      borderTopRightRadius: before,
      borderBottomLeftRadius: after,
      borderBottomRightRadius: after,
    }
    : {
      borderTopLeftRadius: before,
      borderBottomLeftRadius: before,
      borderTopRightRadius: after,
      borderBottomRightRadius: after,
    };
}

interface TimedEventBlockProps {
  title: string;
  /** The event, for the cake or task box in front of the title (EventGlyph). */
  glyphEvent?: GlyphEvent;
  /** Start time for the second line; null leaves it out. */
  timeLabel: string | null;
  colors: EventBlockColors;
  /** Page ground: a 1px ring in it keeps overlapping blocks apart. */
  ringColor: string;
  /** The event started on an earlier day (square top corners). */
  continuesBefore: boolean;
  /** The event runs into the next day (square bottom corners). */
  continuesAfter: boolean;
  /** Height in the day column; the title wraps over as many lines as it leaves room for. */
  height: number;
  /** Height the title and time keep to when a later event lies over the block. */
  textHeight?: number;
  /** Position and width in the day column. */
  style: StyleProp<ViewStyle>;
  onPress?: () => void;
  /** What a screen reader says: title, date, time (see lib/calendar-a11y). */
  accessibilityLabel?: string;
}

/** A timed event in a day column. */
export function TimedEventBlock({
  title,
  glyphEvent,
  timeLabel,
  colors,
  ringColor,
  continuesBefore,
  continuesAfter,
  height,
  textHeight = height,
  style,
  onPress,
  accessibilityLabel,
}: TimedEventBlockProps) {
  const inactive = colors.border !== null;
  const { fontScale } = useWindowDimensions();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      style={[
        styles.block,
        corners('vertical', continuesBefore, continuesAfter, EVENT_RADIUS),
        { backgroundColor: colors.fill, borderColor: ringColor },
        colors.bar ? styles.blockWithBar : null,
        style,
        { height },
      ]}
    >
      {colors.bar ? <View pointerEvents="none" style={[styles.startBar, { backgroundColor: colors.bar }]} /> : null}
      {inactive && (
        // The calendar-coloured outline sits inside the ring.
        <View
          pointerEvents="none"
          style={[
            styles.outline,
            corners('vertical', continuesBefore, continuesAfter, EVENT_RADIUS - 1),
            { borderColor: colors.border ?? undefined },
          ]}
        />
      )}
      <Text
        style={[styles.blockTitle, { color: colors.text }, inactive && styles.struck]}
        numberOfLines={timedTitleLines(textHeight, timeLabel !== null, fontScale)}
      >
        {glyphEvent ? <EventGlyph event={glyphEvent} size={12} color={colors.text} /> : null}
        {title}
      </Text>
      {timeLabel !== null && (
        <Text style={[styles.blockTime, { color: colors.text }]} numberOfLines={1}>
          {timeLabel}
        </Text>
      )}
    </Pressable>
  );
}

interface AllDayEventBarProps {
  title: string;
  /** The event, for the cake or task box in front of the title (EventGlyph). */
  glyphEvent?: GlyphEvent;
  colors: EventBlockColors;
  /** The event runs in from the week before (square left corners). */
  continuesBefore: boolean;
  /** The event runs on into the week after (square right corners). */
  continuesAfter: boolean;
  /** Position and size in the all-day strip. */
  style: StyleProp<ViewStyle>;
  onPress?: () => void;
  /** What a screen reader says: title, date, time (see lib/calendar-a11y). */
  accessibilityLabel?: string;
}

/** An all-day or multi-day event in the strip above the grid. */
export function AllDayEventBar({
  title,
  glyphEvent,
  colors,
  continuesBefore,
  continuesAfter,
  style,
  onPress,
  accessibilityLabel,
}: AllDayEventBarProps) {
  const inactive = colors.border !== null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      onPress={onPress}
      style={[
        styles.bar,
        corners('horizontal', continuesBefore, continuesAfter, EVENT_RADIUS),
        { backgroundColor: colors.fill },
        colors.bar ? styles.barWithBar : null,
        inactive && [styles.barInactive, { borderColor: colors.border ?? undefined }],
        style,
      ]}
    >
      {colors.bar ? <View pointerEvents="none" style={[styles.startBar, { backgroundColor: colors.bar }]} /> : null}
      <Text style={[styles.barTitle, { color: colors.text }]} numberOfLines={1}>
        {continuesBefore ? '… ' : ''}
        {glyphEvent ? <EventGlyph event={glyphEvent} size={12} color={colors.text} /> : null}
        <Text style={inactive && styles.struck}>{title}</Text>
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  block: {
    position: 'absolute',
    borderWidth: 1,
    paddingHorizontal: 3,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  outline: { ...StyleSheet.absoluteFillObject, borderWidth: 1 },
  // The title clears the light style's bar.
  blockWithBar: { paddingStart: 3 + TINTED_BAR_WIDTH },
  barWithBar: { paddingStart: 4 + TINTED_BAR_WIDTH },
  // "Light event colors": the calendar colour along the start edge.
  startBar: { position: 'absolute', top: 0, bottom: 0, start: 0, width: TINTED_BAR_WIDTH },
  blockTitle: { fontSize: 12, lineHeight: EVENT_TITLE_LINE_HEIGHT, fontWeight: '500' },
  blockTime: { fontSize: 10.5, lineHeight: EVENT_TIME_LINE_HEIGHT, fontWeight: '400', opacity: 0.85 },
  struck: { textDecorationLine: 'line-through' },
  bar: {
    position: 'absolute',
    paddingHorizontal: 4,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  // The outline takes the place of a pixel of padding.
  barInactive: { borderWidth: 1, paddingHorizontal: 3 },
  barTitle: { fontSize: 12, lineHeight: 15, fontWeight: '500' },
});
