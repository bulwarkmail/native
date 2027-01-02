import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { GestureResponderEvent } from 'react-native';
import { createSwipePressGuard } from '../swipe-press-guard';
import type { OpenSide, SwipeConfig } from '../swipe-gesture';

const finger = (pageX: number, pageY: number, identifier = '0') => ({ identifier, pageX, pageY });
const at = (...changedTouches: ReturnType<typeof finger>[]) =>
  ({ nativeEvent: { ...changedTouches[0], changedTouches } }) as unknown as GestureResponderEvent;

function guardFor(config: Partial<SwipeConfig> = {}, openSide: OpenSide = null) {
  const full: SwipeConfig = { leftAction: 'archive', rightAction: 'read', mode: 'instant', ...config };
  const { claim, handlers } = createSwipePressGuard(() => full, () => openSide);
  return { claim, down: handlers.onTouchStart, takes: handlers.onMoveShouldSetResponderCapture };
}

describe('a swipe does not press the row under it', () => {
  it('does not recapture an iOS scroll as the thumb curves, but resets for the next swipe', () => {
    const guard = guardFor({ preferScroll: true });
    guard.down(at(finger(100, 100)));
    expect(guard.takes(at(finger(108, 106)))).toBe(false);
    expect(guard.takes(at(finger(124, 110)))).toBe(false);
    guard.down(at(finger(100, 100)));
    expect(guard.takes(at(finger(124, 110)))).toBe(true);
  });

  it('takes the touch from the row once the finger swipes', () => {
    const guard = guardFor();
    guard.down(at(finger(300, 100)));
    expect(guard.takes(at(finger(296, 101)))).toBe(false);
    expect(guard.takes(at(finger(280, 103)))).toBe(true);
  });

  it('takes a curved flick the pan has claimed, until the next touch', () => {
    const guard = guardFor();
    guard.down(at(finger(300, 100)));
    expect(guard.takes(at(finger(240, 155)))).toBe(false);
    guard.claim();
    expect(guard.takes(at(finger(240, 155)))).toBe(true);
    guard.down(at(finger(300, 100)));
    expect(guard.takes(at(finger(300, 101)))).toBe(false);
  });

  it('follows the finger on the row, not another one', () => {
    const guard = guardFor();
    guard.down(at(finger(300, 100, '1')));
    expect(guard.takes(at(finger(50, 700, '0'), finger(301, 100, '1')))).toBe(false);
    expect(guard.takes(at(finger(50, 700, '0'), finger(270, 100, '1')))).toBe(true);
  });

  it('leaves taps and vertical scrolling to the row and the list', () => {
    const guard = guardFor();
    guard.down(at(finger(300, 100)));
    expect(guard.takes(at(finger(300, 100)))).toBe(false);
    expect(guard.takes(at(finger(304, 160)))).toBe(false);
  });

  it('leaves the touch alone in a direction without an action', () => {
    const guard = guardFor({ leftAction: 'none' });
    guard.down(at(finger(300, 100)));
    expect(guard.takes(at(finger(270, 100)))).toBe(false);
    expect(guard.takes(at(finger(330, 100)))).toBe(true);
  });

  it('wraps the row content in both swipe modes', () => {
    const row = fs.readFileSync(path.resolve(__dirname, '..', 'SwipeableRow.tsx'), 'utf8');
    expect(row.match(/style=\{\[styles\.content, contentStyle\]\} \{\.\.\.pressGuard\.handlers\}/g)).toHaveLength(2);
  });
});
