import React from 'react';
import {
  Alert,
  Animated,
  Dimensions,
  Easing,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from '../../lib/window-controls';
import DateTimePicker from '@react-native-community/datetimepicker';
import {
  Check,
  Clock,
  Flag,
  ListChecks,
  Plus,
  Trash2,
  X,
  CalendarDue,
} from '../icons';
import { format, isBefore, startOfDay } from 'date-fns';
import type { Calendar, CalendarEvent } from '../../api/types';
import { radius, spacing, typography, type ThemePalette } from '../../theme/tokens';
import { useColors, useCvdColor } from '../../theme/colors';
import { useAuthStore } from '../../stores/auth-store';
import { toast } from '../../stores/toast-store';
import { currentStoreEpoch, isSameLoginEpoch } from '../../lib/store-epoch';
import { getCalendarColor, getTaskDueDisplayDate, timePattern, type TimeFormat } from '../../lib/calendar-utils';
import { displayNow, isDisplayToday } from '../../lib/calendar-timezone';
import {
  emptyTaskEditor,
  priorityToLevel,
  submitTaskEditor,
  taskEditorChanged,
  taskEditorFromTask,
  type PriorityLevel,
  type TaskEditorState,
} from '../../lib/task-editor';
import { askBeforeDiscard } from '../../lib/calendar-editor-discard';
import { isWritableCalendar } from '../../lib/calendar-editability';
import { useCalendarLocale } from '../../lib/calendar-locale';
import { formatCalendarDay } from '../../lib/calendar-system';
import { useSheetDrag } from '../../lib/use-sheet-drag';
import { MODAL_ORIENTATIONS } from '../../lib/modal-orientations';
import { useSheetInsets } from '../../lib/use-layout';
import { SafeAreaModal } from '../SafeAreaModal';
import { useCollectionNames } from '../../lib/use-collection-names';

type TaskFilter = 'all' | 'pending' | 'completed' | 'overdue';

interface TasksSheetProps {
  visible: boolean;
  tasks: CalendarEvent[];
  calendars: Calendar[];
  timeFormat?: TimeFormat;
  // Task to open in the editor when the sheet appears (from a calendar chip).
  initialTaskId?: string | null;
  // Open straight on an empty editor (the calendar's "new task" button).
  startNew?: boolean;
  onClose: () => void;
  onCreate: (task: Partial<CalendarEvent>, calendarId: string) => Promise<void> | void;
  onUpdate?: (id: string, changes: Partial<CalendarEvent>) => Promise<void> | void;
  onToggle: (id: string) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
}

function isCompleted(task: CalendarEvent): boolean {
  return task.progress === 'completed' || task.progress === 'cancelled';
}

function isOverdue(task: CalendarEvent): boolean {
  if (isCompleted(task)) return false;
  const d = getTaskDueDisplayDate(task);
  if (!d) return false;
  return isBefore(d, startOfDay(displayNow())) && !isDisplayToday(d);
}

// Open tasks first, overdue first among them, then by due date (soonest
// first, undated last), then by priority, then title.
function compareTasks(a: CalendarEvent, b: CalendarEvent): number {
  const ac = isCompleted(a);
  const bc = isCompleted(b);
  if (ac !== bc) return ac ? 1 : -1;
  const ao = isOverdue(a);
  const bo = isOverdue(b);
  if (ao !== bo) return ao ? -1 : 1;
  const ad = getTaskDueDisplayDate(a)?.getTime() ?? Infinity;
  const bd = getTaskDueDisplayDate(b)?.getTime() ?? Infinity;
  if (ad !== bd) return ad - bd;
  const ap = a.priority || 10;
  const bp = b.priority || 10;
  if (ap !== bp) return ap - bp;
  return (a.title || '').localeCompare(b.title || '');
}

export function TasksSheet({
  visible,
  tasks,
  calendars,
  timeFormat,
  initialTaskId,
  startNew = false,
  onClose,
  onCreate,
  onUpdate,
  onToggle,
  onDelete,
}: TasksSheetProps) {
  const c = useColors();
  const collectionNames = useCollectionNames();
  const paint = useCvdColor();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const { locale, t } = useCalendarLocale();
  const slideY = React.useRef(new Animated.Value(Dimensions.get('window').height)).current;
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const overlayOpacity = React.useRef(new Animated.Value(0)).current;
  // Close, Back, a tap beside the sheet and a drag down ask before they drop
  // a changed task (webmail 13f9f27c4); kept, a dragged sheet comes back.
  const closeRef = React.useRef<() => void>(onClose);
  const dragHandlers = useSheetDrag({
    slideY,
    closedY: Dimensions.get('window').height,
    onClose: React.useCallback(() => closeRef.current(), []),
  });

  const writableCalendars = React.useMemo(
    () => calendars.filter((cal) => isWritableCalendar(cal)),
    [calendars],
  );
  const defaultCalendarId = writableCalendars[0]?.id || '';

  const [filter, setFilter] = React.useState<TaskFilter>('all');
  const [editor, setEditor] = React.useState<TaskEditorState>(() => emptyTaskEditor(defaultCalendarId));
  // The task as the editor was opened on it, to tell typed changes.
  const [baseline, setBaseline] = React.useState<TaskEditorState>(editor);
  const seedEditor = (state: TaskEditorState) => {
    setEditor(state);
    setBaseline(state);
  };
  const [expanded, setExpanded] = React.useState(false);
  const [showDatePicker, setShowDatePicker] = React.useState(false);
  const [showTimePicker, setShowTimePicker] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  const originRef = React.useRef({ login: activeAccountId, epoch: currentStoreEpoch() });

  React.useEffect(() => {
    if (!visible) return;
    originRef.current = { login: useAuthStore.getState().activeAccountId, epoch: currentStoreEpoch() };
    const initial = initialTaskId ? tasks.find((task) => task.id === initialTaskId) : undefined;
    if (initial) {
      seedEditor(taskEditorFromTask(initial, defaultCalendarId));
      setExpanded(true);
    } else {
      seedEditor(emptyTaskEditor(defaultCalendarId));
      setExpanded(startNew);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, initialTaskId, startNew]);

  React.useEffect(() => {
    if (visible && !editor.calendarId && defaultCalendarId) {
      setEditor((e) => ({ ...e, calendarId: defaultCalendarId }));
      setBaseline((b) => (b.calendarId ? b : { ...b, calendarId: defaultCalendarId }));
    }
  }, [visible, editor.calendarId, defaultCalendarId]);

  React.useEffect(() => {
    if (visible) {
      Animated.parallel([
        Animated.timing(slideY, { toValue: 0, duration: 240, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 1, duration: 240, useNativeDriver: true }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(slideY, { toValue: Dimensions.get('window').height, duration: 200, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 0, duration: 200, useNativeDriver: true }),
      ]).start();
    }
  }, [visible, slideY, overlayOpacity]);

  const filtered = React.useMemo(() => {
    let result = tasks;
    switch (filter) {
      case 'pending':
        result = result.filter((task) => !isCompleted(task));
        break;
      case 'completed':
        result = result.filter((task) => task.progress === 'completed');
        break;
      case 'overdue':
        result = result.filter(isOverdue);
        break;
    }
    return [...result].sort(compareTasks);
  }, [tasks, filter]);

  const counts = React.useMemo(() => ({
    all: tasks.length,
    pending: tasks.filter((task) => !isCompleted(task)).length,
    completed: tasks.filter((task) => task.progress === 'completed').length,
    overdue: tasks.filter(isOverdue).length,
  }), [tasks]);

  const resetEditor = () => {
    seedEditor(emptyTaskEditor(defaultCalendarId));
    setExpanded(false);
  };

  const dirty = visible && taskEditorChanged(baseline, editor);
  const springBack = () => {
    Animated.spring(slideY, { toValue: 0, useNativeDriver: true, bounciness: 0 }).start();
  };
  const requestClose = () => askBeforeDiscard(dirty, t, onClose, springBack);
  closeRef.current = requestClose;

  // Close the task sheet without saving if the active login changes underneath it (GHSA-4cgp-4pcq-4m7f).
  React.useEffect(() => {
    if (!visible) return;
    if (!isSameLoginEpoch(originRef.current.login, originRef.current.epoch, activeAccountId)) {
      resetEditor();
      onClose();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAccountId, visible]);

  const handleSave = async () => {
    if (!editor.title.trim() || !editor.calendarId || saving) return;
    if (!isSameLoginEpoch(originRef.current.login, originRef.current.epoch, useAuthStore.getState().activeAccountId)) {
      toast.error(t('account.not_connected', "This account isn't connected"));
      resetEditor();
      onClose();
      return;
    }
    setSaving(true);
    try {
      const result = await submitTaskEditor(editor, tasks, { onCreate, onUpdate });
      if (result.ok) {
        resetEditor();
      } else {
        // Keep the editor as it is so the user can fix it or try again.
        Alert.alert(t('calendar.tasks.save_error', 'Failed to save task'), result.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const dueLabel = (task: CalendarEvent): string | null => {
    const d = getTaskDueDisplayDate(task);
    if (!d || !task.due) return null;
    const hasTime = !task.showWithoutTime && !/^\d{4}-\d{2}-\d{2}$/.test(task.due);
    return hasTime
      ? `${formatCalendarDay(d, locale, 'weekdayMonthDay')} · ${format(d, timePattern(timeFormat), { locale })}`
      : formatCalendarDay(d, locale, 'weekdayMonthDay');
  };

  const priorityColor = (level: PriorityLevel): string =>
    level === 'high' ? c.error : level === 'medium' ? c.warning : level === 'low' ? c.primary : c.textMuted;

  const FILTERS: { value: TaskFilter; key: string; fallback: string }[] = [
    { value: 'all', key: 'calendar.tasks.filter_all', fallback: 'All' },
    { value: 'pending', key: 'calendar.tasks.filter_pending', fallback: 'Pending' },
    { value: 'completed', key: 'calendar.tasks.filter_completed', fallback: 'Completed' },
    { value: 'overdue', key: 'calendar.tasks.filter_overdue', fallback: 'Overdue' },
  ];
  const PRIORITIES: { value: PriorityLevel; key: string; fallback: string }[] = [
    { value: 'none', key: 'calendar.tasks.priority_none', fallback: 'None' },
    { value: 'high', key: 'calendar.tasks.priority_high', fallback: 'High' },
    { value: 'medium', key: 'calendar.tasks.priority_medium', fallback: 'Medium' },
    { value: 'low', key: 'calendar.tasks.priority_low', fallback: 'Low' },
  ];

  return (
    <SafeAreaModal supportedOrientations={MODAL_ORIENTATIONS} visible={visible} transparent animationType="none" statusBarTranslucent onRequestClose={requestClose}>
      <Animated.View style={[styles.overlay, { opacity: overlayOpacity }]}>
        <Pressable style={styles.overlayPress} onPress={requestClose} />
      </Animated.View>

      <Animated.View style={[styles.sheet, { transform: [{ translateY: slideY }], ...sheetInsets }]}>
        <SafeAreaView edges={['bottom']} style={styles.sheetSafe}>
          <View {...dragHandlers}>
            <View style={styles.handleHit}>
              <View style={styles.handle} />
            </View>
            <View style={styles.header}>
              <ListChecks size={20} color={c.text} />
              <Text style={styles.headerTitle}>{t('calendar.tasks.label', 'Tasks')}</Text>
              <Pressable
                onPress={requestClose}
                style={styles.closeBtn}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel={t('common.close', 'Close')}
              >
                <X size={20} color={c.textMuted} />
              </Pressable>
            </View>
          </View>

          <View style={styles.addRow}>
            <TextInput
              accessibilityLabel={t('calendar.tasks.title_placeholder', 'Task title')}
              value={editor.title}
              onChangeText={(v) => setEditor((e) => ({ ...e, title: v }))}
              placeholder={editor.id ? t('calendar.tasks.title_placeholder', 'Task title') : t('calendar.tasks.add_placeholder', 'Add a task…')}
              placeholderTextColor={c.textMuted}
              style={styles.addInput}
              returnKeyType="done"
              onFocus={() => setExpanded(true)}
              onSubmitEditing={() => { void handleSave(); }}
            />
            <Pressable
              onPress={() => { void handleSave(); }}
              disabled={!editor.title.trim() || !editor.calendarId || saving}
              style={[styles.addBtn, (!editor.title.trim() || saving) && styles.addBtnDisabled]}
              accessibilityRole="button"
              accessibilityLabel={editor.id ? t('calendar.tasks.save', 'Save') : t('calendar.tasks.create', 'New Task')}
            >
              {editor.id ? <Check size={18} color={c.primaryForeground} /> : <Plus size={18} color={c.primaryForeground} />}
            </Pressable>
          </View>

          {expanded && (
            <View style={styles.editor}>
              <TextInput
                accessibilityLabel={t('calendar.tasks.description_placeholder', 'Notes')}
                value={editor.description}
                onChangeText={(v) => setEditor((e) => ({ ...e, description: v }))}
                placeholder={t('calendar.tasks.description_placeholder', 'Notes')}
                placeholderTextColor={c.textMuted}
                style={styles.descriptionInput}
                multiline
              />
              <View style={styles.editorRow}>
                <Pressable
                  onPress={() => setShowDatePicker(true)}
                  style={[styles.chip, editor.due && styles.chipActive]}
                >
                  <CalendarDue size={14} color={editor.due ? c.primary : c.textMuted} />
                  <Text style={[styles.chipText, editor.due && styles.chipTextActive]}>
                    {editor.due ? formatCalendarDay(editor.due, locale, 'monthDay') : t('calendar.tasks.due_date', 'Due date')}
                  </Text>
                  {editor.due && (
                    <Pressable
                      hitSlop={6}
                      onPress={() => setEditor((e) => ({ ...e, due: null, withTime: false }))}
                      accessibilityRole="button"
                      accessibilityLabel={t('calendar.tasks.clear_due_date', 'Clear due date')}
                    >
                      <X size={12} color={c.textMuted} />
                    </Pressable>
                  )}
                </Pressable>
                {editor.due && (
                  <Pressable
                    onPress={() => setShowTimePicker(true)}
                    style={[styles.chip, editor.withTime && styles.chipActive]}
                  >
                    <Clock size={14} color={editor.withTime ? c.primary : c.textMuted} />
                    <Text style={[styles.chipText, editor.withTime && styles.chipTextActive]}>
                      {editor.withTime
                        ? format(editor.due, timePattern(timeFormat), { locale })
                        : t('calendar.tasks.add_time', 'Add time')}
                    </Text>
                  </Pressable>
                )}
              </View>
              <View style={styles.editorRow}>
                <Flag size={14} color={c.textMuted} />
                {PRIORITIES.map((p) => {
                  const active = editor.priority === p.value;
                  return (
                    <Pressable
                      key={p.value}
                      onPress={() => setEditor((e) => ({ ...e, priority: p.value }))}
                      style={[styles.chip, active && { borderColor: priorityColor(p.value), backgroundColor: c.surface }]}
                    >
                      <Text style={[styles.chipText, active && { color: priorityColor(p.value) }]}>
                        {t(p.key, p.fallback)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {writableCalendars.length > 1 && (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.calChips} keyboardShouldPersistTaps="handled">
                  {writableCalendars.map((cal) => (
                    <Pressable
                      key={cal.id}
                      onPress={() => setEditor((e) => ({ ...e, calendarId: cal.id }))}
                      style={[styles.calChip, cal.id === editor.calendarId && styles.calChipActive]}
                    >
                      <View style={[styles.calSwatch, { backgroundColor: paint(getCalendarColor(cal)) }]} />
                      <Text style={styles.calChipText} numberOfLines={1}>{collectionNames.calendar(cal)}</Text>
                    </Pressable>
                  ))}
                </ScrollView>
              )}
              {editor.id && (
                <Pressable onPress={() => askBeforeDiscard(dirty, t, resetEditor)} style={styles.cancelEdit}>
                  <Text style={styles.cancelEditText}>{t('calendar.form.cancel', 'Cancel')}</Text>
                </Pressable>
              )}
            </View>
          )}

          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filters} keyboardShouldPersistTaps="handled">
            {FILTERS.map((f) => {
              const active = filter === f.value;
              return (
                <Pressable
                  key={f.value}
                  onPress={() => setFilter(f.value)}
                  style={[styles.filterChip, active && styles.filterChipActive]}
                >
                  <Text style={[styles.filterText, active && styles.filterTextActive]}>
                    {t(f.key, f.fallback)} · {counts[f.value]}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <ScrollView style={styles.list} contentContainerStyle={styles.listContent} keyboardShouldPersistTaps="handled">
            {filtered.length === 0 ? (
              <View style={styles.empty}>
                <ListChecks size={32} color={c.surfaceActive} />
                <Text style={styles.emptyText}>{t('calendar.tasks.no_tasks', 'No tasks')}</Text>
              </View>
            ) : (
              filtered.map((task) => {
                const completed = isCompleted(task);
                const overdue = isOverdue(task);
                const due = dueLabel(task);
                const level = priorityToLevel(task.priority);
                return (
                  <View key={task.id} style={[styles.taskRow, editor.id === task.id && styles.taskRowEditing]}>
                    <Pressable
                      onPress={() => { void onToggle(task.id); }}
                      style={[styles.checkbox, completed && styles.checkboxChecked]}
                      hitSlop={8}
                      accessibilityRole="checkbox"
                      accessibilityLabel={task.title || t('calendar.tasks.no_title', '(No title)')}
                      accessibilityState={{ checked: completed }}
                    >
                      {completed && <Check size={14} color={c.primaryForeground} />}
                    </Pressable>
                    <Pressable
                      style={styles.taskText}
                      onPress={() => {
                        if (!onUpdate || editor.id === task.id) return;
                        askBeforeDiscard(dirty, t, () => {
                          seedEditor(taskEditorFromTask(task, defaultCalendarId));
                          setExpanded(true);
                        });
                      }}
                    >
                      <View style={styles.taskTitleRow}>
                        {level !== 'none' && <Flag size={12} color={priorityColor(level)} />}
                        <Text style={[styles.taskTitle, completed && styles.taskTitleDone]} numberOfLines={2}>
                          {task.title || t('calendar.tasks.no_title', '(No title)')}
                        </Text>
                      </View>
                      {task.description ? (
                        <Text style={styles.taskDescription} numberOfLines={1}>{task.description}</Text>
                      ) : null}
                      {due && (
                        <Text style={[styles.taskDue, overdue && styles.taskDueOverdue]}>{due}</Text>
                      )}
                    </Pressable>
                    <Pressable
                      onPress={() => { void onDelete(task.id); }}
                      hitSlop={8}
                      style={styles.taskDelete}
                      accessibilityRole="button"
                      accessibilityLabel={t('calendar.tasks.delete', 'Delete')}
                    >
                      <Trash2 size={16} color={c.textMuted} />
                    </Pressable>
                  </View>
                );
              })
            )}
          </ScrollView>
        </SafeAreaView>
      </Animated.View>

      {showDatePicker && (
        <DateTimePicker
          value={editor.due ?? displayNow()}
          mode="date"
          display={Platform.OS === 'ios' ? 'spinner' : 'default'}
          onChange={(_, d) => {
            setShowDatePicker(false);
            if (d) {
              setEditor((e) => {
                const next = new Date(e.due ?? d);
                next.setFullYear(d.getFullYear(), d.getMonth(), d.getDate());
                if (!e.withTime) next.setHours(0, 0, 0, 0);
                return { ...e, due: next };
              });
            }
          }}
        />
      )}
      {showTimePicker && (
        <DateTimePicker
          value={editor.due ?? displayNow()}
          mode="time"
          display={Platform.OS === 'ios' ? 'spinner' : 'default'}
          onChange={(_, d) => {
            setShowTimePicker(false);
            if (d) {
              setEditor((e) => {
                const next = new Date(e.due ?? d);
                next.setHours(d.getHours(), d.getMinutes(), 0, 0);
                return { ...e, due: next, withTime: true };
              });
            }
          }}
        />
      )}
    </SafeAreaModal>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
    overlayPress: { flex: 1 },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      maxHeight: '88%',
      backgroundColor: c.background,
      borderTopLeftRadius: radius.xl,
      borderTopRightRadius: radius.xl,
      borderTopWidth: 1,
      borderTopColor: c.border,
    },
    sheetSafe: { paddingTop: spacing.sm, flexShrink: 1 },
    handleHit: { alignItems: 'center', paddingTop: spacing.xs, paddingBottom: spacing.sm },
    handle: { width: 36, height: 4, borderRadius: 2, backgroundColor: c.surfaceActive },

    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.md,
    },
    headerTitle: { flex: 1, ...typography.h3, color: c.text },
    closeBtn: { padding: 4 },

    addRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.sm,
    },
    addInput: {
      flex: 1,
      ...typography.body,
      color: c.text,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: radius.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: c.background,
    },
    addBtn: {
      width: 38,
      height: 38,
      borderRadius: radius.sm,
      backgroundColor: c.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    addBtnDisabled: { opacity: 0.5 },

    editor: { paddingHorizontal: spacing.lg, paddingBottom: spacing.sm, gap: spacing.sm },
    descriptionInput: {
      ...typography.body,
      color: c.text,
      minHeight: 48,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: radius.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: c.background,
      textAlignVertical: 'top',
    },
    editorRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: spacing.sm,
      paddingVertical: 6,
      borderRadius: radius.full,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface,
    },
    chipActive: { borderColor: c.primary, backgroundColor: c.primaryBg },
    chipText: { ...typography.caption, color: c.textMuted },
    chipTextActive: { color: c.primary },
    cancelEdit: { alignSelf: 'flex-end', paddingVertical: 4 },
    cancelEditText: { ...typography.caption, color: c.primary },

    calChips: { gap: spacing.sm },
    calChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.full,
      borderWidth: 1,
      borderColor: c.border,
      maxWidth: 160,
    },
    calChipActive: { borderColor: c.primary, backgroundColor: c.primaryBg },
    calSwatch: { width: 10, height: 10, borderRadius: 5 },
    calChipText: { ...typography.caption, color: c.text, flexShrink: 1 },

    filters: { paddingHorizontal: spacing.lg, paddingBottom: spacing.sm, gap: spacing.sm },
    filterChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.full,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.border,
    },
    filterChipActive: { backgroundColor: c.primary, borderColor: c.primary },
    filterText: { ...typography.caption, color: c.text },
    filterTextActive: { color: c.primaryForeground },

    list: { flexGrow: 0 },
    listContent: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
    empty: { alignItems: 'center', paddingVertical: spacing.xxl, gap: spacing.sm },
    emptyText: { ...typography.body, color: c.textMuted },

    taskRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.sm,
      borderBottomWidth: 1,
      borderBottomColor: c.borderLight,
    },
    taskRowEditing: { backgroundColor: c.primaryBg },
    checkbox: {
      width: 22,
      height: 22,
      borderRadius: radius.xs,
      borderWidth: 2,
      borderColor: c.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkboxChecked: { backgroundColor: c.primary, borderColor: c.primary },
    taskText: { flex: 1 },
    taskTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    taskTitle: { ...typography.body, color: c.text, flexShrink: 1 },
    taskTitleDone: { textDecorationLine: 'line-through', color: c.textMuted },
    taskDescription: { ...typography.caption, color: c.textMuted, marginTop: 1 },
    taskDue: { ...typography.caption, color: c.textMuted, marginTop: 2 },
    taskDueOverdue: { color: c.error },
    taskDelete: { padding: 4 },
  });
}
