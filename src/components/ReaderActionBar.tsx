import React from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useLayout } from '../lib/use-layout';
import { useSettingsStore } from '../stores/settings-store';

export const ReaderLabelMode = React.createContext<'measure' | 'labels' | 'icons' | 'overflow'>('icons');

/** Each bar measures its own translated captions, including button padding.
 * Keep the probe independent of the visible row so hiding labels cannot cause
 * the next layout pass to show them again. */
export function ReaderActionBar({ children, style }: {
  children: React.ReactNode;
  style: StyleProp<ViewStyle>;
}) {
  const enabled = useSettingsStore((s) => s.showToolbarLabels);
  const { shortHeight } = useLayout();
  const [available, setAvailable] = React.useState(0);
  const [required, setRequired] = React.useState(0);
  const measure = enabled && !shortHeight;
  // Keep the original right-aligned buttons unless captions actually overflow.
  const mode = !measure || !required || !available ? 'icons'
    : required <= available ? 'labels' : 'overflow';
  return (
    <View style={style}>
      <View style={styles.row} onLayout={(e) => setAvailable(e.nativeEvent.layout.width)}>
        <ReaderLabelMode.Provider value={mode}>
          {children}
        </ReaderLabelMode.Provider>
        {measure && (
          <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
            style={styles.probe}>
            <View style={styles.natural} onLayout={(e) => setRequired(e.nativeEvent.layout.width)}>
              <ReaderLabelMode.Provider value="measure">{children}</ReaderLabelMode.Provider>
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flex: 1, flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center' },
  probe: { ...StyleSheet.absoluteFillObject, opacity: 0, overflow: 'hidden', flexDirection: 'row' },
  natural: { flexDirection: 'row', flexShrink: 0, alignItems: 'center' },
});
