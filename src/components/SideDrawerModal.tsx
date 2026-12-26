import React from 'react';
import {
  Animated, Easing, I18nManager, PanResponder, Platform, Pressable, StyleSheet, useWindowDimensions, type ColorValue,
} from 'react-native';
import { Gesture, GestureDetector, type PanGesture } from 'react-native-gesture-handler';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SafeAreaModal } from './SafeAreaModal';
import { SideDrawerPullGestureContext } from './side-drawer-edge';
import { useColors } from '../theme/colors';
import type { ThemePalette } from '../theme/tokens';
import { useAnimDuration } from '../theme/dynamic';
import { useLayout } from '../lib/use-layout';
import { MODAL_ORIENTATIONS } from '../lib/modal-orientations';
import {
  SIDE_DRAWER_CLOSE_MS, SIDE_DRAWER_CURVE, SIDE_DRAWER_OPEN_MS,
  sideDrawerClaimsDrag, sideDrawerDragProgress, sideDrawerEdgeHitSlop, sideDrawerHiddenOffset, sideDrawerPullOffsets,
  sideDrawerPullProgress, sideDrawerReleaseCloses, sideDrawerReleaseOpens, sideDrawerWidth,
} from '../lib/side-drawer';

const CURVE = Easing.bezier(...SIDE_DRAWER_CURVE);
const SETTLE_STIFFNESS = 500;
const EDGE_PULL_SUPPORTED = Platform.OS === 'ios';

function settle(progress: Animated.Value, toValue: number, velocity: number, animate: boolean, done?: () => void) {
  if (!animate) {
    progress.setValue(toValue);
    done?.();
    return;
  }
  Animated.spring(progress, {
    toValue,
    velocity,
    stiffness: SETTLE_STIFFNESS,
    damping: 2 * Math.sqrt(SETTLE_STIFFNESS),
    mass: 1,
    overshootClamping: true,
    restDisplacementThreshold: 0.01,
    restSpeedThreshold: 0.1,
    useNativeDriver: true,
  }).start(done);
}

