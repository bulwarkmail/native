import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createPaneSwipeGuard, DRAG_COOLDOWN_MS } from '../body-swipe';

// #185: on iOS, scrolling a message with the finger on its body jumped to the
// next message. The pane's drag moves the WebView with the finger, so the
// body's flick detector saw only the sideways drift and reported a flick.

describe('pane swipe guard', () => {
  it('drops a flick that overlaps a drag of the pane', () => {
    const guard = createPaneSwipeGuard();
    // Finger down at 1000, the pane starts dragging at 1030, finger up and
    // the flick report arrives at 1400 (it took 380 ms).
    guard.noteDrag(1030);
    expect(guard.accept(380, 1400)).toBe(false);
  });

  it('drops a flick while dragging or within cooldown after scroll/drag end (#185)', () => {
    const guard = createPaneSwipeGuard();
    guard.noteDrag(1000);
    expect(guard.accept(100, 2000)).toBe(false);
    guard.noteDragEnd(1100);
    expect(guard.accept(100, 1100 + 100 + DRAG_COOLDOWN_MS - 1)).toBe(false);
    expect(guard.accept(100, 1100 + 100 + DRAG_COOLDOWN_MS + 1)).toBe(true);
    guard.noteScroll(2000);
    expect(guard.accept(100, 2000 + 100 + DRAG_COOLDOWN_MS - 10)).toBe(false);
    expect(guard.accept(100, 2000 + 100 + DRAG_COOLDOWN_MS + 10)).toBe(true);
  });

  it('keeps a flick when the pane was dragged before it', () => {
    const guard = createPaneSwipeGuard();
    guard.noteDrag(1000);
    guard.noteDragEnd(1050);
    expect(guard.accept(200, 3000)).toBe(true);
  });

  it('keeps a flick when the pane was never dragged', () => {
    expect(createPaneSwipeGuard().accept(250, 5000)).toBe(true);
  });

  it('assumes the longest flick when the report has no duration', () => {
    const guard = createPaneSwipeGuard();
    guard.noteDrag(4500);
    guard.noteDragEnd(4500);
    expect(guard.accept(undefined, 5000)).toBe(false);
    expect(guard.accept(undefined, 5400)).toBe(true);
  });
});

describe('reader wiring', () => {
  const root = path.resolve(__dirname, '..', '..');
  const body = fs.readFileSync(path.join(root, 'components/EmailBodyView.tsx'), 'utf8');
  const screen = fs.readFileSync(path.join(root, 'screens/EmailThreadScreen.tsx'), 'utf8');

  it('reports how long the flick took', () => {
    expect(body).toMatch(/type: 'swipe', dir: dx < 0 \? 'next' : 'prev', ms: dt \}/);
    expect(body).toMatch(/onSwipe\?\.\(msg\.dir, typeof msg\.ms === 'number' \? msg\.ms : undefined\)/);
  });

  it('notes pane drags and passes body flicks through the guard', () => {
    const pane = screen.slice(screen.indexOf('function EmailPane('));
    expect(pane).toMatch(/onScrollBeginDrag=\{onPaneDragBegin\}/);
    expect(pane).toMatch(/onScrollEndDrag=\{onPaneDragEnd\}/);
    expect(pane).toMatch(/onScroll=\{onPaneScroll\}/);
    expect(body).toContain('maxAbsDy');
    expect(body).toContain("'touchcancel'");
    expect(pane).toMatch(/const onPaneDragBegin = React\.useCallback\(\(\) => \{\s+swipeGuard\.noteDrag\(\);/);
    expect(pane).toMatch(/if \(swipeGuard\.accept\(durationMs\)\) onSwipe\(dir\);/);
    expect(pane).toMatch(/onSwipe=\{onBodySwipe\}/);
    expect(pane).not.toMatch(/onSwipe=\{onSwipe\}/);
  });
});
