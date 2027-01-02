import { describe, it, expect, vi, beforeEach } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { client } = vi.hoisted(() => ({
  client: {
    served: 'u0@mail.example.org' as string | null,
    ids: ['m1', 'm2'] as string[],
    bodyChars: 0,
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    get isConnected() { return client.served !== null; },
    get username() { return client.served ? client.served.split('@')[0] : null; },
    get serverUrl() { return client.served ? 'https://mail.example.org' : null; },
    getSharedMailAccounts: () => [],
    getMaxObjectsInGet: () => 500,
  },
}));

const queryEmailsByFilter = vi.fn(async () => client.ids);
const getFullEmails = vi.fn(async (ids: string[]) =>
  ids.map((id) => ({
    id,
    receivedAt: new Date(Date.UTC(2026, 8, 30) - Number(id.slice(1)) * 3600_000).toISOString(),
    mailboxIds: { inbox: true },
    keywords: {},
    preview: 'x'.repeat(client.bodyChars),
  })),
);
const getEmailFlags = vi.fn(async () => ({ list: [], notFound: [] }));

vi.mock('../../api/email', () => ({
  queryEmailsByFilter: () => queryEmailsByFilter(),
  getFullEmails: (ids: string[]) => getFullEmails(ids),
  getEmailFlags: () => getEmailFlags(),
}));

import { useAccountStore } from '../../stores/account-store';
import { useOfflineCacheStore } from '../../stores/offline-cache-store';
import { runOfflineSync } from '../offline-sync';

const indexKey = (acc: string) => `webmail:offline-cache:index:v2:${acc}`;
const entryKey = (acc: string, id: string) => `webmail:offline-cache:entry:v2:${acc}:${id}`;

function seedAccounts(count: number) {
  useAccountStore.setState({
    accounts: Array.from({ length: count }, (_, i) => ({
      id: `u${i}@mail.example.org`,
      serverUrl: 'https://mail.example.org',
      username: `u${i}`,
      displayName: `User ${i}`,
      email: `u${i}@example.org`,
      avatarColor: '#336699',
      lastLoginAt: 1,
      isConnected: i === 0,
      hasError: false,
      isDefault: i === 0,
    })),
    activeAccountId: 'u0@mail.example.org',
    defaultAccountId: 'u0@mail.example.org',
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await AsyncStorage.clear();
  client.served = 'u0@mail.example.org';
  client.ids = ['m1', 'm2'];
  client.bodyChars = 0;
  seedAccounts(1);
  await useOfflineCacheStore.getState().setAccount(null);
  await useOfflineCacheStore.getState().setAccount('u0@mail.example.org');
});

describe('per-account share of the device offline budget and storage-full reporting', () => {
  it('caps each account at 900 MB divided by accounts with offline mail without touching other accounts', async () => {
    seedAccounts(50);
    // Another account already holds 15 MB of cached mail; syncing u0 must not take anything from it.
    const MB = 1024 * 1024;
    await AsyncStorage.setItem(entryKey('u1@mail.example.org', 'other'), JSON.stringify({ id: 'other', receivedAt: '2026-01-01T00:00:00Z' }));
    await AsyncStorage.setItem(indexKey('u1@mail.example.org'), JSON.stringify({
      entries: { other: { id: 'other', receivedAt: '2026-01-01T00:00:00Z', size: 15 * MB, cachedAt: 1 } },
    }));

    // Six 5 MB messages (30 MB) with user choice 50 MB across 50 accounts -> share is 900 / 50 = 18 MB (fits 3 messages = 15 MB).
    client.ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    client.bodyChars = 5 * MB;

    await runOfflineSync({ days: 30, maxMB: 50 });

    // u0 is capped at its 18 MB share (3 of 6 messages = ~15 MB), not its 50 MB choice.
    expect(useOfflineCacheStore.getState().totalCount()).toBe(3);
    expect(useOfflineCacheStore.getState().totalSize()).toBeLessThanOrEqual(18 * MB);
    // u1's cached mail was never touched.
    expect(await AsyncStorage.getItem(entryKey('u1@mail.example.org', 'other'))).not.toBeNull();
  });

  it('stops syncing and surfaces a clear storage-full message when AsyncStorage refuses a write', async () => {
    const setItem = AsyncStorage.setItem as unknown as ReturnType<typeof vi.fn>;
    const orig = setItem.getMockImplementation() as ((key: string, value: string) => Promise<void>) | undefined;
    setItem.mockImplementation(async (key: string, value: string) => {
      if (key.startsWith('webmail:offline-cache:entry:v2:')) {
        throw new Error('SQLITE_FULL: database or disk is full');
      }
      return orig ? orig(key, value) : undefined;
    });
    try {
      await runOfflineSync({ days: 30, maxMB: 50 });
      const sync = useOfflineCacheStore.getState().sync;
      expect(sync.phase).toBe('error');
      expect(sync.message).toMatch(/stopped saving mail|storage|room/i);
    } finally {
      if (orig) setItem.mockImplementation(orig);
    }
  });
});
