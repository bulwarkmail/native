import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('settings Select chevron alignment (#237)', () => {
  it('aligns Select label and chevron to opposite ends', () => {
    const src = read('components/settings/settings-section.tsx');
    expect(src).toMatch(/select:\s*\{[^}]*justifyContent:\s*'space-between'/);
  });
});
