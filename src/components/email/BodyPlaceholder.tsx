import React from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { radius, spacing } from '../../theme/tokens';
import { useColors } from '../../theme/colors';

const PLACEHOLDER_LINE_WIDTHS = ['92%', '100%', '85%', '96%', '60%', '88%', '74%', '40%'] as const;

// Static bones where the body will be: cheap enough for off-screen pages.
export default function BodyPlaceholder({ style }: { style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  return (
    <View pointerEvents="none" style={[styles.placeholder, style]}>
      {PLACEHOLDER_LINE_WIDTHS.map((w, i) => (
        <View key={i} style={[styles.line, { width: w, backgroundColor: c.surfaceHover }]} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  placeholder: { paddingHorizontal: spacing.lg, paddingVertical: spacing.lg, gap: spacing.sm },
  line: { height: 12, borderRadius: radius.xs },
});
