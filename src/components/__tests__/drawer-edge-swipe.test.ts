import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { endDrawerPull, moveDrawerPull, registerDrawerPull, startDrawerPull } from '../drawer-edge';
import { DRAWER_EDGE_WIDTH, closesOnRelease, draggedProgress, edgeHitSlop, edgeSwipeOffsets, rowHitSlop } from '../drawer-gesture';
import { useDrawerStore } from '../../stores/drawer-store';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('swiping a drawer open from the screen edge', () => {
  beforeEach(() => useDrawerStore.setState({ mailAvailable: true, open: null, accountMenu: true, screenDrawers: {} }));

  it('takes the first 24 points, and leaves every point after them to the row', () => {
    expect(DRAWER_EDGE_WIDTH).toBe(24);
    expect(edgeHitSlop(false)).toEqual({ left: 0, width: 24 });
    expect(rowHitSlop(false, 0)).toEqual({ left: -24 });
    expect(edgeHitSlop(true)).toEqual({ right: 0, width: 24 });
    expect(rowHitSlop(true, 0)).toEqual({ right: -24 });
  });

  it('counts the 24 points from the screen edge, also for a row beside a landscape notch', () => {
    expect(rowHitSlop(false, 10)).toEqual({ left: -14 });
    expect(rowHitSlop(false, 59)).toEqual({ left: 0 });
    expect(rowHitSlop(true, 59)).toEqual({ right: 0 });
  });

  it('starts on a sideways swipe into the screen, not on a scroll or a swipe back out', () => {
    expect(edgeSwipeOffsets(false)).toEqual({ activeOffsetX: 8, failOffsetX: -8, failOffsetY: [-10, 10] });
    expect(edgeSwipeOffsets(true)).toEqual({ activeOffsetX: -8, failOffsetX: 8, failOffsetY: [-10, 10] });
  });

  it('keeps the drawer under the finger, and opens past half way or on a flick', () => {
    expect(draggedProgress(0, 85, 340)).toBeCloseTo(0.25);
    expect(draggedProgress(0, -40, 340)).toBe(0);
    expect(closesOnRelease(draggedProgress(0, 200, 340), 0)).toBe(false);
    expect(closesOnRelease(draggedProgress(0, 60, 340), 0)).toBe(true);
    expect(closesOnRelease(draggedProgress(0, 60, 340), 900)).toBe(false);
    expect(closesOnRelease(draggedProgress(0, 250, 340), -900)).toBe(true);
  });

  it('hands the drawer to the finger before the store says it is open, so it does not slide by itself', () => {
    const order: string[] = [];
    const move = vi.fn();
    const end = vi.fn();
    const unregister = registerDrawerPull('mail', {
      start: () => order.push(`start, open: ${useDrawerStore.getState().open}`), move, end,
    });
    startDrawerPull('mail');
    expect(order).toEqual(['start, open: null']);
    expect(useDrawerStore.getState()).toMatchObject({ open: 'mail', accountMenu: false });
    moveDrawerPull('mail', 40);
    expect(move).toHaveBeenCalledWith(40);
    endDrawerPull('mail', 200, 600, true);
    expect(end).toHaveBeenCalledWith(200, 600, true);
    unregister();
    moveDrawerPull('mail', 50);
    expect(move).toHaveBeenCalledTimes(1);
  });

  it('picks up a pull that began before the drawer was built, where the finger is now', () => {
    const calls: unknown[] = [];
    startDrawerPull('calendar');
    moveDrawerPull('calendar', 40);
    expect(useDrawerStore.getState().open).toBe('calendar');
    registerDrawerPull('contacts', { start: () => calls.push('wrong drawer'), move: vi.fn(), end: vi.fn() })();
    const unregister = registerDrawerPull('calendar', {
      start: () => calls.push('start'), move: (x) => calls.push(x), end: (...args) => calls.push(args),
    });
    moveDrawerPull('calendar', 60);
    endDrawerPull('calendar', 60, 0, true);
    expect(calls).toEqual(['start', 40, 60, [60, 0, true]]);
    unregister();
  });

  it('honors a release that came before the drawer was built', () => {
    const end = vi.fn();
    startDrawerPull('contacts');
    endDrawerPull('contacts', 35, 0, false);
    registerDrawerPull('contacts', { start: vi.fn(), move: vi.fn(), end })();
    expect(end).toHaveBeenCalledWith(35, 0, false);
    registerDrawerPull('contacts', { start: vi.fn(), move: vi.fn(), end })();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('is ready for a pull before it follows the store, so a new drawer does not spring open under the finger', () => {
    const overlay = read('components/DrawerOverlay.tsx');
    expect(overlay.indexOf('registerDrawerPull(name')).toBeLessThan(overlay.indexOf('const follow ='));
  });

  it('works on every tab with a drawer', () => {
    expect(read('../App.tsx')).toMatch(/<DrawerEdgeSwipe drawer="mail"><MailTab /);
    expect(read('screens/CalendarScreen.tsx')).toMatch(/<DrawerEdgeSwipe drawer="calendar">/);
    expect(read('screens/ContactsScreen.tsx')).toMatch(/<DrawerEdgeSwipe drawer="contacts">/);
    expect(read('components/DrawerOverlay.tsx')).toMatch(/registerDrawerPull\(name,/);
  });

  it('is iOS only, and off beside the tab rail', () => {
    const source = read('components/DrawerEdgeSwipe.tsx');
    expect(source).toMatch(/const EDGE_SWIPE_SUPPORTED = Platform\.OS === 'ios';/);
    expect(source).toMatch(/if \(!EDGE_SWIPE_SUPPORTED\) return children;/);
    expect(source).toMatch(/const enabled = !useLayout\(\)\.isSplit;/);
    expect(source).toMatch(/enabled \? \{ gesture, rowHitSlop/);
  });

  it('holds the mail list still while it decides', () => {
    expect(read('components/SwipeLockedFlatList.tsx')).toMatch(/requireExternalGestureToFail\(pullGesture\)/);
  });
});
