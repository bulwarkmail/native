import React from 'react';
import {
  View, Text, StyleSheet, ScrollView, Pressable, Animated, Easing, Alert, ActivityIndicator,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SafeAreaView } from '../../lib/window-controls';
import { Upload, X, Check, AlertTriangle, Clock, AlertCircle } from '../icons';
import { format } from 'date-fns';
import type { Calendar, CalendarEvent } from '../../api/types';
import { uploadBlob } from '../../api/blob';
import { parseCalendarBlob } from '../../api/calendar';
import Button from '../Button';
import { spacing, radius, typography, type ThemePalette } from '../../theme/tokens';
import { useColors, useCvdColor } from '../../theme/colors';
import { getCalendarColor, getEventStartDate, timePattern, type TimeFormat } from '../../lib/calendar-utils';
import { isWritableCalendar } from '../../lib/calendar-editability';
import { ImportRefusedError, type ImportResult } from '../../stores/calendar-store';
import { useLocaleStore } from '../../stores/locale-store';
import { useSettingsStore } from '../../stores/settings-store';
import { useCalendarLocale } from '../../lib/calendar-locale';
import type { Locale } from 'date-fns';
import { MODAL_ORIENTATIONS } from '../../lib/modal-orientations';
import { useSheetInsets } from '../../lib/use-layout';
import { SafeAreaModal } from '../SafeAreaModal';
import { useCollectionNames } from '../../lib/use-collection-names';

// expo-document-picker is loaded lazily on first use; its native module is not
// linked into every build (matches the FilesScreen / ContactImportSheet flow).
type DocumentPickerModule = typeof import('expo-document-picker');
let documentPickerModule: DocumentPickerModule | null = null;
function loadDocumentPicker(): DocumentPickerModule | null {
  if (documentPickerModule) return documentPickerModule;
  try {
    documentPickerModule = require('expo-document-picker') as DocumentPickerModule;
    return documentPickerModule;
  } catch {
    return null;
  }
}

interface Props {
  visible: boolean;
  onClose: () => void;
  calendars: Calendar[];
  /**
   * Imports the selected events into the chosen calendar; resolves with what
   * got in and what the server refused (see calendar-store importEvents).
   */
  onImport: (events: Partial<CalendarEvent>[], calendarId: string) => Promise<ImportResult>;
  onImported?: (count: number) => void;
}

/** When the event is, as the calendar will show it: in its time zone and time format. */
function eventDateLabel(event: Partial<CalendarEvent>, locale: Locale, timeFormat: TimeFormat): string | null {
  if (!event.start) return null;
  const d = getEventStartDate({ ...event, start: event.start });
  if (isNaN(d.getTime())) return null;
  return event.showWithoutTime
    ? format(d, 'EEE, MMM d, yyyy', { locale })
    : format(d, `EEE, MMM d · ${timePattern(timeFormat)}`, { locale });
}

