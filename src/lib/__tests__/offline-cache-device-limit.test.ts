import { describe, it, expect, vi, beforeEach } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { client } = vi.hoisted(() => ({
  client: {
    served: 'u0@mail.example.org' as string | null,
    ids: ['m1', 'm2'] as string[],
    bodyChars: 0,
    maxObjectsInGet: 500,
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    get isConnected() { return client.served !== null; },
    get username() { return client.served ? client.served.split('@')[0] : null; },
    get serverUrl() { return client.served ? 'https://mail.example.org' : null; },
    getSharedMailAccounts: () => [],
    getMaxObjectsInGet: () => client.maxObjectsInGet,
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
  client.maxObjectsInGet = 500;
  seedAccounts(1);
  await useOfflineCacheStore.getState().setAccount(null);
  await useOfflineCacheStore.getState().setAccount('u0@mail.example.org');
});

describe('device offline budget and storage-full reporting', () => {
  it('lets one active account use unused device budget instead of shrinking to 900 MB / N', async () => {
    // 10 accounts signed in, user picked 500 MB, other 9 accounts have nothing cached ->
    // 900 - 0 = 900 MB available, so u0 keeps its full choice (well above the 90 MB share).
    seedAccounts(10);
    const MB = 1024 * 1024;
    client.ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
    client.bodyChars = 25 * MB;

    await runOfflineSync({ days: 30, maxMB: 500 });

    expect(useOfflineCacheStore.getState().totalCount()).toBe(5);
    expect(useOfflineCacheStore.getState().totalSize()).toBeGreaterThan(90 * MB);
  });

  it('caps an account at max(900 - others stored, 900 / enabled accounts), reads other sizes once, and never touches other accounts', async () => {
    seedAccounts(50);
    const MB = 1024 * 1024;
    // Other 49 accounts hold 890 MB total (leaving 10 MB < 900 / 50 = 18 MB fair share).
    await AsyncStorage.setItem(entryKey('u1@mail.example.org', 'other'), JSON.stringify({ id: 'other', receivedAt: '2026-01-01T00:00:00Z' }));
    await AsyncStorage.setItem(indexKey('u1@mail.example.org'), JSON.stringify({
      entries: { other: { id: 'other', receivedAt: '2026-01-01T00:00:00Z', size: 890 * MB, cachedAt: 1 } },
    }));

    // Six 5 MB messages fetched across multiple chunks (2 per chunk) with user choice 50 MB ->
    // allowed = max(900 - 890, 900 / 50) = 18 MB (fits 3 messages = 15 MB).
    client.ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    client.bodyChars = 5 * MB;
    client.maxObjectsInGet = 2;

    const getAllKeys = vi.spyOn(AsyncStorage, 'getAllKeys');
    try {
      await runOfflineSync({ days: 30, maxMB: 50 });
      expect(getAllKeys).toHaveBeenCalledTimes(1);
    } finally {
      getAllKeys.mockRestore();
    }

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
