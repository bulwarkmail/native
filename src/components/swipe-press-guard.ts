import type { GestureResponderEvent } from 'react-native';
import { decidePanActivation, type OpenSide, type SwipeConfig } from './swipe-gesture';

/**
 * Keeps a swipe from also pressing the row under it.
 *
 * The native pan cancels the row's touch when it claims it, but on a busy
 * device the finger can lift before that cancel arrives, and the press then
 * opens the message the swipe has just archived. So the row's wrapper takes
 * the touch away from its children: by the same rule the pan claims it by, or
 * once the pan says it did. The second covers a curved flick whose moves reach
 * JS merged into one, where the rule no longer sees the sideways start.
 */
export function createSwipePressGuard(getConfig: () => SwipeConfig, getOpenSide: () => OpenSide) {
  let down: { id: string; x: number; y: number } | null = null;
  let claimed = false;
  return {
    /** The pan has claimed the current touch. */
    claim: () => {
      claimed = true;
    },
    handlers: {
      onTouchStart: (e: GestureResponderEvent) => {
        const touch = e.nativeEvent.changedTouches[0];
        if (!touch) return;
        down = { id: touch.identifier, x: touch.pageX, y: touch.pageY };
        claimed = false;
      },
      onMoveShouldSetResponderCapture: (e: GestureResponderEvent) => {
        if (claimed) return true;
        const start = down;
        const touch = start && e.nativeEvent.changedTouches.find((t) => t.identifier === start.id);
        if (!start || !touch) return false;
        const dx = touch.pageX - start.x;
        const dy = touch.pageY - start.y;
        const config = getConfig();
        const verdict = decidePanActivation(dx, dy, config, getOpenSide());
        // Mirror the native pan's terminal failure even if this drag later curves.
        if (config.preferScroll && verdict === 'fail') down = null;
        return verdict === 'activate';
      },
    },
  };
}
