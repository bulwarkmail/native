import React from 'react';
import {
  Animated,
  Dimensions,
  Easing,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  Check, X, Upload, Rss, Shuffle, Star, Plus, Pencil, Trash2, RefreshCw, ArrowUp, ArrowDown,
  TrashX,
  Share,
  type AppIcon,
} from '../icons';
import type { Calendar } from '../../api/types';
import { radius, spacing, typography, type ThemePalette } from '../../theme/tokens';
import { useColors, useCvdColor } from '../../theme/colors';
import { useAnimDuration } from '../../theme/dynamic';
import { CALENDAR_COLOR_PALETTE, calendarColorName, getCalendarColor } from '../../lib/calendar-utils';
import { BIRTHDAY_CALENDAR_ID } from '../../lib/birthday-calendar';
import { isWritableCalendar } from '../../lib/calendar-editability';
import { useLocaleStore } from '../../stores/locale-store';
import { MODAL_ORIENTATIONS } from '../../lib/modal-orientations';
import { SafeAreaModal } from '../SafeAreaModal';
import { useCollectionNames } from '../../lib/use-collection-names';
import { DrawerPanel } from '../DrawerPanel';

/** A calendar view listed at the top of the drawer. */
export interface DrawerViewOption {
  key: string;
  label: string;
  Icon: AppIcon;
}

interface CalendarSidebarDrawerProps {
  visible: boolean;
  views?: DrawerViewOption[];
  activeView?: string;
  onSelectView?: (key: string) => void;
  onRefresh?: () => void;
  calendars: Calendar[];
  /**
   * Task-only lists, listed below the calendars with the same tick, which
   * also steers their tasks on the grid (webmail calendar-sidebar-panel).
   */
  taskLists?: Calendar[];
  hiddenCalendarIds: string[];
  onToggle: (id: string) => void;
  onClose: () => void;
  onImport?: () => void;
  onManageSubscriptions?: () => void;
  onCreate?: () => void;
  // Long-press actions. Set-default / rename / share / clear / delete apply
  // to the user's own calendars; color change applies to own calendars
  // (server-side) and shared calendars (per-viewer recolor).
  onSetDefault?: (calendar: Calendar) => void;
  /** The shared calendar the user made their default, in place of their own. */
  chosenDefaultId?: string;
  onSetColor?: (calendar: Calendar, color: string) => void;
  onResetColor?: (calendar: Calendar) => void;
  onRename?: (calendar: Calendar) => void;
  onShare?: (calendar: Calendar) => void;
  onClear?: (calendar: Calendar) => void;
  onDelete?: (calendar: Calendar) => void;
  // Move one of the user's own calendars next to `targetId`, a neighbour in
  // the same section (before it when moving up, after it when moving down).
  onMove?: (calendar: Calendar, targetId: string) => void;
  // Client-side iCal subscriptions are managed from the subscriptions sheet.
  isSubscriptionCalendar?: (calendarId: string) => boolean;
}

