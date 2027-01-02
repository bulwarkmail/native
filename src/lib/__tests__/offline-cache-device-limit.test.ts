import { describe, it, expect, vi, beforeEach } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { client } = vi.hoisted(() => ({
  client: {
    served: 'u0@mail.example.org' as string | null,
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

const queryEmailsByFilter = vi.fn(async () => ['m1', 'm2']);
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

import { useOfflineCacheStore } from '../../stores/offline-cache-store';
import { runOfflineSync } from '../offline-sync';

const indexKey = (acc: string) => `webmail:offline-cache:index:v2:${acc}`;
const entryKey = (acc: string, id: string) => `webmail:offline-cache:entry:v2:${acc}:${id}`;

beforeEach(async () => {
  vi.clearAllMocks();
  await AsyncStorage.clear();
  client.served = 'u0@mail.example.org';
  client.bodyChars = 0;
  await useOfflineCacheStore.getState().setAccount(null);
  await useOfflineCacheStore.getState().setAccount('u0@mail.example.org');
});

describe('device-wide offline mail limit and storage-full reporting', () => {
  it('evicts oldest cached mail from inactive accounts so all accounts stay within the device-wide cap', async () => {
    // Seed 49 inactive accounts with 12 MB each (588 MB total > 500 MB cap).
    const MB = 1024 * 1024;
    for (let i = 1; i < 50; i++) {
      const acc = `u${i}@mail.example.org`;
      const receivedAt = new Date(Date.UTC(2026, 0, 1) + i * 86400_000).toISOString();
      await AsyncStorage.setItem(entryKey(acc, 'old'), JSON.stringify({ id: 'old', receivedAt }));
      await AsyncStorage.setItem(indexKey(acc), JSON.stringify({
        entries: { old: { id: 'old', receivedAt, size: 12 * MB, cachedAt: i } },
      }));
    }

    // Active account caches two small messages and sync enforces the 500 MB device cap.
    await runOfflineSync({ days: 30, maxMB: 50 });

    // Sum cached sizes across all 50 accounts' persisted indexes.
    const keys = (await AsyncStorage.getAllKeys()) as string[];
    let totalBytes = 0;
    for (const k of keys) {
      if (!k.startsWith('webmail:offline-cache:index:v2:')) continue;
      const parsed = JSON.parse((await AsyncStorage.getItem(k)) ?? '{"entries":{}}');
      for (const e of Object.values(parsed.entries) as Array<{ size: number }>) totalBytes += e.size;
    }
    expect(totalBytes).toBeLessThanOrEqual(500 * MB);
    // Oldest inactive account (u1) was evicted first; newest (u49) and active account (u0) survived.
    expect(await AsyncStorage.getItem(entryKey('u1@mail.example.org', 'old'))).toBeNull();
    expect(await AsyncStorage.getItem(entryKey('u49@mail.example.org', 'old'))).not.toBeNull();
    expect(useOfflineCacheStore.getState().totalCount()).toBe(2);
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
