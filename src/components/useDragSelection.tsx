import React from 'react';
import { Platform, type FlatList, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import { runOnJS, useSharedValue } from 'react-native-reanimated';
import { ShiftingCell } from './SwipeLockedFlatList';
import { edgeSpeed, rowAt, selectionRange, type CellBounds } from './drag-selection';

export function useDragSelection<T>(
  list: React.RefObject<FlatList<T> | null>, rows: readonly T[], keyOf: (item: T) => string,
  selected: Set<string>, select: (keys: Set<string>) => void, scope: string,
  onScroll?: () => void,
) {
  const active = useSharedValue(false);
  const origin = useSharedValue<number | null>(null);
  const keys = React.useMemo(() => Platform.OS === 'ios' ? rows.map(keyOf) : [], [rows, keyOf]);
  const current = React.useRef({ keys, selected });
  const drag = React.useMemo(() => {
    const cells = new Map<number, CellBounds>();
    let offset = 0, height = 0, content = 0, finger = 0;
    let anchor = -1, end = -1, frame = 0, last = 0;
    let initial: Set<string>;
    const stop = () => {
      anchor = end = -1;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    };
    const update = () => {
      if (anchor < 0) return;
      const y = Math.max(0, Math.min(height - 1, finger));
      const index = rowAt(cells, offset + y);
      if (index < 0 || index === end || index >= current.current.keys.length) return;
      end = index;
      select(selectionRange(initial, current.current.keys, anchor, end));
    };
    const tick = (now: number) => {
      frame = 0;
      if (anchor < 0) return;
      const speed = edgeSpeed(finger, height);
      if (!speed) return;
      const delta = speed * Math.min(40, now - last) / 1000;
      last = now;
      const next = Math.max(0, Math.min(content - height, offset + delta));
      if (next === offset && delta !== 0) return;
      if (next !== offset) {
        offset = next;
        list.current?.scrollToOffset({ offset, animated: false });
        update();
      }
      frame = requestAnimationFrame(tick);
    };
    const move = (y: number) => {
      if (anchor < 0) return;
      finger = y;
      update();
      if (!frame && edgeSpeed(y, height)) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    const start = (y: number, position: number) => {
      stop();
      anchor = rowAt(cells, offset + y);
      if (anchor < 0 || anchor >= current.current.keys.length) return stop();
      initial = current.current.selected;
      move(position);
    };
    const gesture = Gesture.Pan().minPointers(2).maxPointers(2).minDistance(5)
      .onTouchesDown(event => {
        // iOS resets pan translation on activation. Keep the original midpoint.
        const [a, b] = event.allTouches;
        if (a && b) origin.value = (a.y + b.y) / 2;
      })
      .onTouchesMove((event, manager) => {
        // Release the native scroll recognizer immediately for a one-finger drag.
        if (event.numberOfTouches < 2) manager.fail();
      })
      .onStart(e => {
        active.value = true;
        runOnJS(start)(origin.value ?? e.y, e.y);
      })
      .onTouchesUp((_event, manager) => {
        if (active.value) manager.end();
        else manager.fail();
      })
      .onUpdate(e => runOnJS(move)(e.y))
      .onFinalize(() => {
        if (active.value) runOnJS(stop)();
        active.value = false;
        origin.value = null;
      });

    function Cell({ index, onLayout, ...props }: React.ComponentProps<typeof ShiftingCell> & { index: number }) {
      React.useLayoutEffect(() => () => { cells.delete(index); }, [index]);
      return <ShiftingCell {...props} onLayout={(e: LayoutChangeEvent) => {
        cells.set(index, e.nativeEvent.layout);
        onLayout?.(e);
      }} />;
    }
    return {
      stop,
      props: {
        rangeGesture: gesture,
        CellRendererComponent: Cell,
        scrollEventThrottle: 16,
        onLayout: (e: LayoutChangeEvent) => { height = e.nativeEvent.layout.height; },
        onContentSizeChange: (_width: number, h: number) => {
          content = h;
          if (anchor >= 0) move(finger);
        },
        onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
          offset = e.nativeEvent.contentOffset.y;
          onScroll?.();
          update();
        },
      },
    };
  }, [list, select, onScroll, origin, active]);
  React.useLayoutEffect(() => {
    const previous = current.current.keys;
    // Allow pagination, but stop if a refresh moves the anchor or other rows.
    if (previous !== keys && previous.some((key, i) => keys[i] !== key)) drag.stop();
    current.current = { keys, selected };
  }, [keys, selected, drag]);
  React.useLayoutEffect(() => drag.stop, [drag, scope]);
  return Platform.OS === 'ios' ? drag.props : {};
}
