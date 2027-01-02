import { describe, expect, it } from 'vitest';
import { edgeSpeed, rowAt, selectionRange } from '../drag-selection';

describe('two-finger mail selection', () => {
  const keys = ['a', 'b', 'shared:b', 'd', 'e'];
  it('fills skipped rows and keeps account-scoped keys distinct', () => {
    expect([...selectionRange(new Set(), keys, 1, 3)]).toEqual(['b', 'shared:b', 'd']);
    expect([...selectionRange(new Set(), keys, 3, 1)]).toEqual(['b', 'shared:b', 'd']);
  });

  it('restores earlier selections when reversing across the anchor', () => {
    const initial = new Set(['d', 'e']);
    expect(selectionRange(initial, keys, 2, 4)).toEqual(new Set(['shared:b', 'd', 'e']));
    expect(selectionRange(initial, keys, 2, 2)).toEqual(new Set(['shared:b', 'd', 'e']));
    expect(selectionRange(initial, keys, 2, 1)).toEqual(new Set(['b', 'shared:b', 'd', 'e']));
    expect(initial).toEqual(new Set(['d', 'e']));
  });

  it('drops newly selected rows when dragging back', () => {
    const initial = new Set(['a']);
    expect(selectionRange(initial, keys, 1, 4).size).toBe(5);
    expect(selectionRange(initial, keys, 1, 2)).toEqual(new Set(['a', 'b', 'shared:b']));
  });

  it('hit tests measured variable-height rows after scrolling', () => {
    const cells = new Map([[8, { y: 680, height: 110 }], [9, { y: 790, height: 65 }]]);
    expect(rowAt(cells, 680 + 109)).toBe(8);
    expect(rowAt(cells, 680 + 110)).toBe(9);
    expect(rowAt(cells, 855)).toBe(-1);
  });

  it('accelerates towards both edges and caps speed outside the list', () => {
    expect(edgeSpeed(300, 600)).toBe(0);
    expect(edgeSpeed(30, 600)).toBeLessThan(0);
    expect(edgeSpeed(570, 600)).toBe(-edgeSpeed(30, 600));
    expect(edgeSpeed(600, 600)).toBeGreaterThan(edgeSpeed(570, 600));
    expect(edgeSpeed(640, 600)).toBe(edgeSpeed(600, 600));
  });
});