function useDrawerGeometry() {
  const { width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const rtl = I18nManager.isRTL;
  return { rtl, width: sideDrawerWidth(windowWidth, rtl ? insets.right : insets.left) };
}

export interface SideDrawerPull {
  enabled: boolean;
  gesture: PanGesture;
  progress: Animated.Value;
  owned: React.MutableRefObject<boolean>;
  releaseVelocity: React.MutableRefObject<number | null>;
}

interface SideDrawerPullOptions {
  onOpen: () => void;
  onClose: () => void;
}

export function useSideDrawerPull({ onOpen, onClose }: SideDrawerPullOptions): SideDrawerPull {
  const { width, rtl } = useDrawerGeometry();
  const { isSplit } = useLayout();
  const enabled = EDGE_PULL_SUPPORTED && !isSplit;
  const animate = useAnimDuration(SIDE_DRAWER_CLOSE_MS) > 0;
  const progress = React.useRef(new Animated.Value(0)).current;
  const owned = React.useRef(false);
  const releaseVelocity = React.useRef<number | null>(null);
  const latest = React.useRef({ width, rtl, onOpen, onClose, animate });
  latest.current = { width, rtl, onOpen, onClose, animate };

  const gesture = React.useMemo(() => {
    const offsets = sideDrawerPullOffsets(rtl);
    return Gesture.Pan()
      .runOnJS(true)
      .enabled(enabled)
      .hitSlop(sideDrawerEdgeHitSlop(rtl))
      .activeOffsetX(offsets.activeOffsetX)
      .failOffsetX(offsets.failOffsetX)
      .failOffsetY(offsets.failOffsetY)
      .onStart(() => {
        owned.current = true;
        progress.stopAnimation();
        progress.setValue(0);
        latest.current.onOpen();
      })
      .onUpdate((e) => {
        const { width: w, rtl: r } = latest.current;
        progress.setValue(sideDrawerPullProgress(e.translationX, w, r));
      })
      .onEnd((e, success) => {
        const { width: w, rtl: r, animate: a, onClose: close } = latest.current;
        const vx = e.velocityX / 1000;
        const velocity = ((r ? -vx : vx) * 1000) / w;
        if (success && sideDrawerReleaseOpens(e.translationX, vx, w, r)) {
          settle(progress, 1, velocity, a);
          return;
        }
        owned.current = false;
        releaseVelocity.current = success ? velocity : 0;
        close();
      });
  }, [enabled, rtl, progress]);

  return React.useMemo(
    () => ({ enabled, gesture, progress, owned, releaseVelocity }),
    [enabled, gesture, progress],
  );
}

export function SideDrawerPullArea({ pull, children }: { pull: SideDrawerPull; children: React.ReactElement }) {
  if (!EDGE_PULL_SUPPORTED) return children;
  return (
    <SideDrawerPullGestureContext.Provider value={pull.enabled ? pull.gesture : null}>
      <GestureDetector gesture={pull.gesture}>{children}</GestureDetector>
    </SideDrawerPullGestureContext.Provider>
  );
}

interface SideDrawerModalProps {
  visible: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  pull?: SideDrawerPull;
  surface?: { backgroundColor: ColorValue; borderEndColor: ColorValue };
  children: React.ReactNode;
  overlays?: React.ReactNode;
}

export function SideDrawerModal({ visible, onClose, onDismiss, pull, surface, children, overlays }: SideDrawerModalProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const { width, rtl } = useDrawerGeometry();
  const hidden = sideDrawerHiddenOffset(width, rtl);
  const openDuration = useAnimDuration(SIDE_DRAWER_OPEN_MS);
  const closeDuration = useAnimDuration(SIDE_DRAWER_CLOSE_MS);

  const ownProgress = React.useRef(new Animated.Value(0)).current;
  const progress = pull?.progress ?? ownProgress;
  const pulled = pull?.owned;
  const ownRelease = React.useRef<number | null>(null);
  const releaseVelocity = pull?.releaseVelocity ?? ownRelease;
  const focused = useIsFocused();
  const [mounted, setMounted] = React.useState(visible);
  const shown = React.useRef(false);
  const visibleRef = React.useRef(visible);
  visibleRef.current = visible;
  const latest = React.useRef({ width, rtl, onClose, animate: closeDuration > 0 });
  latest.current = { width, rtl, onClose, animate: closeDuration > 0 };

  const slideIn = React.useCallback(() => {
    Animated.timing(progress, {
      toValue: 1, duration: openDuration, easing: CURVE, useNativeDriver: true,
    }).start();
  }, [progress, openDuration]);

  const onShow = React.useCallback(() => {
    if (!visibleRef.current) return;
    shown.current = true;
    if (pulled?.current) return;
    progress.setValue(0);
    slideIn();
  }, [progress, slideIn, pulled]);

  React.useEffect(() => {
    const velocity = releaseVelocity.current;
    releaseVelocity.current = null;
    if (visible) {
      if (!shown.current && !pulled?.current) progress.setValue(0);
      setMounted(true);
      if (shown.current && !pulled?.current) slideIn();
      return;
    }
    if (pulled) pulled.current = false;
    if (!shown.current) {
      setMounted(false);
      return;
    }
    const unmount = () => {
      if (visibleRef.current) return;
      shown.current = false;
      setMounted(false);
    };
    if (velocity !== null) {
      settle(progress, 0, velocity, closeDuration > 0, unmount);
      return;
    }
    Animated.timing(progress, {
      toValue: 0, duration: closeDuration, easing: CURVE, useNativeDriver: true,
    }).start(unmount);
  }, [visible, slideIn, progress, closeDuration, pulled, releaseVelocity]);

  const drag = React.useMemo(() => {
    let start = 1;
    const reopen = (velocity: number) => settle(progress, 1, velocity, latest.current.animate);
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_, g) => sideDrawerClaimsDrag(g.dx, g.dy, latest.current.rtl),
      onPanResponderGrant: () => {
        start = 1;
        progress.stopAnimation((value) => { start = value; });
      },
      onPanResponderMove: (_, g) => {
        const { width: w, rtl: r } = latest.current;
        progress.setValue(Math.max(0, Math.min(1, start - 1 + sideDrawerDragProgress(g.dx, w, r))));
      },
      onPanResponderRelease: (_, g) => {
        const { width: w, rtl: r, onClose: close } = latest.current;
        const velocity = ((r ? -g.vx : g.vx) * 1000) / w;
        if (!sideDrawerReleaseCloses(g.dx, g.vx, w, r)) {
          reopen(velocity);
          return;
        }
        releaseVelocity.current = velocity;
        close();
      },
      onPanResponderTerminate: () => reopen(0),
    });
  }, [progress, releaseVelocity]);

  const translateX = progress.interpolate({ inputRange: [0, 1], outputRange: [hidden, 0] });

  return (
    <SafeAreaModal
      supportedOrientations={MODAL_ORIENTATIONS}
      visible={mounted && focused}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
      onShow={onShow}
      onDismiss={onDismiss}
    >
      <Animated.View style={[styles.overlay, { opacity: progress }]} {...drag.panHandlers}>
        <Pressable style={styles.overlayPress} onPress={onClose} />
      </Animated.View>
      <Animated.View style={[styles.drawer, surface, { width, transform: [{ translateX }] }]} {...drag.panHandlers}>
        {children}
      </Animated.View>
      {overlays}
    </SafeAreaModal>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
    overlayPress: { flex: 1 },
    drawer: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      start: 0,
      backgroundColor: c.secondary,
      borderEndWidth: 1,
      borderEndColor: c.border,
    },
  });
}
