import React from 'react';
import { Modal, Platform, Pressable, StyleSheet, View } from 'react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import { Button } from '..';
import { MODAL_ORIENTATIONS } from '../../lib/modal-orientations';
import { useLocaleStore } from '../../stores/locale-store';
import { useColors, useResolvedTheme } from '../../theme/colors';
import { radius, spacing, type ThemePalette } from '../../theme/tokens';

interface DateTimePickerDialogProps {
  value: Date;
  mode: 'date' | 'time';
  /** The date or time picked; not called when the picker is closed without one. */
  onPick: (date: Date) => void;
  /** Called on every close, before `onPick`. */
  onClose: () => void;
}

/**
 * The system's date or time picker, open while it is mounted. Android brings
 * a dialog of its own. The iOS wheels report every turn and have no button,
 * so they sit in a dialog that keeps the date until Done.
 */
export function DateTimePickerDialog({ value, mode, onPick, onClose }: DateTimePickerDialogProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const theme = useResolvedTheme();
  const t = useLocaleStore((s) => s.t);
  const [draft, setDraft] = React.useState(value);

  if (Platform.OS !== 'ios') {
    return (
      <DateTimePicker
        value={value}
        mode={mode}
        display="default"
        onChange={(event, date) => {
          onClose();
          // A dismissed picker hands back the date it was opened with.
          if (event.type === 'set' && date) onPick(date);
        }}
      />
    );
  }

  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable accessible={false} style={styles.backdrop} onPress={onClose}>
        <Pressable accessible={false} style={styles.card} onPress={() => {}}>
          <DateTimePicker
            value={draft}
            mode={mode}
            display="spinner"
            themeVariant={theme}
            onChange={(_, date) => { if (date) setDraft(date); }}
          />
          <View style={styles.actions}>
            <Button variant="outline" onPress={onClose}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button onPress={() => { onClose(); onPick(draft); }}>
              {t('common.done', 'Done')}
            </Button>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.5)',
      justifyContent: 'center',
      alignItems: 'center',
      padding: spacing.lg,
    },
    card: {
      width: '100%',
      maxWidth: 420,
      backgroundColor: c.background,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
      padding: spacing.lg,
      gap: spacing.md,
    },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm },
  });
}
