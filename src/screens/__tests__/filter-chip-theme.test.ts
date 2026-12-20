import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(__dirname, '../..', rel), 'utf8');

describe('active filter and sidebar mode chip theme tokens (#223)', () => {
  it('avoids hardcoded blue rgba in EmailListScreen and SidebarAppsSettings', () => {
    expect(read('screens/EmailListScreen.tsx')).not.toMatch(/rgba\(\s*59\s*,\s*130\s*,\s*246/);
    expect(read('components/settings/SidebarAppsSettings.tsx')).not.toMatch(/rgba\(\s*59\s*,\s*130\s*,\s*246/);
  });
});