export function ICalImportSheet({ visible, onClose, calendars, onImport, onImported }: Props) {
  const c = useColors();
  const collectionNames = useCollectionNames();
  const paint = useCvdColor();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const insets = useSafeAreaInsets();
  const t = useLocaleStore((s) => s.t);
  const { locale } = useCalendarLocale();
  const timeFormat = useSettingsStore((s) => s.calendarTimeFormat);

  const writable = React.useMemo(
    () => calendars.filter((cal) => isWritableCalendar(cal)),
    [calendars],
  );

  const [parsed, setParsed] = React.useState<Partial<CalendarEvent>[]>([]);
  const [selected, setSelected] = React.useState<Set<number>>(new Set());
  const [calendarId, setCalendarId] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [importing, setImporting] = React.useState(false);
  const [result, setResult] = React.useState<ImportResult | null>(null);

  const slideY = React.useRef(new Animated.Value(900)).current;
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const overlayOpacity = React.useRef(new Animated.Value(0)).current;

  const resetState = React.useCallback(() => {
    setParsed([]);
    setSelected(new Set());
    setError(null);
    setLoading(false);
    setImporting(false);
    setResult(null);
  }, []);

  React.useEffect(() => {
    if (visible) {
      resetState();
      if (writable[0]) setCalendarId(writable[0].id);
      Animated.parallel([
        Animated.timing(slideY, { toValue: 0, duration: 240, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 1, duration: 240, useNativeDriver: true }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(slideY, { toValue: 900, duration: 200, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 0, duration: 200, useNativeDriver: true }),
      ]).start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, slideY, overlayOpacity, resetState]);

  const pickFile = async () => {
    const picker = loadDocumentPicker();
    if (!picker) {
      Alert.alert(
        t('calendar.import.picker_unavailable_title', 'Import unavailable'),
        t(
          'calendar.import.picker_unavailable',
          'The file picker is not installed in this build. Rebuild the app to enable importing.',
        ),
      );
      return;
    }
    setError(null);
    let res;
    try {
      res = await picker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('calendar.import.picker_error', 'Could not open the file picker'));
      return;
    }
    if (res.canceled || res.assets.length === 0) return;
    const asset = res.assets[0];
    if (asset.size && asset.size > 5 * 1024 * 1024) {
      setError(t('calendar.import.file_too_large_max', 'That file is too large (max {size} MB).', { size: 5 }));
      return;
    }

    setLoading(true);
    try {
      // Upload the .ics so the server can parse it (CalendarEvent/parse).
      const { blobId } = await uploadBlob(asset.uri, 'text/calendar');
      const events = await parseCalendarBlob(blobId);
      const usable = events.filter((e) => !!e.start || e['@type'] === 'Task');
      if (usable.length === 0) {
        setError(t('calendar.import.no_events', 'No events found in file'));
        return;
      }
      setParsed(usable);
      setSelected(new Set(usable.map((_, i) => i)));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('calendar.import.invalid_format', 'Invalid calendar file format'));
    } finally {
      setLoading(false);
    }
  };

  const toggle = (idx: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };
  const selectAll = () => setSelected(new Set(parsed.map((_, i) => i)));
  const selectNone = () => setSelected(new Set());

  const doImport = async () => {
    if (!calendarId) {
      Alert.alert(
        t('calendar.import.no_calendar_title', 'No calendar'),
        t('calendar.import.no_calendar', 'Create a calendar before importing events.'),
      );
      return;
    }
    const toImport = parsed.filter((_, i) => selected.has(i));
    if (toImport.length === 0) return;
    setImporting(true);
    try {
      const outcome = await onImport(toImport, calendarId);
      setResult(outcome);
      onImported?.(outcome.imported);
    } catch (e) {
      // Everything was refused: list what and why, like a partial import.
      if (e instanceof ImportRefusedError) setResult({ imported: 0, refused: e.refused });
      else setError(e instanceof Error ? e.message : t('calendar.import.error', 'Failed to import calendar'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <SafeAreaModal supportedOrientations={MODAL_ORIENTATIONS} visible={visible} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      <Animated.View style={[styles.overlay, { opacity: overlayOpacity }]}>
        <Pressable style={{ flex: 1 }} onPress={onClose} />
      </Animated.View>
      <Animated.View style={[styles.sheet, { transform: [{ translateY: slideY }], ...sheetInsets }]}>
        <SafeAreaView edges={['bottom']} style={{ flex: 1 }}>
          <View style={styles.header}>
            <Text style={styles.title}>{t('calendar.import.title', 'Import Calendar')}</Text>
            <Pressable
              onPress={onClose}
              hitSlop={8}
              style={styles.close}
              accessibilityRole="button"
              accessibilityLabel={t('common.close', 'Close')}
            >
              <X size={20} color={c.text} />
            </Pressable>
          </View>

          {result !== null && result.refused.length > 0 ? (
            <>
              <View style={styles.reportHead}>
                {result.imported > 0 ? (
                  <View style={styles.successBadgeSmall}>
                    <Check size={18} color={c.primaryForeground} />
                  </View>
                ) : (
                  <View style={styles.failBadgeSmall}>
                    <AlertCircle size={18} color={c.error} />
                  </View>
                )}
                <View style={{ flex: 1, minWidth: 0 }}>
                  {result.imported > 0 && (
                    <Text style={styles.successText}>
                      {t(
                        'calendar.import.imported_count',
                        '{count, plural, one {Imported # event.} other {Imported # events.}}',
                        { count: result.imported },
                      )}
                    </Text>
                  )}
                  <Text style={styles.refusedTitle}>
                    {t(
                      'calendar.import.refused_count',
                      '{count, plural, one {# event could not be imported:} other {# events could not be imported:}}',
                      { count: result.refused.length },
                    )}
                  </Text>
                </View>
              </View>
              <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
                {result.refused.map(({ event, reason }, idx) => {
                  const date = eventDateLabel(event, locale, timeFormat);
                  return (
                    <View key={idx} style={styles.row}>
                      <AlertTriangle size={16} color={c.error} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.rowName} numberOfLines={1}>
                          {event.title || t('calendar.events.no_title', '(No title)')}
                        </Text>
                        {!!date && <Text style={styles.rowDate} numberOfLines={1}>{date}</Text>}
                        <Text style={styles.refusedReason} numberOfLines={3}>{reason}</Text>
                      </View>
                    </View>
                  );
                })}
              </ScrollView>
              <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
                <Button variant="outline" onPress={onClose}>{t('common.done', 'Done')}</Button>
              </View>
            </>
          ) : result !== null ? (
            <View style={styles.center}>
              <View style={styles.successBadge}>
                <Check size={40} color={c.primaryForeground} />
              </View>
              <Text style={styles.successText}>
                {t(
                  'calendar.import.imported_count',
                  '{count, plural, one {Imported # event.} other {Imported # events.}}',
                  { count: result.imported },
                )}
              </Text>
              <Button variant="outline" size="sm" onPress={onClose}>{t('common.done', 'Done')}</Button>
            </View>
          ) : parsed.length === 0 ? (
            <View style={styles.center}>
              <Pressable style={styles.dropZone} onPress={() => { void pickFile(); }} disabled={loading}>
                {loading ? (
                  <ActivityIndicator color={c.primary} />
                ) : (
                  <Upload size={32} color={c.textMuted} />
                )}
                <Text style={styles.dropTitle}>
                  {loading
                    ? t('calendar.import.parsing', 'Parsing calendar file...')
                    : t('calendar.import.select_file', 'Select .ics file')}
                </Text>
                <Text style={styles.dropHint}>
                  {t('calendar.import.supported_formats', 'Supports iCalendar (.ics) files')}
                </Text>
              </Pressable>
              {!!error && (
                <View style={styles.errorBox}>
                  <AlertTriangle size={16} color={c.error} />
                  <Text style={styles.errorText}>{error}</Text>
                </View>
              )}
            </View>
          ) : (
            <>
              {writable.length > 1 && (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.calChips} keyboardShouldPersistTaps="handled">
                  {writable.map((cal) => (
                    <Pressable
                      key={cal.id}
                      onPress={() => setCalendarId(cal.id)}
                      style={[styles.calChip, cal.id === calendarId && styles.calChipActive]}
                    >
                      <View style={[styles.calSwatch, { backgroundColor: paint(getCalendarColor(cal)) }]} />
                      <Text style={styles.calChipText} numberOfLines={1}>{collectionNames.calendar(cal)}</Text>
                    </Pressable>
                  ))}
                </ScrollView>
              )}

              <View style={styles.toolbar}>
                <Text style={styles.toolbarCount}>
                  {t('calendar.import.parsed_events', '{count} events found', { count: parsed.length })}
                  {' · '}
                  {t('calendar.import.selected_count', '{count} selected', { count: selected.size })}
                </Text>
                <View style={{ flexDirection: 'row', gap: spacing.md }}>
                  <Pressable onPress={selectAll} hitSlop={6}>
                    <Text style={styles.link}>{t('calendar.import.select_all', 'Select all')}</Text>
                  </Pressable>
                  <Pressable onPress={selectNone} hitSlop={6}>
                    <Text style={styles.link}>{t('calendar.import.deselect_all', 'Deselect all')}</Text>
                  </Pressable>
                </View>
              </View>

              <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
                {parsed.map((event, idx) => {
                  const isSelected = selected.has(idx);
                  const date = eventDateLabel(event, locale, timeFormat);
                  return (
                    <Pressable
                      key={idx}
                      onPress={() => toggle(idx)}
                      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                    >
                      <View style={[styles.checkbox, isSelected && styles.checkboxOn]}>
                        {isSelected && <Check size={14} color={c.primaryForeground} />}
                      </View>
                      <Clock size={16} color={c.textMuted} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.rowName} numberOfLines={1}>
                          {event.title || t('calendar.events.no_title', '(No title)')}
                        </Text>
                        {!!date && <Text style={styles.rowDate} numberOfLines={1}>{date}</Text>}
                      </View>
                    </Pressable>
                  );
                })}
              </ScrollView>

              {!!error && (
                <View style={styles.errorBox}>
                  <AlertTriangle size={16} color={c.error} />
                  <Text style={styles.errorText}>{error}</Text>
                </View>
              )}

              <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
                <Button variant="outline" onPress={onClose} disabled={importing}>{t('common.cancel', 'Cancel')}</Button>
                <Button
                  onPress={() => { void doImport(); }}
                  disabled={importing || selected.size === 0}
                  icon={importing ? <ActivityIndicator size="small" color={c.primaryForeground} /> : <Upload size={16} color={c.primaryForeground} />}
                >
                  {importing
                    ? t('calendar.import.importing', 'Importing events...')
                    : t('calendar.import.import_button', 'Import selected')}
                </Button>
              </View>
            </>
          )}
        </SafeAreaView>
      </Animated.View>
    </SafeAreaModal>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      height: '85%',
      backgroundColor: c.popover,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      borderTopWidth: 1,
      borderColor: c.border,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      borderBottomWidth: 1,
      borderBottomColor: c.border,
    },
    title: { ...typography.h3, color: c.text },
    close: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.lg, padding: spacing.xl },
    dropZone: {
      width: '100%',
      borderWidth: 2,
      borderColor: c.border,
      borderStyle: 'dashed',
      borderRadius: radius.lg,
      paddingVertical: spacing.xxxl,
      alignItems: 'center',
      gap: spacing.sm,
    },
    dropTitle: { ...typography.bodyMedium, color: c.text },
    dropHint: { ...typography.caption, color: c.textMuted },
    successBadge: {
      width: 56, height: 56, borderRadius: radius.full,
      backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center',
    },
    successText: { ...typography.bodyMedium, color: c.text },
    reportHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      borderBottomWidth: 1,
      borderBottomColor: c.border,
    },
    successBadgeSmall: {
      width: 36, height: 36, borderRadius: radius.full,
      backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center',
    },
    failBadgeSmall: {
      width: 36, height: 36, borderRadius: radius.full,
      backgroundColor: c.errorBg, alignItems: 'center', justifyContent: 'center',
    },
    refusedTitle: { ...typography.body, color: c.text },
    refusedReason: { ...typography.caption, color: c.error, marginTop: 2 },
    calChips: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, gap: spacing.sm },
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
    toolbar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    toolbarCount: { ...typography.caption, color: c.textMuted },
    link: { ...typography.captionMedium, color: c.primary },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm + 2,
      minHeight: 48,
    },
    rowPressed: { backgroundColor: c.surfaceHover },
    checkbox: {
      width: 20, height: 20, borderRadius: radius.xs,
      borderWidth: 1, borderColor: c.border,
      alignItems: 'center', justifyContent: 'center',
    },
    checkboxOn: { backgroundColor: c.primary, borderColor: c.primary },
    rowName: { ...typography.body, color: c.text },
    rowDate: { ...typography.caption, color: c.textMuted, marginTop: 1 },
    errorBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.sm,
      backgroundColor: c.errorBg,
      borderWidth: 1,
      borderColor: c.errorBorder,
    },
    errorText: { ...typography.caption, color: c.error, flex: 1 },
    footer: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
      borderTopWidth: 1,
      borderTopColor: c.border,
    },
  });
}
