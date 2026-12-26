import { describe, expect, it } from 'vitest';
import {
  SIDE_DRAWER_CLOSE_MS, SIDE_DRAWER_CURVE, SIDE_DRAWER_EDGE_WIDTH, SIDE_DRAWER_MAX_WIDTH, SIDE_DRAWER_OPEN_MS,
  sideDrawerClaimsDrag, sideDrawerDragProgress, sideDrawerHiddenOffset, sideDrawerPullProgress, sideDrawerRowHitSlop,
  sideDrawerEdgeHitSlop, sideDrawerPullOffsets, sideDrawerReleaseCloses, sideDrawerReleaseOpens, sideDrawerWidth,
} from '../side-drawer';

function bezierAt([x1, y1, x2, y2]: readonly [number, number, number, number], x: number): number {
  const at = (a: number, b: number, t: number) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t * t * b + t ** 3;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const t = (lo + hi) / 2;
    if (at(x1, x2, t) < x) lo = t; else hi = t;
  }
  return at(y1, y2, (lo + hi) / 2);
}

const FRAME = 1000 / 60;
const travelled = (duration: number, ms: number) => bezierAt(SIDE_DRAWER_CURVE, Math.min(1, ms / duration));

describe('sideDrawerWidth', () => {
  it('is as wide as the webmail drawer (w-72) on a phone', () => {
    expect(SIDE_DRAWER_MAX_WIDTH).toBe(288);
    expect(sideDrawerWidth(393, 0)).toBe(288);
    expect(sideDrawerWidth(411, 0)).toBe(288);
  });

  it('stays 288 on a tablet instead of growing with the window', () => {
    expect(sideDrawerWidth(800, 0)).toBe(288);
    expect(sideDrawerWidth(1366, 0)).toBe(288);
  });

  it('leaves 15% of a narrow window for the list behind it', () => {
    expect(sideDrawerWidth(320, 0)).toBe(272);
    expect(sideDrawerWidth(280, 0)).toBe(238);
  });

  it('keeps its 288 of content beside a landscape notch', () => {
    expect(sideDrawerWidth(852, 59)).toBe(288 + 59);
  });
});

describe('sideDrawerHiddenOffset', () => {
  it('parks the drawer just off its own edge, so the slide is visible all the way', () => {
    expect(sideDrawerHiddenOffset(288, false)).toBe(-288);
  });

  it('slides from the right edge in a right-to-left language', () => {
    expect(sideDrawerHiddenOffset(288, true)).toBe(288);
  });
});

describe('drawer motion', () => {
  it('answers a tap to close within two frames instead of hanging on screen', () => {
    expect(travelled(SIDE_DRAWER_CLOSE_MS, 2 * FRAME)).toBeGreaterThan(0.25);
    expect(travelled(SIDE_DRAWER_CLOSE_MS, 5 * FRAME)).toBeGreaterThan(0.6);
  });

  it('opens over the webmail drawer duration and has mostly arrived halfway through', () => {
    expect(SIDE_DRAWER_OPEN_MS).toBe(300);
    expect(travelled(SIDE_DRAWER_OPEN_MS, SIDE_DRAWER_OPEN_MS / 2)).toBeGreaterThan(0.8);
  });

  it('closes faster than it opens', () => {
    expect(SIDE_DRAWER_CLOSE_MS).toBeLessThan(SIDE_DRAWER_OPEN_MS);
  });
});

