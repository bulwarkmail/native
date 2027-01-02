const FLICK_VELOCITY = 500;

export const DRAWER_SPRING = {
  stiffness: 700,
  damping: 53,
  mass: 1,
  overshootClamping: true,
  restDisplacementThreshold: 0.002,
  restSpeedThreshold: 0.02,
};

/** How far open a drawer is (0 to 1) once a drag has moved it by `translationX`. */
export function draggedProgress(start: number, translationX: number, width: number): number {
  return Math.min(1, Math.max(0, start + translationX / width));
}

/** A flick goes the way it was flicked; a slow drag goes to the nearer side. */
export function closesOnRelease(progress: number, velocityX: number): boolean {
  if (Math.abs(velocityX) >= FLICK_VELOCITY) return velocityX < 0;
  return progress < 0.5;
}

export const DRAWER_EDGE_WIDTH = 24;
const EDGE_SWIPE_START = 8;
const EDGE_SCROLL_START = 10;

export function edgeHitSlop(rtl: boolean) {
  return rtl ? { right: 0, width: DRAWER_EDGE_WIDTH } : { left: 0, width: DRAWER_EDGE_WIDTH };
}

export function rowHitSlop(rtl: boolean, startInset: number) {
  const trim = Math.min(0, startInset - DRAWER_EDGE_WIDTH);
  return rtl ? { right: trim } : { left: trim };
}

export function edgeSwipeOffsets(rtl: boolean) {
  const sign = rtl ? -1 : 1;
  return {
    activeOffsetX: sign * EDGE_SWIPE_START,
    failOffsetX: -sign * EDGE_SWIPE_START,
    failOffsetY: [-EDGE_SCROLL_START, EDGE_SCROLL_START] as [number, number],
  };
}
