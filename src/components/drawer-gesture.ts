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
