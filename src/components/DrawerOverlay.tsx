import React from 'react';
import {
  AccessibilityInfo, Animated, I18nManager, Keyboard, Pressable, StyleSheet, useWindowDimensions,
  type ScrollView, type View,
} from 'react-native';
import { PanGestureHandler, State, type PanGestureHandlerStateChangeEvent } from 'react-native-gesture-handler';
import { useShouldAnimate } from '../theme/dynamic';
import { useBackWhileFocused } from '../lib/use-back-while-focused';
import { useStableHandler } from '../lib/use-stable-handler';
import { useDrawerStore, type DrawerName } from '../stores/drawer-store';
import { isScreenReaderOn } from '../lib/screen-reader';
import { registerDrawerPull } from './drawer-edge';
import { closesOnRelease, draggedProgress, DRAWER_SPRING } from './drawer-gesture';

const MAX_WIDTH = 340;
const WIDTH_RATIO = 0.85;
const DRAG_START = 10;
const SCROLL_START = 12;

interface DrawerOverlayProps {
  name: DrawerName;
  backgroundColor: string;
  borderColor: string;
  closeButtonRef: React.RefObject<View | null>;
  scrollRef: React.RefObject<ScrollView | null>;
  onClose: () => void;
  onOpened?: () => void;
  onClosed?: () => void;
  children: React.ReactNode;
}

/**
 * A side drawer drawn over its parent. Its content stays mounted while it is
 * closed: building it in a Modal on every open took longer than the slide
 * itself, which then stuttered or was over before the window showed.
 *
 * The slide is a native spring: a timing animation has 60 positions per second
 * on Android, which stutters on a 120 Hz screen. Reanimated lost updates when
 * React rendered as a slide began: the drawer stayed hidden or let taps through.
 */
export function DrawerOverlay({
  name, backgroundColor, borderColor, closeButtonRef, scrollRef, onClose, onOpened, onClosed, children,
}: DrawerOverlayProps) {
  const { width: windowWidth } = useWindowDimensions();
  const width = Math.min(MAX_WIDTH, Math.round(windowWidth * WIDTH_RATIO));
  // In a right-to-left language the drawer is on the right.
  const direction = I18nManager.isRTL ? -1 : 1;
  const animate = useShouldAnimate();
  const visible = useDrawerStore((s) => s.open === name);
  const progress = React.useRef(new Animated.Value(0)).current;
  const dragX = React.useRef(new Animated.Value(0)).current;
  const shown = React.useRef(false);

  const { opacity, translateX } = React.useMemo(() => {
    const dragged = dragX.interpolate(direction === 1
      ? { inputRange: [-width, 0], outputRange: [-1, 0], extrapolate: 'clamp' }
      : { inputRange: [0, width], outputRange: [0, -1], extrapolate: 'clamp' });
    const position = Animated.add(progress, dragged);
    return {
      opacity: position.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolate: 'clamp' }),
      translateX: position.interpolate({ inputRange: [0, 1], outputRange: [-direction * (width + 1), 0], extrapolate: 'clamp' }),
    };
  }, [progress, dragX, width, direction]);

  const settle = (open: boolean) => {
    if (!open) {
      scrollRef.current?.scrollTo({ y: 0, animated: false });
      onClosed?.();
      return;
    }
    onOpened?.();
    if (isScreenReaderOn() && closeButtonRef.current) {
      AccessibilityInfo.sendAccessibilityEvent(closeButtonRef.current, 'focus');
    }
  };

  const slide = useStableHandler((open: boolean, velocity: number) => {
    if (open !== shown.current) Keyboard.dismiss();
    shown.current = open;
    if (!animate) {
      progress.setValue(open ? 1 : 0);
      settle(open);
      return;
    }
    Animated.spring(progress, {
      ...DRAWER_SPRING, velocity, toValue: open ? 1 : 0, useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) settle(open);
    });
  });

  const startPull = useStableHandler(() => {
    Keyboard.dismiss();
    shown.current = true;
    progress.setValue(0);
  });
  const movePull = useStableHandler((translationX: number) => {
    if (shown.current) progress.setValue(draggedProgress(0, direction * translationX, width));
  });
  const endPull = useStableHandler((translationX: number, velocity: number, success: boolean) => {
    if (!shown.current) return;
    const velocityX = direction * velocity;
    const close = !success || closesOnRelease(draggedProgress(0, direction * translationX, width), velocityX);
    slide(!close, velocityX / width);
    if (close) onClose();
  });
  React.useEffect(
    () => registerDrawerPull(name, { start: startPull, move: movePull, end: endPull }),
    [name, startPull, movePull, endPull],
  );

  // Started by the store and not by a render, which would hold up the slide.
  React.useEffect(() => {
    const follow = (open: boolean) => {
      if (open === shown.current) return;
      slide(open, 0);
    };
    follow(useDrawerStore.getState().open === name);
    return useDrawerStore.subscribe((state) => follow(state.open === name));
  }, [slide, name]);

  const onDrag = React.useMemo(
    () => Animated.event([{ nativeEvent: { translationX: dragX } }], { useNativeDriver: true }),
    [dragX],
  );
  const onDragState = useStableHandler(({ nativeEvent: e }: PanGestureHandlerStateChangeEvent) => {
    if (e.oldState !== State.ACTIVE) return;
    if (!shown.current) {
      dragX.setValue(0);
      return;
    }
    const released = draggedProgress(1, direction * e.translationX, width);
    progress.setValue(released);
    dragX.setValue(0);
    const velocityX = direction * e.velocityX;
    const close = e.state === State.END && closesOnRelease(released, velocityX);
    slide(!close, velocityX / width);
    if (close) onClose();
  });

  useBackWhileFocused(visible, onClose);

  return (
    <PanGestureHandler
      enabled={visible}
      activeOffsetX={[-DRAG_START, DRAG_START]}
      failOffsetY={[-SCROLL_START, SCROLL_START]}
      onGestureEvent={onDrag}
      onHandlerStateChange={onDragState}
    >
      <Animated.View
        collapsable={false}
        style={StyleSheet.absoluteFill}
        pointerEvents={visible ? 'auto' : 'none'}
        importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
        accessibilityElementsHidden={!visible}
        accessibilityViewIsModal={visible}
        onAccessibilityEscape={onClose}
      >
        <Animated.View style={[styles.scrim, { opacity }]}>
          <Pressable style={styles.scrimPress} onPress={onClose} accessible={false} />
        </Animated.View>
        <Animated.View
          style={[
            styles.drawer,
            { width, backgroundColor, borderEndColor: borderColor, transform: [{ translateX }] },
          ]}
        >
          {children}
        </Animated.View>
      </Animated.View>
    </PanGestureHandler>
  );
}

const styles = StyleSheet.create({
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
  scrimPress: { flex: 1 },
  drawer: { position: 'absolute', top: 0, bottom: 0, start: 0, borderEndWidth: 1 },
});
