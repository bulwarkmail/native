import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SHEET_PATH = path.resolve(__dirname, '..', 'EventDetailSheet.tsx');

describe('EventDetailSheet hook order', () => {
  it('calls no hooks after the early return when event is null', () => {
    const src = fs.readFileSync(SHEET_PATH, 'utf8');
    const earlyReturn = src.indexOf('if (!event) return null;');
    expect(earlyReturn).toBeGreaterThan(-1);
    const endIdx = src.indexOf('function DetailRow(', earlyReturn);
    expect(endIdx).toBeGreaterThan(earlyReturn);
    const bodyAfterReturn = src.slice(earlyReturn, endIdx);
    const hookCalls = [...bodyAfterReturn.matchAll(/\buse[A-Z]\w*\s*\(/g)].map((m) => m[0]);
    expect(hookCalls).toEqual([]);
  });
});
