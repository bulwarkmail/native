import { describe, it, expect, beforeEach, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useOfflineCacheStore } from '../offline-cache-store';

const ACCOUNT = 'acc-1';

beforeEach(async () => {
  await useOfflineCacheStore.getState().setAccount(null);
  await useOfflineCacheStore.getState().setAccount(ACCOUNT);
  await useOfflineCacheStore.getState().clearAll();
});

describe('offline cache patch', () => {
  it('applies a keyword patch to the cached copy instead of replacing its keywords', async () => {
    const cache = useOfflineCacheStore.getState();
    await cache.put({
      id: 'e1',
      receivedAt: '2026-01-01T00:00:00Z',
      keywords: { $flagged: true, '$label:work': true },
      mailboxIds: { inbox: true },
    } as any, 100);

    await useOfflineCacheStore.getState().patch('e1', { keywords: { $seen: true, $flagged: null } });

    const cached = await useOfflineCacheStore.getState().get('e1');
    expect(cached?.keywords).toEqual({ '$label:work': true, $seen: true });
    expect(cached?.mailboxIds).toEqual({ inbox: true });
  });

  it('replaces mailboxIds wholesale', async () => {
    await useOfflineCacheStore.getState().put({
      id: 'e1', receivedAt: '2026-01-01T00:00:00Z', keywords: { $seen: true }, mailboxIds: { inbox: true },
    } as any, 100);

    await useOfflineCacheStore.getState().patch('e1', { mailboxIds: { trash: true } });

    const cached = await useOfflineCacheStore.getState().get('e1');
    expect(cached?.mailboxIds).toEqual({ trash: true });
    expect(cached?.keywords).toEqual({ $seen: true });
  });
});

describe('buckets that change under a write or a read', () => {
  const OTHER = 'acc-2';
  const body = (id: string) => ({ id, receivedAt: '2026-01-01T00:00:00Z', keywords: {}, mailboxIds: { inbox: true } } as any);
  const entryKey = (account: string, id: string) => `webmail:offline-cache:entry:v2:${account}:${id}`;
  const indexKey = (account: string) => `webmail:offline-cache:index:v2:${account}`;

  beforeEach(async () => {
    await AsyncStorage.removeItem(indexKey(OTHER));
    await AsyncStorage.removeItem(entryKey(OTHER, 'e1'));
  });

  it('drops a put made for an account whose bucket is no longer loaded', async () => {
    await useOfflineCacheStore.getState().setAccount(OTHER);

    await useOfflineCacheStore.getState().put(body('e1'), 100, undefined, ACCOUNT);

    expect(useOfflineCacheStore.getState().totalCount()).toBe(0);
    expect(await AsyncStorage.getItem(entryKey(OTHER, 'e1'))).toBeNull();
    expect(await AsyncStorage.getItem(entryKey(ACCOUNT, 'e1'))).toBeNull();
  });

  it('keeps a bucket cleared while its index was still loading cleared', async () => {
    // The server check drops the cache of a replaced server while the cold
    // start is still reading its index.
    await AsyncStorage.setItem(entryKey(OTHER, 'e1'), JSON.stringify(body('e1')));
    await AsyncStorage.setItem(indexKey(OTHER), JSON.stringify({
      entries: { e1: { id: 'e1', receivedAt: '2026-01-01T00:00:00Z', size: 100, cachedAt: 1 } },
    }));

    const attaching = useOfflineCacheStore.getState().setAccount(OTHER);
    await useOfflineCacheStore.getState().clearAccount(OTHER);
    await attaching;

    expect(useOfflineCacheStore.getState().totalCount()).toBe(0);
    expect(useOfflineCacheStore.getState().hydrated).toBe(true);
    expect(await AsyncStorage.getItem(entryKey(OTHER, 'e1'))).toBeNull();
    expect(await AsyncStorage.getItem(indexKey(OTHER))).toBeNull();
  });

  it('does not index a body a put was still writing when the bucket was cleared', async () => {
    await useOfflineCacheStore.getState().setAccount(OTHER);

    const putting = useOfflineCacheStore.getState().put(body('e1'), 100);
    await useOfflineCacheStore.getState().clearAccount(OTHER);
    await putting;

    expect(useOfflineCacheStore.getState().totalCount()).toBe(0);
    expect(await useOfflineCacheStore.getState().get('e1')).toBeNull();
    expect(await AsyncStorage.getItem(indexKey(OTHER))).toBeNull();
  });

  it('leaves no body behind that a put was still writing when the account was put away', async () => {
    await useOfflineCacheStore.getState().setAccount(OTHER);

    const putting = useOfflineCacheStore.getState().put(body('e1'), 100);
    await useOfflineCacheStore.getState().setAccount(null);
    await putting;

    expect(await AsyncStorage.getItem(entryKey(OTHER, 'e1'))).toBeNull();
  });
});