export function CalendarSidebarDrawer({
  visible,
  views,
  activeView,
  onSelectView,
  onRefresh,
  calendars,
  taskLists = [],
  hiddenCalendarIds,
  onToggle,
  onClose,
  onImport,
  onManageSubscriptions,
  onCreate,
  onSetDefault,
  chosenDefaultId,
  onSetColor,
  onResetColor,
  onRename,
  onShare,
  onClear,
  onDelete,
  onMove,
  isSubscriptionCalendar,
}: CalendarSidebarDrawerProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const slideX = React.useRef(new Animated.Value(-Dimensions.get('window').width)).current;
  const overlayOpacity = React.useRef(new Animated.Value(0)).current;
  const openDuration = useAnimDuration(240);
  const closeDuration = useAnimDuration(200);
  const t = useLocaleStore((s) => s.t);
  const [expandedId, setExpandedId] = React.useState<string | null>(null);

  // Also kicked from the Modal's onShow — the first open fires this effect
  // before the modal's native view exists, so that animation is dropped and
  // the drawer stays parked off-screen until the second open.
  const runOpen = React.useCallback(() => {
    Animated.parallel([
      Animated.timing(slideX, {
        toValue: 0,
        duration: openDuration,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(overlayOpacity, {
        toValue: 1,
        duration: openDuration,
        useNativeDriver: true,
      }),
    ]).start();
  }, [slideX, overlayOpacity, openDuration]);

  React.useEffect(() => {
    if (visible) {
      runOpen();
    } else {
      setExpandedId(null);
      Animated.parallel([
        Animated.timing(slideX, {
          toValue: -Dimensions.get('window').width,
          duration: closeDuration,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(overlayOpacity, {
          toValue: 0,
          duration: closeDuration,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [visible, runOpen, slideX, overlayOpacity, closeDuration]);

  const hiddenSet = React.useMemo(() => new Set(hiddenCalendarIds), [hiddenCalendarIds]);

  const sharedCalendars = calendars.filter((cal) => cal.isShared);
  const myCalendars = calendars.filter((cal) => !cal.isShared && isWritableCalendar(cal));
  const subscribed = calendars.filter((cal) => !cal.isShared && !isWritableCalendar(cal));

  const sectionProps = {
    hiddenSet,
    onToggle,
    expandedId,
    onExpand: setExpandedId,
    onSetDefault,
    chosenDefaultId,
    onSetColor,
    onResetColor,
    onRename,
    onShare,
    onClear,
    onDelete,
    onMove,
    isSubscriptionCalendar,
  };

  return (
    <SafeAreaModal supportedOrientations={MODAL_ORIENTATIONS}
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
      onShow={runOpen}
    >
      <Animated.View style={[styles.overlay, { opacity: overlayOpacity }]}>
        <Pressable style={styles.overlayPress} onPress={onClose} />
      </Animated.View>

      <Animated.View
        style={[styles.drawer, { transform: [{ translateX: slideX }] }]}
      >
        <DrawerPanel style={styles.drawerSafe}>
          <View style={styles.header}>
            <Pressable
              onPress={onClose}
              style={styles.headerClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('common.close', 'Close')}
            >
              <X size={20} color={c.text} />
            </Pressable>
            <Text style={styles.headerTitle}>{t('calendar.title', 'Calendar')}</Text>
          </View>

          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
            {views && views.length > 0 && (
              <View style={styles.viewsSection}>
                {views.map(({ key, label, Icon }) => {
                  const active = key === activeView;
                  return (
                    <Pressable
                      key={key}
                      onPress={() => onSelectView?.(key)}
                      style={({ pressed }) => [
                        styles.viewRow,
                        active && styles.viewRowActive,
                        pressed && !active && styles.rowPressed,
                      ]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                    >
                      <Icon size={16} color={active ? c.text : c.textSecondary} />
                      <Text style={[styles.viewText, active && styles.viewTextActive]}>{label}</Text>
                    </Pressable>
                  );
                })}
                {onRefresh && (
                  <Pressable
                    onPress={onRefresh}
                    style={({ pressed }) => [styles.viewRow, styles.refreshRow, pressed && styles.rowPressed]}
                    accessibilityRole="button"
                  >
                    <RefreshCw size={16} color={c.textSecondary} />
                    <Text style={styles.viewText}>{t('common.refresh', 'Refresh')}</Text>
                  </Pressable>
                )}
              </View>
            )}

            {calendars.length === 0 && (
              <Text style={styles.empty}>{t('calendar.drawer.no_calendars', 'No calendars yet.')}</Text>
            )}

            {myCalendars.length > 0 && (
              <Section title={t('calendar.drawer.my_calendars', 'My calendars')} calendars={myCalendars} {...sectionProps} />
            )}

            {sharedCalendars.length > 0 && (
              <Section title={t('calendar.drawer.shared_with_me', 'Shared with me')} calendars={sharedCalendars} {...sectionProps} />
            )}

            {subscribed.length > 0 && (
              <Section title={t('calendar.drawer.subscribed', 'Subscribed')} calendars={subscribed} {...sectionProps} />
            )}

            {taskLists.length > 0 && (
              <Section
                title={t('ux_pim_calendar.task_lists', 'Task lists')}
                calendars={taskLists}
                {...sectionProps}
                onSetDefault={undefined}
              />
            )}

            {(onImport || onManageSubscriptions || onCreate) && (
              <View style={styles.actionsSection}>
                {onCreate && (
                  <Pressable
                    onPress={onCreate}
                    style={({ pressed }) => [styles.actionRow, pressed && styles.rowPressed]}
                  >
                    <Plus size={18} color={c.textSecondary} />
                    <Text style={styles.actionText}>{t('calendar.management.new_calendar', 'New calendar')}</Text>
                  </Pressable>
                )}
                {onManageSubscriptions && (
                  <Pressable
                    onPress={onManageSubscriptions}
                    style={({ pressed }) => [styles.actionRow, pressed && styles.rowPressed]}
                  >
                    <Rss size={18} color={c.textSecondary} />
                    <Text style={styles.actionText}>{t('calendar.subscription.section_title', 'iCal Subscriptions')}</Text>
                  </Pressable>
                )}
                {onImport && (
                  <Pressable
                    onPress={onImport}
                    style={({ pressed }) => [styles.actionRow, pressed && styles.rowPressed]}
                  >
                    <Upload size={18} color={c.textSecondary} />
                    <Text style={styles.actionText}>{t('calendar.import.title', 'Import Calendar')}</Text>
                  </Pressable>
                )}
              </View>
            )}
          </ScrollView>
        </DrawerPanel>
      </Animated.View>
    </SafeAreaModal>
  );
}

function Section({
  title,
  calendars,
  hiddenSet,
  onToggle,
  expandedId,
  onExpand,
  onSetDefault,
  chosenDefaultId,
  onSetColor,
  onResetColor,
  onRename,
  onShare,
  onClear,
  onDelete,
  onMove,
  isSubscriptionCalendar,
}: {
  title: string;
  calendars: Calendar[];
  hiddenSet: Set<string>;
  onToggle: (id: string) => void;
  expandedId: string | null;
  onExpand: (id: string | null) => void;
  onSetDefault?: (calendar: Calendar) => void;
  chosenDefaultId?: string;
  onSetColor?: (calendar: Calendar, color: string) => void;
  onResetColor?: (calendar: Calendar) => void;
  onRename?: (calendar: Calendar) => void;
  onShare?: (calendar: Calendar) => void;
  onClear?: (calendar: Calendar) => void;
  onDelete?: (calendar: Calendar) => void;
  onMove?: (calendar: Calendar, targetId: string) => void;
  isSubscriptionCalendar?: (calendarId: string) => boolean;
}) {
  const c = useColors();
  const collectionNames = useCollectionNames();
  const paint = useCvdColor();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  // Neighbours a calendar can move past: the server calendars of this section.
  const orderable = calendars.filter((cal) => cal.id !== BIRTHDAY_CALENDAR_ID);
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {calendars.map((cal) => {
        const visible = !hiddenSet.has(cal.id);
        const isBirthday = cal.id === BIRTHDAY_CALENDAR_ID;
        const isSubscription = !!isSubscriptionCalendar?.(cal.id);
        const isOwn = !cal.isShared && !isBirthday && !isSubscription;
        // A shared calendar's own isDefault is its owner's.
        const isDefault = chosenDefaultId ? cal.id === chosenDefaultId : !!cal.isDefault && !cal.isShared;
        const canSetDefault = !!onSetDefault && !isBirthday && !isSubscription && isWritableCalendar(cal) && !isDefault;
        // Own calendars recolour server-side; shared ones and the birthdays
        // locally (#345).
        const canRecolor = !!onSetColor && (!!cal.isShared || isOwn || isBirthday);
        const canRename = !!onRename && isOwn;
        const canShare = !!onShare && !isBirthday && !isSubscription && (cal.myRights ? cal.myRights.mayShare === true : isOwn);
        const canClear = !!onClear && isOwn && isWritableCalendar(cal);
        // Like webmail: the default calendar and shared calendars can't be deleted.
        const canDelete = !!onDelete && isOwn && !cal.isDefault && (!cal.myRights || cal.myRights.mayDelete !== false);
        const orderIndex = orderable.indexOf(cal);
        const previousId = isOwn && orderIndex > 0 ? orderable[orderIndex - 1].id : undefined;
        const nextId = isOwn && orderIndex >= 0 ? orderable[orderIndex + 1]?.id : undefined;
        const canMove = !!onMove && (!!previousId || !!nextId);
        const hasActions = canSetDefault || canRecolor || canRename || canShare || canClear || canDelete || canMove;
        const expanded = expandedId === cal.id && hasActions;
        return (
          <View key={cal.id}>
            <Pressable
              onPress={() => onToggle(cal.id)}
              onLongPress={hasActions ? () => onExpand(expanded ? null : cal.id) : undefined}
              style={({ pressed }) => [
                styles.row,
                pressed && styles.rowPressed,
              ]}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: visible }}
            >
              <View
                style={[
                  styles.swatch,
                  {
                    backgroundColor: visible ? paint(getCalendarColor(cal)) : 'transparent',
                    borderColor: paint(getCalendarColor(cal)),
                  },
                ]}
              >
                {visible && <Check size={12} color={c.textInverse} />}
              </View>
              <Text style={[styles.rowName, !visible && styles.rowNameMuted]} numberOfLines={1}>
                {collectionNames.calendar(cal)}
              </Text>
              {isDefault && (
                <Star size={14} color={c.textMuted} fill={c.textMuted} />
              )}
            </Pressable>

            {expanded && (
              <View style={styles.actionsPanel}>
                {/* The panel stays open so a calendar can be moved several places. */}
                {canMove && previousId && (
                  <Pressable
                    onPress={() => onMove!(cal, previousId)}
                    style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                    accessibilityRole="button"
                  >
                    <ArrowUp size={16} color={c.textSecondary} />
                    <Text style={styles.panelRowText}>{t('settings.account.accounts.move_up', 'Move up')}</Text>
                  </Pressable>
                )}
                {canMove && nextId && (
                  <Pressable
                    onPress={() => onMove!(cal, nextId)}
                    style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                    accessibilityRole="button"
                  >
                    <ArrowDown size={16} color={c.textSecondary} />
                    <Text style={styles.panelRowText}>{t('settings.account.accounts.move_down', 'Move down')}</Text>
                  </Pressable>
                )}
                {canSetDefault && (
                  <Pressable
                    onPress={() => { onExpand(null); onSetDefault!(cal); }}
                    style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                  >
                    <Star size={16} color={c.textSecondary} />
                    <Text style={styles.panelRowText}>{t('calendar.management.set_default', 'Set as default')}</Text>
                  </Pressable>
                )}
                {canRename && (
                  <Pressable
                    onPress={() => { onExpand(null); onRename!(cal); }}
                    style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                  >
                    <Pencil size={16} color={c.textSecondary} />
                    <Text style={styles.panelRowText}>{t('calendar.management.edit', 'Edit')}</Text>
                  </Pressable>
                )}
                {canRecolor && (
                  <>
                    <View style={styles.paletteRow}>
                      {CALENDAR_COLOR_PALETTE.map((color) => {
                        const active = cal.color?.toLowerCase() === color.toLowerCase();
                        return (
                          <Pressable
                            key={color}
                            onPress={() => { onExpand(null); onSetColor!(cal, color); }}
                            style={[
                              styles.paletteSwatch,
                              { backgroundColor: color },
                              active && styles.paletteSwatchActive,
                            ]}
                            accessibilityRole="radio"
                            accessibilityLabel={calendarColorName(color, t)}
                            accessibilityState={{ selected: active }}
                          >
                            {active && <Check size={12} color={c.textInverse} />}
                          </Pressable>
                        );
                      })}
                    </View>
                    {!!onResetColor && cal.isShared && cal.colorIsLocalOverride && (
                      <Pressable
                        onPress={() => { onExpand(null); onResetColor(cal); }}
                        style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                      >
                        <Shuffle size={16} color={c.textSecondary} />
                        <Text style={styles.panelRowText}>{t('calendar.management.random_color', 'New random color')}</Text>
                      </Pressable>
                    )}
                  </>
                )}
                {canShare && (
                  <Pressable
                    onPress={() => { onExpand(null); onShare!(cal); }}
                    style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                  >
                    <Share size={16} color={c.textSecondary} />
                    <Text style={styles.panelRowText}>{t('calendar.management.share', 'Share calendar')}</Text>
                  </Pressable>
                )}
                {canClear && (
                  <Pressable
                    onPress={() => { onExpand(null); onClear!(cal); }}
                    style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                  >
                    <TrashX size={16} color={c.textSecondary} />
                    <Text style={styles.panelRowText}>{t('calendar.management.clear_events', 'Clear events')}</Text>
                  </Pressable>
                )}
                {canDelete && (
                  <Pressable
                    onPress={() => { onExpand(null); onDelete!(cal); }}
                    style={({ pressed }) => [styles.panelRow, pressed && styles.rowPressed]}
                  >
                    <Trash2 size={16} color={c.error} />
                    <Text style={[styles.panelRowText, { color: c.error }]}>{t('calendar.management.delete', 'Delete')}</Text>
                  </Pressable>
                )}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  overlayPress: { flex: 1 },
  drawer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    width: '85%',
    maxWidth: 340,
    backgroundColor: c.secondary,
    borderRightWidth: 1,
    borderRightColor: c.border,
  },
  drawerSafe: { flex: 1 },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  headerClose: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
  },
  headerTitle: { ...typography.h3, color: c.text },

  scroll: { flex: 1 },

  viewsSection: {
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  // Same rows as the mail drawer's folders (SidebarDrawer).
  viewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    minHeight: 44,
    borderLeftWidth: 2,
    borderLeftColor: 'transparent',
  },
  viewRowActive: { backgroundColor: c.accent, borderLeftColor: c.primary },
  refreshRow: { marginTop: spacing.xs },
  viewText: { ...typography.body, color: c.text },
  viewTextActive: { ...typography.bodySemibold },
  scrollContent: { paddingBottom: spacing.lg },

  empty: {
    ...typography.body,
    color: c.textMuted,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
  },

  section: { paddingTop: spacing.md },
  sectionTitle: {
    ...typography.bodySemibold,
    color: c.text,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    minHeight: 44,
  },
  rowPressed: { backgroundColor: c.surfaceHover },
  swatch: {
    width: 18,
    height: 18,
    borderRadius: radius.xs,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowName: { flex: 1, ...typography.body, color: c.text },
  rowNameMuted: { color: c.textMuted },

  actionsPanel: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    backgroundColor: c.surface,
    overflow: 'hidden',
  },
  panelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 40,
  },
  panelRowText: { ...typography.body, color: c.text },
  paletteRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  paletteSwatch: {
    width: 24,
    height: 24,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  paletteSwatchActive: {
    borderWidth: 2,
    borderColor: c.text,
  },

  actionsSection: {
    marginTop: spacing.lg,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: c.border,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    minHeight: 44,
  },
  actionText: { ...typography.body, color: c.text },
  });
}
