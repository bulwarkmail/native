import React from 'react';
import { Pressable, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SquarePen } from './icons';
import { useEmailStore } from '../stores/email-store';
import { useSendUndoStore } from '../stores/send-undo-store';
import { useLocaleStore } from '../stores/locale-store';
import { perfStart } from '../lib/perf-marks';
import { spacing, radius, componentSizes, type ThemePalette } from '../theme/tokens';
import { useColors } from '../theme/colors';

/** Height of the undo bar plus a gap, for lifting the compose button. */
const UNDO_BAR_CLEARANCE = 60;

/**
 * The floating compose button at the bottom right of a mail list: a folder
 * or a unified view (#194). The list keeps its last row clear of it with
 * `LIST_BOTTOM_CLEARANCE`.
 */
export function ComposeFab({ onPress, split }: {
  onPress: () => void;
  /** The list has a reading pane beside it, so it isn't at the window's right edge. */
  split: boolean;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const insets = useSafeAreaInsets();
  // The undo bar floats over the list's bottom right on a phone (on a split
  // layout it sits over the reading pane instead).
  const listUndo = useEmailStore((s) => s.pendingUndo != null);
  const sendUndo = useSendUndoStore((s) => s.pending != null);
  const undoBarUp = !split && (listUndo || sendUndo);
  return (
    <Pressable
      onPress={() => {
        perfStart('compose-open');
        onPress();
      }}
      style={({ pressed }) => [
        styles.fab,
        // Lifted over the phone's undo bar, which used to cover it.
        undoBarUp && { bottom: spacing.lg + UNDO_BAR_CLEARANCE },
        { right: spacing.lg + (split ? 0 : insets.right) },
        pressed && styles.fabPressed,
      ]}
      accessibilityRole="button"
      accessibilityLabel={t('sidebar.mobile.compose', 'Compose')}
    >
      <SquarePen size={24} color={c.background} />
    </Pressable>
  );
}

/** Bottom padding for a list under the compose button, so its last row can scroll clear of it. */
export const LIST_BOTTOM_CLEARANCE = 100;

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    // Matches webmail mobile: PenSquare, absolute bottom-4 right-4, h-14 w-14, rounded-full, shadow-lg.
    fab: {
      position: 'absolute',
      right: spacing.lg,
      bottom: spacing.lg,
      width: componentSizes.fab,
      height: componentSizes.fab,
      borderRadius: radius.full,
      backgroundColor: c.text,
      alignItems: 'center',
      justifyContent: 'center',
      elevation: 6,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.3,
      shadowRadius: 4.65,
      zIndex: 40,
    },
    fabPressed: {
      opacity: 0.9,
    },
  });
}