describe('dragging the drawer closed', () => {
  it('follows the finger towards the start edge', () => {
    expect(sideDrawerDragProgress(0, 288, false)).toBe(1);
    expect(sideDrawerDragProgress(-144, 288, false)).toBe(0.5);
    expect(sideDrawerDragProgress(-400, 288, false)).toBe(0);
    expect(sideDrawerDragProgress(60, 288, false)).toBe(1);
  });

  it('follows the finger towards the right edge in a right-to-left language', () => {
    expect(sideDrawerDragProgress(144, 288, true)).toBe(0.5);
    expect(sideDrawerDragProgress(-60, 288, true)).toBe(1);
  });

  it('takes a sideways drag towards the edge, and leaves vertical scrolling and taps to the list', () => {
    expect(sideDrawerClaimsDrag(-24, 4, false)).toBe(true);
    expect(sideDrawerClaimsDrag(-6, 0, false)).toBe(false);
    expect(sideDrawerClaimsDrag(-20, 30, false)).toBe(false);
    expect(sideDrawerClaimsDrag(24, 0, false)).toBe(false);
    expect(sideDrawerClaimsDrag(24, 0, true)).toBe(true);
  });

  it('closes when let go past a third of the way, or on a flick', () => {
    expect(sideDrawerReleaseCloses(-120, 0, 288, false)).toBe(true);
    expect(sideDrawerReleaseCloses(-60, 0, 288, false)).toBe(false);
    expect(sideDrawerReleaseCloses(-40, -0.8, 288, false)).toBe(true);
    expect(sideDrawerReleaseCloses(120, 0, 288, true)).toBe(true);
  });

  it('stays open when dragged far but flung back', () => {
    expect(sideDrawerReleaseCloses(-150, 0.6, 288, false)).toBe(false);
  });
});

describe('pulling the drawer out from the screen edge', () => {
  it('starts only for a touch that lands in the strip along the start edge', () => {
    expect(SIDE_DRAWER_EDGE_WIDTH).toBeGreaterThanOrEqual(20);
    expect(sideDrawerEdgeHitSlop(false)).toEqual({ left: 0, width: SIDE_DRAWER_EDGE_WIDTH });
    expect(sideDrawerEdgeHitSlop(true)).toEqual({ right: 0, width: SIDE_DRAWER_EDGE_WIDTH });
  });

  it('keeps a row swipe from ever touching the strip, so the row cannot outrace the drawer for it', () => {
    expect(sideDrawerRowHitSlop(false)).toEqual({ left: -SIDE_DRAWER_EDGE_WIDTH });
    expect(sideDrawerRowHitSlop(true)).toEqual({ right: -SIDE_DRAWER_EDGE_WIDTH });
  });

  it('takes a sideways swipe toward the middle and leaves taps, scrolling and backward swipes alone', () => {
    expect(sideDrawerPullOffsets(false)).toEqual({ activeOffsetX: 8, failOffsetX: -8, failOffsetY: [-10, 10] });
    expect(sideDrawerPullOffsets(true)).toEqual({ activeOffsetX: -8, failOffsetX: 8, failOffsetY: [-10, 10] });
  });

  it('keeps the drawer edge under the finger', () => {
    expect(sideDrawerPullProgress(0, 288, false)).toBe(0);
    expect(sideDrawerPullProgress(144, 288, false)).toBe(0.5);
    expect(sideDrawerPullProgress(-30, 288, false)).toBe(0);
    expect(sideDrawerPullProgress(400, 288, false)).toBe(1);
    expect(sideDrawerPullProgress(-144, 288, true)).toBe(0.5);
    expect(sideDrawerPullProgress(144, 288, true)).toBe(0);
  });

  it('opens once pulled a third of the way or flicked, and falls back after a nudge or a pull back', () => {
    expect(sideDrawerReleaseOpens(120, 0, 288, false)).toBe(true);
    expect(sideDrawerReleaseOpens(60, 0, 288, false)).toBe(false);
    expect(sideDrawerReleaseOpens(40, 0.8, 288, false)).toBe(true);
    expect(sideDrawerReleaseOpens(150, -0.6, 288, false)).toBe(false);
    expect(sideDrawerReleaseOpens(-120, 0, 288, true)).toBe(true);
    expect(sideDrawerReleaseOpens(120, 0, 288, true)).toBe(false);
  });
});
