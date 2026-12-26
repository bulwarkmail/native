import type { GestureResponderEvent } from 'react-native';
import { decidePanActivation, type OpenSide, type SwipeConfig } from './swipe-gesture';

/**
 * Keeps a swipe from also pressing the row under it.
 *
 * The native pan cancels the row's touch when it claims it, but on a busy
 * device the finger can lift before that cancel arrives, and the press then
 * opens the message the swipe has just archived. So the row's wrapper takes
 * the touch away from its children by the same rule the pan claims it by.
 */
export function createSwipePressGuard(getConfig: () => SwipeConfig, getOpenSide: () => OpenSide) {
  let down: { x: number; y: number } | null = null;
  return {
    onTouchStart: (e: GestureResponderEvent) => {
      if (e.nativeEvent.touches.length > 1) return;
      down = { x: e.nativeEvent.pageX, y: e.nativeEvent.pageY };
    },
    onMoveShouldSetResponderCapture: (e: GestureResponderEvent) => {
      if (!down) return false;
      const dx = e.nativeEvent.pageX - down.x;
      const dy = e.nativeEvent.pageY - down.y;
      return decidePanActivation(dx, dy, getConfig(), getOpenSide()) === 'activate';
    },
    // The pan already holds the list's scrolling; the guard must not.
    onShouldBlockNativeResponder: () => false,
  };
}
