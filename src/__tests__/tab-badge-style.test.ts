import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('Mail tab badge offset (#242)', () => {
  it('keeps the Mail unread badge clear of the top tab bar border', () => {
    const app = fs.readFileSync(path.resolve(__dirname, '..', '..', 'App.tsx'), 'utf8');
    const block = app.match(/tabBarBadgeStyle:\s*\{[\s\S]*?\}/);
    expect(block).not.toBeNull();
    expect(block![0]).not.toMatch(/top:\s*-/);
    expect(block![0]).toMatch(/top:\s*1/);
    expect(block![0]).toMatch(/paddingHorizontal:\s*4/);
  });
});
