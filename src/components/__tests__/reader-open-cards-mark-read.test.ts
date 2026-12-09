import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// A conversation opens with every unread card expanded, but only the opened
// message and cards expanded by hand were marked read: the others showed
// open and stayed unread, so the folder kept counting them while the list,
// one row per conversation, showed none. No React Native renderer in the
// test env, so this checks the wiring.

const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'screens/EmailThreadScreen.tsx'), 'utf8');
const start = src.indexOf('const openCardsScheduled = React.useRef(false);');
const effect = src.slice(start, src.indexOf('\n  }, [', start));

describe('the cards a conversation opens with', () => {
  it('schedules mark-as-read for each unread open card but the opened message', () => {
    expect(start).toBeGreaterThan(0);
    expect(effect).toMatch(/for \(const mid of expanded\)/);
    expect(effect).toMatch(/if \(mid === id \|\| readTimers\.has\(mid\)\) continue;/);
    expect(effect).toMatch(/!m\.keywords\?\.\$seen\) readTimers\.set\(mid, scheduleMarkRead\(m\)\)/);
  });

  it('only on the page shown, and cancels pending reads when it is swiped away', () => {
    const inactive = effect.slice(effect.indexOf('if (!active)'), effect.indexOf('return;'));
    expect(inactive).toMatch(/readTimers\.forEach\(\(cancel\) => cancel\(\)\);\s*readTimers\.clear\(\);/);
    expect(effect.indexOf('if (!active)')).toBeLessThan(effect.indexOf('scheduleMarkRead'));
  });

  it('schedules them once, so a card closed by hand is not read again', () => {
    expect(effect).toMatch(/openCardsScheduled\.current\) return;\s*openCardsScheduled\.current = true;/);
  });
});
