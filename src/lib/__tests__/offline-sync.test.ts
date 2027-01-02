import { describe, it, expect, vi, beforeEach } from 'vitest';

// The offline sync reads through the JMAP client and writes into the cache's
// loaded bucket. An account switch moves the cache first and the client after
// it, so a sync running across one must stop instead of filing one account's
// mail under the other.

const { client } = vi.hoisted(() => ({
  client: {
    // The local account (username@host) the client serves.
    served: 'usera@mail.example.org' as string | null,
    fetchGate: Promise.resolve() as Promise<unknown>,
    maxObjectsInGet: 500,
    bodyChars: 0,
    shared: [] as Array<{ id: string }>,
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    get isConnected() { return client.served !== null; },
    get username() { return client.served ? client.served.split('@')[0] : null; },
    get serverUrl() { return client.served ? 'https://mail.example.org' : null; },
    getSharedMailAccounts: () => client.shared,
    getMaxObjectsInGet: () => client.maxObjectsInGet,
  },
}));

const queryEmailsByFilter = vi.fn(async (..._args: unknown[]) => ['m1', 'm2']);
const getFullEmails = vi.fn(async (ids: string[]) => {
  await client.fetchGate;
  // m1 is the newest message, m2 the one before it, and so on.
  return ids.map((id) => ({
    id,
    receivedAt: new Date(Date.UTC(2026, 8, 30) - Number(id.slice(1)) * 3600_000).toISOString(),
    mailboxIds: { a: true },
    keywords: {},
    preview: 'x'.repeat(client.bodyChars),
  }));
});
const serverFlags = new Map<string, { keywords: Record<string, boolean>; mailboxIds: Record<string, boolean> }>();
const getEmailFlags = vi.fn(async (ids: string[]) => ({
  list: ids.map((id) => ({ id, ...(serverFlags.get(id) ?? { keywords: {}, mailboxIds: { a: true } }) })),
  notFound: [] as string[],
}));
vi.mock('../../api/email', () => ({
  queryEmailsByFilter: (...args: unknown[]) => queryEmailsByFilter(...args),
  getFullEmails: (ids: string[]) => getFullEmails(ids),
  getEmailFlags: (ids: string[]) => getEmailFlags(ids),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { runOfflineSync } from '../offline-sync';
import { useOfflineCacheStore } from '../../stores/offline-cache-store';

const A = 'usera@mail.example.org';
const B = 'userb@mail.example.org';
const entryKeys = async (account: string) =>
  ((await AsyncStorage.getAllKeys()) as string[]).filter((k) => k.startsWith(`webmail:offline-cache:entry:v2:${account}:`));

beforeEach(async () => {
  vi.clearAllMocks();
  serverFlags.clear();
  await AsyncStorage.clear();
  client.served = A;
  client.fetchGate = Promise.resolve();
  client.maxObjectsInGet = 500;
  client.bodyChars = 0;
  client.shared = [];
  await useOfflineCacheStore.getState().setAccount(null);
  await useOfflineCacheStore.getState().setAccount(A);
});

describe('runOfflineSync', () => {
  it('caches the bodies of the account it runs for', async () => {
    await runOfflineSync({ days: 30 });

    expect(useOfflineCacheStore.getState().totalCount()).toBe(2);
    expect(await entryKeys(A)).toHaveLength(2);
    expect(useOfflineCacheStore.getState().sync.phase).toBe('done');
  });

  it('stops without writing anywhere when the account is switched while bodies download', async () => {
    let open!: () => void;
    client.fetchGate = new Promise<void>((resolve) => { open = resolve; });

    const syncing = runOfflineSync({ days: 30 });
    await vi.waitFor(() => expect(getFullEmails).toHaveBeenCalled());
    // switchAccount: the stores move to B, then loadAccount() gets B's session.
    await useOfflineCacheStore.getState().setAccount(B);
    client.served = B;
    open();
    await syncing;

    expect(await entryKeys(A)).toEqual([]);
    expect(await entryKeys(B)).toEqual([]);
    expect(useOfflineCacheStore.getState().totalCount()).toBe(0);
    // B's progress is B's own: nothing from A's run shows up there.
    expect(useOfflineCacheStore.getState().sync.phase).toBe('idle');
  });

  it('runs a sync asked for while another one is under way, once that one has stopped', async () => {
    let open!: () => void;
    client.fetchGate = new Promise<void>((resolve) => { open = resolve; });

    const first = runOfflineSync({ days: 30 });
    await vi.waitFor(() => expect(getFullEmails).toHaveBeenCalled());
    // The window changes in Settings while the first sync downloads.
    queryEmailsByFilter.mockResolvedValueOnce(['m1', 'm2', 'm3']);
    const second = runOfflineSync({ days: 7 });
    open();
    await Promise.all([first, second]);

    expect(queryEmailsByFilter).toHaveBeenCalledTimes(2);
    expect(useOfflineCacheStore.getState().totalCount()).toBe(3);
    expect(useOfflineCacheStore.getState().sync.phase).toBe('done');
  });

  it('stops between flag patches if another login with the same ids is loaded', async () => {
    const { patch, setAccount } = useOfflineCacheStore.getState();
    await setAccount(B);
    client.served = B;
    await runOfflineSync({ days: 30 });
    await setAccount(A);
    client.served = A;
    await runOfflineSync({ days: 30 });
    serverFlags.set('m2', { keywords: { $seen: true }, mailboxIds: { moved: true } });
    useOfflineCacheStore.setState({
      patch: async (...args) => {
        await patch(...args);
        if (args[0] === 'm1') await setAccount(B);
      },
    });
    try {
      await runOfflineSync({ days: 30 });
      expect(useOfflineCacheStore.getState().activeAccountId).toBe(B);
      expect(await useOfflineCacheStore.getState().get('m2')).toMatchObject({ keywords: {}, mailboxIds: { a: true } });
    } finally {
      useOfflineCacheStore.setState({ patch });
    }
  });

  it('brings the keywords and folders of mail cached earlier up to date', async () => {
    await runOfflineSync({ days: 30 });
    // Read and moved to another folder on another device since.
    serverFlags.set('m1', { keywords: { $seen: true }, mailboxIds: { b: true } });

    await runOfflineSync({ days: 30 });

    expect(getFullEmails).toHaveBeenCalledTimes(1);
    const m1 = await useOfflineCacheStore.getState().get('m1');
    expect(m1?.keywords).toEqual({ $seen: true });
    expect(m1?.mailboxIds).toEqual({ b: true });
    const m2 = await useOfflineCacheStore.getState().get('m2');
    expect(m2?.mailboxIds).toEqual({ a: true });
  });

  it('stops downloading once older mail would only be evicted again for the size cap', async () => {
    // Two 400 KB messages fit into 1 MB; one per request.
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    queryEmailsByFilter.mockResolvedValueOnce(ids).mockResolvedValueOnce(ids);
    client.maxObjectsInGet = 1;
    client.bodyChars = 400 * 1024;

    await runOfflineSync({ days: 30, maxMB: 1 });
    expect(Object.keys(useOfflineCacheStore.getState().index.entries).sort()).toEqual(['m1', 'm2']);
    expect(useOfflineCacheStore.getState().sync.phase).toBe('done');

    getFullEmails.mockClear();
    await runOfflineSync({ days: 30, maxMB: 1 });
    expect(getFullEmails.mock.calls.flat(2).length).toBeLessThanOrEqual(1);
    expect(Object.keys(useOfflineCacheStore.getState().index.entries).sort()).toEqual(['m1', 'm2']);
  });

  it('keeps the copies of a shared account that could not answer, and drops them once it is not shared any more', async () => {
    client.shared = [{ id: 'g' }];
    await runOfflineSync({ days: 30 });
    expect(useOfflineCacheStore.getState().totalCount()).toBe(4);

    queryEmailsByFilter.mockResolvedValueOnce(['m1', 'm2']).mockRejectedValueOnce(new Error('Too many requests'));
    await runOfflineSync({ days: 30 });
    expect(useOfflineCacheStore.getState().totalCount()).toBe(4);

    client.shared = [];
    await runOfflineSync({ days: 30 });
    expect(useOfflineCacheStore.getState().totalCount()).toBe(2);
  });

  it('does not start while the client still serves the account being left', async () => {
    await useOfflineCacheStore.getState().setAccount(B);

    await runOfflineSync({ days: 30 });

    expect(queryEmailsByFilter).not.toHaveBeenCalled();
    expect(await entryKeys(B)).toEqual([]);
  });
});
