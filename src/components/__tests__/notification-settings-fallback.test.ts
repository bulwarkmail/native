import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(__dirname, '../..', rel), 'utf8');

describe('NotificationSettings Google-free fallback refresh (#186)', () => {
  it('re-reads push transport and UnifiedPush distributors after enablePushFromSettings', () => {
    const src = read('components/settings/NotificationSettings.tsx');
    const enableFn = src.slice(src.indexOf('const handleEnable ='), src.indexOf('const handleSelectTransport ='));
    expect(enableFn).toContain('await enablePushFromSettings(');
    expect(enableFn.indexOf('getStoredPushTransport()')).toBeGreaterThan(enableFn.indexOf('enablePushFromSettings('));
    expect(enableFn).toContain('getUnifiedPushDistributors()');
    expect(enableFn).toContain('getSavedUnifiedPushDistributor()');
  });
});
