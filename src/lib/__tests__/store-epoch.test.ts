import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { bumpStoreEpoch, currentStoreEpoch, isSameLoginEpoch } from '../store-epoch';

describe('store-epoch login ownership (GHSA-4cgp-4pcq-4m7f)', () => {
  it('invalidates captured ownership when epoch bumps or active login changes', () => {
    const start = currentStoreEpoch();
    expect(isSameLoginEpoch('acc-a', start, 'acc-a')).toBe(true);
    expect(isSameLoginEpoch('acc-a', start, 'acc-b')).toBe(false);
    expect(isSameLoginEpoch('acc-a', start, null)).toBe(false);
    bumpStoreEpoch();
    expect(currentStoreEpoch()).toBe(start + 1);
    expect(isSameLoginEpoch('acc-a', start, 'acc-a')).toBe(false);
    expect(isSameLoginEpoch('acc-a', currentStoreEpoch(), 'acc-a')).toBe(true);
  });

  it('guards open editors and automatic mail actions against cross-login writes', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');
    expect(read('stores/auth-store.ts')).toContain('bumpStoreEpoch()');
    for (const rel of [
      'screens/ContactFormScreen.tsx',
      'components/calendar/EventModal.tsx',
      'components/calendar/TasksSheet.tsx',
      'components/email/ReadReceiptBanner.tsx',
      'components/email/UnsubscribeBanner.tsx',
      'components/email/CalendarInvitationBanner.tsx',
    ]) {
      expect(read(rel), rel).toContain('isSameLoginEpoch(');
    }
    // Also for the flag an answered receipt request gets, which "Ignore" sets alone.
    expect(read('components/email/ReadReceiptBanner.tsx'))
      .toMatch(/const flagSent = [^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(!isSameLoginEpoch\([^\n]*\) return;/);
  });
});
