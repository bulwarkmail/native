import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import AsyncStorage from '@react-native-async-storage/async-storage';

const client = vi.hoisted(() => ({
  accountId: 'acc-1',
  connectedAccountId: 'acc-1',
  serverUrl: 'https://mail.example',
  username: 'usera@example.org',
}));

vi.mock('../../api/jmap-client', () => ({ jmapClient: client }));
vi.mock('../../api/identity', () => ({ getIdentities: vi.fn() }));

import { getIdentities } from '../../api/identity';
import { useAccountStore } from '../account-store';
import { useSettingsStore } from '../settings-store';
import { readCachedIdentities } from '../../lib/identity-cache';

const mockGetIdentities = getIdentities as ReturnType<typeof vi.fn>;
const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('signature and identity sync (#191)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await AsyncStorage.clear();
    client.accountId = 'acc-1';
    client.connectedAccountId = 'acc-1';
    client.serverUrl = 'https://mail.example';
    client.username = 'usera@example.org';
    useAccountStore.setState({ accounts: [], activeAccountId: 'login-1' });
    useSettingsStore.getState().reset();
  });

  it('caches identities read by fetchIdentities and updates store via setFreshIdentities', async () => {
    const first = { id: 'i1', name: 'User A', email: 'usera@example.org', textSignature: 'Old sig', mayDelete: false };
    const updated = { id: 'i1', name: 'User A', email: 'usera@example.org', textSignature: 'New sig', mayDelete: false };
    mockGetIdentities.mockResolvedValueOnce([first]);

    await useSettingsStore.getState().fetchIdentities();
    expect(await readCachedIdentities('login-1')).toEqual([first]);

    useSettingsStore.getState().setFreshIdentities([updated]);
    expect(useSettingsStore.getState().identities).toEqual([updated]);
    expect(useSettingsStore.getState().identitiesFor).toBe('https://mail.example|usera@example.org|acc-1');
    expect(await readCachedIdentities('login-1')).toEqual([updated]);

    useSettingsStore.getState().setFreshIdentities([updated], 'login-explicit');
    expect(await readCachedIdentities('login-explicit')).toEqual([updated]);
  });

  it('does not statically import account-store from settings-store', () => {
    const src = read('stores/settings-store.ts');
    expect(src).not.toMatch(/from ['"]\.\/account-store['"]/);
  });

  it('waits for selectedIdentityId and refreshes same-ID signature changes in ComposeScreen', () => {
    const src = read('screens/ComposeScreen.tsx');
    expect(src).toMatch(/if \(!primaryIdentity \|\| !autoSignatureEnabled\) return;\s*if \(!selectedIdentityId\) return;/);
    expect(src).toContain('prevSignatureKeyRef.current === signatureKey');
    expect(src).toContain('if (result.fresh) useSettingsStore.getState().setFreshIdentities(result.identities, login);');
    expect(src).toMatch(/\}, \[primaryIdentity\?\.id, selectedIdentityId, signatureKey\]\);/);
  });

  it('falls back to defaultSenderIdentity in QuickReplyBox', () => {
    const src = read('components/email/QuickReplyBox.tsx');
    expect(src).toContain('defaultSenderIdentity(identities, activeEmail, preferredId)');
  });
});
