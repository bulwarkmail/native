import React from 'react';
import { I18nManager, Platform, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLayout } from '../lib/use-layout';
import type { DrawerName } from '../stores/drawer-store';
import { DrawerEdgeSwipeContext, endDrawerPull, moveDrawerPull, startDrawerPull } from './drawer-edge';
import { edgeHitSlop, edgeSwipeOffsets, rowHitSlop } from './drawer-gesture';

const EDGE_SWIPE_SUPPORTED = Platform.OS === 'ios';

interface DrawerEdgeSwipeProps {
  drawer: DrawerName;
  children: React.ReactNode;
}

export function DrawerEdgeSwipe({ drawer, children }: DrawerEdgeSwipeProps) {
  const enabled = !useLayout().isSplit;
  const insets = useSafeAreaInsets();
  const startInset = I18nManager.isRTL ? insets.right : insets.left;
  const gesture = React.useMemo(() => {
    const offsets = edgeSwipeOffsets(I18nManager.isRTL);
    return Gesture.Pan()
      .runOnJS(true)
      .enabled(enabled)
      .hitSlop(edgeHitSlop(I18nManager.isRTL))
      .activeOffsetX(offsets.activeOffsetX)
      .failOffsetX(offsets.failOffsetX)
      .failOffsetY(offsets.failOffsetY)
      .onStart(() => startDrawerPull(drawer))
      .onUpdate((e) => moveDrawerPull(drawer, e.translationX))
      .onEnd((e, success) => endDrawerPull(drawer, e.translationX, e.velocityX, success));
  }, [drawer, enabled]);
  const edge = React.useMemo(
    () => (enabled ? { gesture, rowHitSlop: rowHitSlop(I18nManager.isRTL, startInset) } : null),
    [enabled, gesture, startInset],
  );

  if (!EDGE_SWIPE_SUPPORTED) return children;
  return (
    <DrawerEdgeSwipeContext.Provider value={edge}>
      <GestureDetector gesture={gesture}>
        <View collapsable={false} style={styles.fill}>{children}</View>
      </GestureDetector>
    </DrawerEdgeSwipeContext.Provider>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
