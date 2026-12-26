import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { GestureResponderEvent } from 'react-native';
import { createSwipePressGuard } from '../swipe-press-guard';
import type { OpenSide, SwipeConfig } from '../swipe-gesture';

const at = (pageX: number, pageY: number, touches = 1) =>
  ({ nativeEvent: { pageX, pageY, touches: Array.from({ length: touches }, () => ({})) } }) as unknown as GestureResponderEvent;

function guardFor(config: Partial<SwipeConfig> = {}, openSide: OpenSide = null) {
  const full: SwipeConfig = { leftAction: 'archive', rightAction: 'read', mode: 'instant', ...config };
  return createSwipePressGuard(() => full, () => openSide);
}

describe('a swipe does not press the row under it', () => {
  it('takes the touch from the row once the finger swipes', () => {
    const guard = guardFor();
    guard.onTouchStart(at(300, 100));
    expect(guard.onMoveShouldSetResponderCapture(at(296, 101))).toBe(false);
    expect(guard.onMoveShouldSetResponderCapture(at(280, 103))).toBe(true);
  });

  it('measures each touch from its own start', () => {
    const guard = guardFor();
    guard.onTouchStart(at(300, 100));
    guard.onTouchStart(at(100, 400));
    expect(guard.onMoveShouldSetResponderCapture(at(102, 401))).toBe(false);
  });

  it('leaves taps and vertical scrolling to the row and the list', () => {
    const guard = guardFor();
    guard.onTouchStart(at(300, 100));
    expect(guard.onMoveShouldSetResponderCapture(at(300, 100))).toBe(false);
    expect(guard.onMoveShouldSetResponderCapture(at(304, 160))).toBe(false);
  });

  it('leaves the touch alone in a direction without an action', () => {
    const guard = guardFor({ leftAction: 'none' });
    guard.onTouchStart(at(300, 100));
    expect(guard.onMoveShouldSetResponderCapture(at(270, 100))).toBe(false);
    expect(guard.onMoveShouldSetResponderCapture(at(330, 100))).toBe(true);
  });

  it('wraps the row content in both swipe modes', () => {
    const row = fs.readFileSync(path.resolve(__dirname, '..', 'SwipeableRow.tsx'), 'utf8');
    expect(row.match(/style=\{\[styles\.content, contentStyle\]\} \{\.\.\.pressGuard\}/g)).toHaveLength(2);
  });
});
