import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Expanding a card in a conversation scheduled its mark-as-read inside the
// setExpanded updater: React may run an updater twice (a second read
// request), and the read mark updates the viewer while the pane renders.
// Collapsing the card again before the "Mark as read" delay was up still
// marked it read. No React Native renderer in the test env, so this checks
// the wiring.

const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'screens/EmailThreadScreen.tsx'), 'utf8');
const start = src.indexOf('const toggleCard = (mid: string) => {');
const toggle = src.slice(start, src.indexOf('\n  };', start));
const updater = toggle.slice(toggle.indexOf('setExpanded('));

describe('expanding a conversation card', () => {
  it('schedules mark-as-read outside the state updater', () => {
    expect(start).toBeGreaterThan(0);
    expect(updater).not.toMatch(/scheduleMarkRead|readTimers/);
    expect(toggle).toMatch(/readTimers\.set\(mid, scheduleMarkRead\(m\)\)/);
  });

  it('cancels a pending mark-as-read when the card is collapsed', () => {
    const beforeUpdater = toggle.slice(0, toggle.indexOf('setExpanded('));
    // The cancel runs on every toggle, not only when opening.
    expect(beforeUpdater).toMatch(/^\s*readTimers\.get\(mid\)\?\.\(\);\n\s*readTimers\.delete\(mid\);/m);
    expect(beforeUpdater.indexOf('readTimers.get(mid)?.()')).toBeLessThan(beforeUpdater.indexOf('if (opening'));
  });
});
