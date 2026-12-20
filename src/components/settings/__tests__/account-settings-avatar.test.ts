import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', '..', rel), 'utf8');

describe('AccountSettings shared avatar (#239)', () => {
  it('renders SenderAvatar instead of slicing 1-letter initials', () => {
    const src = read('components/settings/AccountSettings.tsx');
    expect(src).toMatch(/<SenderAvatar\s+name=\{a\.displayName \|\| a\.email \|\| a\.username\}\s+email=\{a\.email \|\| a\.username\}/);
    expect(src).not.toMatch(/\.slice\(0,\s*1\)\.toUpperCase\(\)/);
  });
});
