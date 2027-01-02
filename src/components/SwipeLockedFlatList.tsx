import React, { createContext, forwardRef, useCallback, useContext, useMemo, useRef } from 'react';
import {
  FlatList, View, Platform, RefreshControl, ScrollView, type FlatListProps, type LayoutChangeEvent,
  type ScrollViewProps, type StyleProp, type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector, type NativeGesture } from 'react-native-gesture-handler';
import Animated, { Easing, LinearTransition } from 'react-native-reanimated';
import { createScrollLock, NO_SCROLL_LOCK, type ScrollLock } from './swipe-scroll-lock';
import { DrawerEdgeSwipeContext } from './drawer-edge';

export const SwipeScrollLockContext = createContext<ScrollLock>(NO_SCROLL_LOCK);
export const SwipeScrollGestureContext = createContext<readonly NativeGesture[]>([]);

const ROW_SHIFT = LinearTransition.duration(300).easing(Easing.bezier(0.3, 0.5, 0.2, 1));
const ANDROID_REFRESH_STYLE: ViewStyle = { flexGrow: 1, flexShrink: 1 };

export const ShiftingCell = forwardRef<Animated.View, {
  children?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  onLayout?: (e: LayoutChangeEvent) => void;
}>(function ShiftingCell({ children, style, onLayout }, ref) {
  return (
    <Animated.View ref={ref} style={style} onLayout={onLayout} layout={ROW_SHIFT}>
      {children}
    </Animated.View>
  );
});

type ListScrollProps = ScrollViewProps & {
  gesture: NativeGesture;
  refreshGesture?: NativeGesture;
  onRefresh?: (() => void) | null;
  refreshing?: boolean | null;
  progressViewOffset?: number;
};

const ScrollWithGesture = forwardRef<ScrollView, ListScrollProps>(
  function ScrollWithGesture(
    { gesture, refreshGesture, onRefresh, refreshing, progressViewOffset, refreshControl, style, ...props },
    ref,
  ) {
    const control = refreshControl ?? (onRefresh ? (
      <RefreshControl
        refreshing={Boolean(refreshing)}
        onRefresh={onRefresh}
        progressViewOffset={progressViewOffset}
      />
    ) : undefined);
    if (Platform.OS === 'android' && control) {
      const controlStyle = (control.props as { style?: StyleProp<ViewStyle> })?.style;
      const scroll = (
        <GestureDetector gesture={gesture}>
          <ScrollView ref={ref} {...props} />
        </GestureDetector>
      );
      const wrapped = React.cloneElement(control, { style: [ANDROID_REFRESH_STYLE, style, controlStyle] }, scroll);
      return refreshGesture ? <GestureDetector gesture={refreshGesture}>{wrapped}</GestureDetector> : wrapped;
    }
    return (
      <GestureDetector gesture={gesture}>
        <ScrollView ref={ref} {...props} style={style} refreshControl={control} />
      </GestureDetector>
    );
  },
);

type ListProps<T> = FlatListProps<T> & { rangeGesture?: ReturnType<typeof Gesture.Pan> };

function SwipeLockedFlatListInner<T>({ rangeGesture, ...props }: ListProps<T>, ref: React.ForwardedRef<FlatList<T>>) {
  const listRef = useRef<FlatList<T> | null>(null);
  const scrollEnabledRef = useRef(props.scrollEnabled !== false);
  scrollEnabledRef.current = props.scrollEnabled !== false;
  const setRef = useCallback((node: FlatList<T> | null) => {
    listRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }, [ref]);
  // On iOS blocksExternalGesture already arbitrates each touch natively.
  // A queued JS scrollEnabled toggle can otherwise disable the next drag.
  const lock = useMemo(() => Platform.OS === 'ios' ? NO_SCROLL_LOCK : createScrollLock((locked) => {
    listRef.current?.setNativeProps({ scrollEnabled: !locked && scrollEnabledRef.current });
  }), []);
  const hasRefresh = props.refreshControl != null || props.onRefresh != null;
  const pullGesture = useContext(DrawerEdgeSwipeContext)?.gesture;
  const scrollGesture = useMemo(() => {
    const gesture = Gesture.Native().shouldCancelWhenOutside(false);
    return pullGesture ? gesture.requireExternalGestureToFail(pullGesture) : gesture;
  }, [pullGesture]);
  const refreshGesture = useMemo(() => Gesture.Native().disallowInterruption(true).shouldCancelWhenOutside(false), []);
  const externalGestures = useMemo(
    () => (Platform.OS === 'android' && hasRefresh ? [scrollGesture, refreshGesture] : [scrollGesture]),
    [scrollGesture, refreshGesture, hasRefresh],
  );
  const renderScrollComponent = useCallback(
    (scrollProps: ScrollViewProps) => (
      <ScrollWithGesture gesture={scrollGesture} refreshGesture={refreshGesture} {...scrollProps} />
    ),
    [scrollGesture, refreshGesture],
  );
  const list = (
    <SwipeScrollGestureContext.Provider value={externalGestures}>
      <SwipeScrollLockContext.Provider value={lock}>
        <FlatList
          ref={setRef}
          {...props}
          CellRendererComponent={props.CellRendererComponent ?? ShiftingCell}
          renderScrollComponent={props.renderScrollComponent ?? renderScrollComponent}
        />
      </SwipeScrollLockContext.Provider>
    </SwipeScrollGestureContext.Provider>
  );
  const selection = useMemo(() => rangeGesture?.blocksExternalGesture(scrollGesture), [rangeGesture, scrollGesture]);
  return selection ? (
    <GestureDetector gesture={selection}>
      <View style={{ flex: 1 }} collapsable={false}>{list}</View>
    </GestureDetector>
  ) : list;
}

export const SwipeLockedFlatList = forwardRef(SwipeLockedFlatListInner) as <T>(
  props: ListProps<T> & { ref?: React.Ref<FlatList<T>> },
) => React.ReactElement;