describe('index writes', () => {
  const indexKey = `webmail:offline-cache:index:v2:${ACCOUNT}`;
  const body = (id: string) => ({ id, receivedAt: '2026-01-01T00:00:00Z', keywords: {}, mailboxIds: { inbox: true } } as any);

  it('writes the index once per batch of puts instead of after every message', async () => {
    const setItem = AsyncStorage.setItem as unknown as ReturnType<typeof vi.fn>;
    const write = setItem.getMockImplementation() as (key: string, value: string) => Promise<void>;
    // A device's storage takes a while to write a row.
    setItem.mockImplementation((key: string, value: string) =>
      new Promise((resolve) => setTimeout(() => resolve(write(key, value)), key === indexKey ? 5 : 0)));
    try {
      setItem.mockClear();
      for (let i = 0; i < 20; i++) await useOfflineCacheStore.getState().put(body(`e${i}`), 100);
      await vi.waitFor(async () => {
        const stored = JSON.parse((await AsyncStorage.getItem(indexKey))!);
        expect(Object.keys(stored.entries)).toHaveLength(20);
      });
      const indexWrites = setItem.mock.calls.filter(([key]) => key === indexKey).length;
      expect(indexWrites).toBeLessThan(10);
    } finally {
      setItem.mockImplementation(write);
    }
  });
});

describe('getEmailsInMailbox paging', () => {
  const msg = (i: number) => ({
    id: `m-${i}`,
    receivedAt: `2026-06-${String(i).padStart(2, '0')}T12:00:00Z`,
    keywords: {},
    mailboxIds: { inbox: true },
  } as any);

  it('skips already-loaded ids and respects ascending order', async () => {
    for (let i = 1; i <= 5; i++) {
      await useOfflineCacheStore.getState().put(msg(i), 100);
    }

    const firstDesc = await useOfflineCacheStore.getState().getEmailsInMailbox('inbox', 2);
    expect(firstDesc.map((e) => e.id)).toEqual(['m-5', 'm-4']);

    const secondDesc = await useOfflineCacheStore.getState().getEmailsInMailbox(
      'inbox',
      2,
      undefined,
      new Set(firstDesc.map((e) => e.id)),
    );
    expect(secondDesc.map((e) => e.id)).toEqual(['m-3', 'm-2']);

    const firstAsc = await useOfflineCacheStore.getState().getEmailsInMailbox(
      'inbox',
      2,
      undefined,
      undefined,
      true,
    );
    expect(firstAsc.map((e) => e.id)).toEqual(['m-1', 'm-2']);

    const secondAsc = await useOfflineCacheStore.getState().getEmailsInMailbox(
      'inbox',
      2,
      undefined,
      new Set(firstAsc.map((e) => e.id)),
      true,
    );
    expect(secondAsc.map((e) => e.id)).toEqual(['m-3', 'm-4']);
  });

  it('stops evicting across JMAP namespaces when the active login changes mid-eviction', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    await useOfflineCacheStore.getState().setAccount('acct-a');
    await useOfflineCacheStore.getState().put(msg(1), 600, undefined, 'acct-a');
    await useOfflineCacheStore.getState().put(msg(2), 600, 'team', 'acct-a');

    await useOfflineCacheStore.getState().setAccount('acct-b');
    await useOfflineCacheStore.getState().put(msg(2), 100, 'team', 'acct-b');

    await useOfflineCacheStore.getState().setAccount('acct-a');
    const removeItem = vi.mocked(AsyncStorage.removeItem);
    const origRemove = removeItem.getMockImplementation()!;
    let switched = false;
    removeItem.mockImplementation(async (key: string) => {
      const res = await origRemove(key);
      if (!switched && key.includes('acct-a')) {
        switched = true;
        await useOfflineCacheStore.getState().setAccount('acct-b');
      }
      return res;
    });
    try {
      await useOfflineCacheStore.getState().evictToFit(100);
    } finally {
      removeItem.mockImplementation(origRemove);
    }

    expect(useOfflineCacheStore.getState().activeAccountId).toBe('acct-b');
    expect(useOfflineCacheStore.getState().has('m-2', 'team')).toBe(true);
    expect(await useOfflineCacheStore.getState().get('m-2', 'team')).not.toBeNull();
  });
});
