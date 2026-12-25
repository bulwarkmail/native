import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Checked on the source: the suite has no React Native renderer.
const sheet = fs.readFileSync(path.resolve(__dirname, '../ICalSubscriptionSheet.tsx'), 'utf8');

describe('the subscriptions sheet after an account switch', () => {
  it('reads the list again for the account switched to', () => {
    const list = sheet.slice(sheet.indexOf('const subscriptions = React.useMemo('), sheet.indexOf('const syncing'));
    expect(list).toMatch(/\[allSubscriptions, activeAccountId, session\]/);
    expect(list).toMatch(/currentLocalAccountId\(\) \?\? activeAccountId,/);
    expect(sheet).toMatch(/const activeAccountId = useAuthStore\(\(s\) => s\.activeAccountId\);/);
  });
});
