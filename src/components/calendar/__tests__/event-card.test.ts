import { describe, expect, it } from 'vitest';
import { phoneTimeColumnWidth } from '../EventCard';

describe('EventCard phone time column width (#234)', () => {
  it('fits Ganztägig at normal scale and scales smoothly up to 1.5x', () => {
    expect(phoneTimeColumnWidth(0.85)).toBe(76);
    expect(phoneTimeColumnWidth(1.0)).toBeGreaterThanOrEqual(74);
    expect(phoneTimeColumnWidth(1.35)).toBeGreaterThanOrEqual(100);
    expect(phoneTimeColumnWidth(2.5)).toBe(114);
  });
});
