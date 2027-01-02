import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';

const { mockClient } = vi.hoisted(() => ({
  mockClient: {
    username: null as string | null,
    serverUrl: null as string | null,
    connectedAccountId: null as string | null,
    isConnected: false,
    currentSession: null as unknown,
    onAuthFailure: vi.fn(() => () => undefined),
    onTokenRefresh: vi.fn(() => () => undefined),
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: mockClient,
  JMAPClient: class {},
  AuthenticationError: class extends Error {},
  NetworkError: class extends Error {},
}));

import {
  MAX_METADATA_ENTRY_BYTES,
  MetadataChangedError,
  MetadataPatchError,
  MetadataRefusedError,
  MetadataTooLargeError,
  MetadataUnsupportedError,
  metadataValueBytes,
} from '../../api/bulwark-metadata';
import { AuthenticationError } from '../../api/jmap-client';
import { OWN_TAGS_KEY, flushOwnTagsStorage, readOwnTagsFromDisk } from '../../lib/own-tags-storage';
import { sanitizePolicy } from '../../lib/org-policy';
import { sessionFingerprint, writeServerFingerprint } from '../../lib/server-fingerprint';
import { deleteKeywordWithUndo } from '../../lib/settings-undo';
import { dispatchStateChange } from '../../lib/state-change-bus';
import { useAccountStore, type AccountEntry } from '../account-store';
import { useAuthStore } from '../auth-store';
import { useToastStore } from '../toast-store';
import {
  DEFAULT_KEYWORDS,
  changeOwnTags,
  flushOwnTags,
  forgetMovedDeviceList,
  forgetOwnTagsForLogin,
  forgetOwnTagsServerState,
  loadOwnTags,
  moveDeviceList,
  onOwnTagsRefused,
  resetKeywordsStoreForTests,
  setOwnTagsClientProvider,
  useKeywordsStore,
  type KeywordDef,
  type OwnTagsClient,
} from '../keywords-store';
import { startOwnTagsSync } from '../own-tags-sync';
import { useNetworkStore } from '../network-store';
import { usePolicyStore } from '../policy-store';

type Entry = Record<string, unknown>;
type Namespace = { tags: Record<string, Entry>; deleted?: Record<string, number> } | null;

/** One account's Inbox metadata, behaving like Stalwart 1.0.3 to 1.4.0. */
class FakeAccount {
  namespace: Namespace = null;
  state = 1;
  offline = false;
  noWrites = false;
  advertised = true;
  beforeWrite: (() => void) | null = null;
  loseAnswer = false;
  limit = MAX_METADATA_ENTRY_BYTES;
  writes: Array<Array<{ path: string[]; value: unknown }>> = [];
  reads = 0;
  session: { username: string; accounts: Record<string, { name: string; isPersonal: boolean }> } | null = null;
  private readStates = new WeakMap<object, number>();

  constructor(readonly id: string, public serverUrl = 'https://mail.example.org') {}

  write(patches: Array<{ path: string[]; value: unknown }>): void {
    let next = structuredClone(this.namespace) as Entry | null;
    for (const { path, value } of patches) {
      if (path.length === 0) { next = value as Entry; continue; }
      let parent = next;
      for (const segment of path.slice(0, -1)) parent = (parent?.[segment] ?? null) as Entry | null;
      if (!parent) throw new MetadataPatchError('A parent of the patched value does not exist');
      if (value === null) delete parent[path.at(-1)!];
      else parent[path.at(-1)!] = value;
    }
    if (metadataValueBytes(next) > this.limit) throw new MetadataTooLargeError('exceeds the maximum');
    this.namespace = structuredClone(next) as Namespace;
    this.state += 1;
  }

  getMetadata = vi.fn(async () => {
    this.reads += 1;
    if (this.offline) return null;
    const read = this.namespace ? { tags: structuredClone(this.namespace) } : {};
    this.readStates.set(read, this.state);
    return read;
  });

  patchMetadata = vi.fn(async (
    _id: string,
    _key: string,
    patches: Array<{ path: string[]; value: unknown }>,
    options?: { since?: Record<string, unknown> },
  ) => {
    if (this.offline || this.noWrites) throw new TypeError('Failed to fetch');
    this.beforeWrite?.();
    this.beforeWrite = null;
    if (options?.since && this.readStates.get(options.since) !== this.state) throw new MetadataChangedError();
    this.writes.push(patches);
    this.write(patches);
    if (this.loseAnswer) {
      this.loseAnswer = false;
      throw new TypeError('Failed to fetch');
    }
    return { newState: `s${this.state}` };
  });

  get client(): OwnTagsClient {
    return {
      accountId: this.id,
      serverUrl: this.serverUrl,
      isConnected: true,
      session: this.session as never,
      advertisesMetadata: () => this.advertised,
      supportsMetadata: () => this.advertised,
      getMetadata: this.getMetadata,
      patchMetadata: this.patchMetadata,
    };
  }
}

const ANNA = 'anna@mail.example.org';
const BEN = 'ben@mail.example.org';
const CLIENTS: KeywordDef = { id: 'clients', label: 'Clients', color: 'teal' };
const INVOICES: KeywordDef = { id: 'invoices', label: 'Invoices', color: 'amber' };

let anna: FakeAccount;
let ben: FakeAccount;
let stopSync: () => void;
let appStateListeners: Array<(state: string) => void> = [];

const makeAccount = (id: string, username: string, serverUrl = 'https://mail.example.org', webmailUrl?: string): AccountEntry => ({
  id, serverUrl, username, displayName: username, email: username, avatarColor: '#000',
  lastLoginAt: 1, isConnected: true, hasError: false, isDefault: id === ANNA,
  ...(webmailUrl ? { webmailUrl } : {}),
});

const names = (login?: string) => useKeywordsStore.getState().ownTagsFor(login).map((tag) => tag.label);
const serverNames = (acc: FakeAccount) => Object.values(acc.namespace?.tags ?? {}).map((tag) => tag.label);
const settled = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await flushOwnTagsStorage();
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const inSeconds = (offset = 0) => Math.floor(Date.now() / 1000) + offset;

function setActive(login: string) {
  useAccountStore.setState({ activeAccountId: login });
  useAuthStore.setState({ activeAccountId: login });
  const acc = useAccountStore.getState().getAccountById(login);
  const fake = login === ANNA ? anna : ben;
  mockClient.username = acc?.username ?? null;
  mockClient.serverUrl = acc?.serverUrl ?? null;
  mockClient.connectedAccountId = fake.id;
  mockClient.isConnected = true;
}

function deviceList(tags: KeywordDef[], chosen = true) {
  useKeywordsStore.setState({
    deviceKeywords: tags,
    keywords: tags,
    chosen,
    moved: {},
    hydrated: true,
  });
  if (chosen) void AsyncStorage.setItem('webmail:keywords:v1', JSON.stringify(tags));
}

let syncRunning = false;

function beginSync() {
  if (syncRunning) return;
  syncRunning = true;
  const stop = startOwnTagsSync();
  stopSync = () => {
    syncRunning = false;
    stop();
  };
}

async function start(login = ANNA) {
  setActive(login);
  beginSync();
  await useKeywordsStore.getState().hydrate();
  await loadOwnTags(login, { force: true });
  await settled();
  moveDeviceList();
  await settled();
}

async function restartApp() {
  stopSync();
  await flushOwnTagsStorage();
  resetKeywordsStoreForTests();
  setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : id === BEN ? ben.client : null));
  beginSync();
  await settled();
}

beforeEach(async () => {
  await AsyncStorage.clear();
  resetKeywordsStoreForTests();
  appStateListeners = [];
  vi.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
    appStateListeners.push(handler as (state: string) => void);
    return { remove: () => { appStateListeners = appStateListeners.filter((h) => h !== handler); } } as never;
  });
  anna = new FakeAccount('a');
  ben = new FakeAccount('a');
  useNetworkStore.setState({ online: true, connected: true });
  usePolicyStore.setState({ byAccount: {}, configByAccount: {}, missingByAccount: {}, accountId: null, effective: null, configPending: false });
  useAccountStore.setState({
    accounts: [makeAccount(ANNA, 'anna'), makeAccount(BEN, 'ben')],
    activeAccountId: ANNA,
    defaultAccountId: ANNA,
  });
  setActive(ANNA);
  setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : id === BEN ? ben.client : null));
  syncRunning = false;
  stopSync = () => undefined;
});

afterEach(() => {
  stopSync();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('where the tags are', () => {
  it("shows the account's copy in order and leaves this device's list untouched", async () => {
    deviceList(DEFAULT_KEYWORDS, false);
    anna.namespace = {
      tags: {
        b: { label: 'Second', color: 'red', position: 2000 },
        a: { label: 'First', color: 'blue-dark', position: 1000, addedBy: 'crm' },
        z: { label: 'From webmail', color: '#a1b2c3', visibility: 'unread' },
      },
      deleted: {},
    };
    await start();
    expect(names()).toEqual(['First', 'Second', 'From webmail']);
    // Rename without touching color: preserves blue-dark and #a1b2c3 and addedBy.
    useKeywordsStore.getState().update('a', { label: 'One' });
    useKeywordsStore.getState().update('z', { label: 'Web' });
    await settled();
    expect(anna.writes).toEqual([[
      { path: ['tags', 'a', 'label'], value: 'One' },
      { path: ['tags', 'z', 'label'], value: 'Web' },
    ]]);
    expect(anna.namespace!.tags.a).toMatchObject({ label: 'One', color: 'blue-dark', addedBy: 'crm' });
    expect(anna.namespace!.tags.z).toMatchObject({ label: 'Web', color: '#a1b2c3', visibility: 'unread' });
    expect(useKeywordsStore.getState().deviceKeywords).toEqual(DEFAULT_KEYWORDS);
  });

  it('shows no tags when the person deleted all of them', async () => {
    anna.namespace = { tags: {}, deleted: {} };
    await start();
    expect(useKeywordsStore.getState().keywords).toEqual([]);
  });

  it("keeps using this device's list where the server keeps no metadata", async () => {
    anna.advertised = false;
    deviceList([CLIENTS]);
    await start();
    useKeywordsStore.getState().add(INVOICES);
    await settled();
    expect(names()).toEqual(['Clients', 'Invoices']);
    expect(useKeywordsStore.getState().deviceKeywords).toEqual([CLIENTS, INVOICES]);
    expect(anna.getMetadata).not.toHaveBeenCalled();
  });

  it('writes the whole list with the first change of an account that has none', async () => {
    deviceList(DEFAULT_KEYWORDS, false);
    await start();
    expect(anna.writes).toEqual([]);
    useKeywordsStore.getState().update('red', { label: 'Urgent' });
    expect(names()[0]).toBe('Urgent');
    await settled();
    expect(serverNames(anna)).toEqual(['Urgent', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple', 'Pink']);
    expect(anna.namespace!.deleted).toEqual({});
    expect(useKeywordsStore.getState().deviceKeywords).toEqual(DEFAULT_KEYWORDS);
  });

  it('writes a copy again that is gone from the account as a whole', async () => {
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    await start();
    anna.namespace = null;
    await restartApp();
    await start();
    expect(serverNames(anna)).toEqual(['Clients']);
  });
});

describe('several accounts', () => {
  it('each has its own, also with the same JMAP account id', async () => {
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    ben.namespace = { tags: { clients: { label: 'Billing', color: 'red' } }, deleted: {} };
    await start(ANNA);
    await start(BEN);
    useKeywordsStore.getState().add(INVOICES, BEN);
    await settled();
    expect(names(ANNA)).toEqual(['Clients']);
    expect(names(BEN)).toEqual(['Billing', 'Invoices']);
    expect(anna.writes).toEqual([]);
    expect(serverNames(ben)).toEqual(['Billing', 'Invoices']);
  });

  it('moves the device list into one account only', async () => {
    deviceList([CLIENTS]);
    await start(ANNA);
    setActive(BEN);
    await start(BEN);
    expect(serverNames(anna)).toEqual(['Clients']);
    expect(ben.namespace).toBeNull();
    expect(names(BEN)).toEqual(['Clients']);
  });

  it("a tag made for a non-metadata account doesn't end up in another account", async () => {
    deviceList([CLIENTS]);
    await start(ANNA);
    ben.advertised = false;
    setActive(BEN);
    await start(BEN);
    useKeywordsStore.getState().add(INVOICES);
    await settled();
    setActive(ANNA);
    await start(ANNA);
    expect(serverNames(anna)).toEqual(['Clients']);
    setActive(BEN);
    expect(names(BEN)).toEqual(['Clients', 'Invoices']);
  });

  it('keeps the same address on another server separate, even with the same JMAP id', async () => {
    anna.namespace = { tags: { secret: { label: 'Secret', color: 'red' } }, deleted: {} };
    await start(ANNA);
    expect(names(ANNA)).toEqual(['Secret']);

    const otherServer = new FakeAccount('a', 'https://other.example.org');
    anna = otherServer;
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === ANNA ? { ...a, serverUrl: 'https://other.example.org' } : a)),
    }));
    await start(ANNA);
    expect(names(ANNA)).toEqual(DEFAULT_KEYWORDS.map((t) => t.label));
    expect(otherServer.namespace).toBeNull();
  });

  it('starts over when the address gets another JMAP account id on the same server', async () => {
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    await start(ANNA);
    anna = new FakeAccount('b');
    await start(ANNA);
    expect(anna.namespace).toBeNull();
    expect(names(ANNA)).toEqual(DEFAULT_KEYWORDS.map((t) => t.label));
  });
});

describe('the device list moving over (rule 8)', () => {
  it('moves once when chosen and marks moved only after the server took it', async () => {
    deviceList([INVOICES, { ...CLIENTS, visibility: 'hide' }]);
    anna.noWrites = true;
    await start();
    expect(useKeywordsStore.getState().moved).toEqual({});
    anna.noWrites = false;
    await loadOwnTags(ANNA, { force: true });
    await settled();
    moveDeviceList();
    await settled();
    expect(anna.namespace!.tags).toEqual({
      invoices: { label: 'Invoices', color: 'amber', position: 1000 },
      clients: { label: 'Clients', color: 'teal', visibility: 'hide', position: 2000 },
    });
    expect(useKeywordsStore.getState().moved).toEqual({ invoices: true, clients: true });
  });

  it.each([
    ['not chosen', () => deviceList([CLIENTS], false)],
    ['the stock list', () => deviceList(DEFAULT_KEYWORDS, true)],
    ["the admin's list", () => {
      deviceList([CLIENTS], true);
      useAccountStore.setState((s) => ({
        accounts: s.accounts.map((a) => (a.id === ANNA ? { ...a, webmailUrl: 'https://web.example.org' } : a)),
      }));
      const policy = sanitizePolicy({ defaults: { emailKeywords: [CLIENTS] } })!;
      usePolicyStore.setState({
        accountId: ANNA,
        effective: policy,
        byAccount: { [ANNA]: { policy, partial: false, fetchedAt: 1, webmailUrl: 'https://web.example.org' } },
      });
    }],
  ])('stays when it is %s', async (_name, setUp) => {
    setUp();
    await start();
    expect(anna.writes).toEqual([]);
  });

  it('adds only missing ids behind the others and never brings back deleted ones', async () => {
    anna.namespace = {
      tags: { clients: { label: 'Customers', color: 'red', position: 1000 } },
      deleted: { gone: 1_767_000_000 },
    };
    deviceList([{ id: 'gone', label: 'Gone', color: 'red' }, INVOICES, CLIENTS]);
    await start();
    expect(useKeywordsStore.getState().keywords).toEqual([
      { id: 'clients', label: 'Customers', color: 'red' },
      INVOICES,
    ]);
  });

  it('keeps both devices tags when they move at the same moment (ifInState)', async () => {
    deviceList([CLIENTS]);
    anna.beforeWrite = () => anna.write([{ path: [], value: { tags: { invoices: { label: 'Invoices', color: 'amber', position: 1000 } }, deleted: {} } }]);
    await start();
    expect(serverNames(anna)).toEqual(['Invoices', 'Clients']);
    expect(names()).toEqual(['Invoices', 'Clients']);
  });

  it('folds waiting offline changes into the device list when the server turns out to keep no metadata (rule 14)', async () => {
    deviceList([CLIENTS, INVOICES, { id: 'later', label: 'Later', color: 'blue' }]);
    anna.advertised = false;
    useNetworkStore.setState({ online: false, connected: false });
    useKeywordsStore.getState().remove('clients');
    useKeywordsStore.getState().update('later', { label: 'Someday' });
    useKeywordsStore.getState().move('later', -1);
    useKeywordsStore.getState().add({ id: 'new', label: 'New', color: 'red' });
    await settled();
    useNetworkStore.setState({ online: true, connected: true });
    await loadOwnTags(ANNA, { force: true });
    await settled();
    moveDeviceList();
    await settled();
    expect(useKeywordsStore.getState().deviceKeywords.map((t) => t.label)).toEqual(['Someday', 'Invoices', 'New']);
    expect(names()).toEqual(['Someday', 'Invoices', 'New']);
    expect(await readOwnTagsFromDisk()).toEqual({});
  });
});

describe('changes, offline, lost answers and mid-request kill', () => {
  beforeEach(async () => {
    beginSync();
    await settled();
    anna.namespace = {
      tags: {
        clients: { label: 'Clients', color: 'teal', position: 1000 },
        invoices: { label: 'Invoices', color: 'amber', position: 2000 },
        later: { label: 'Later', color: 'blue', position: 3000 },
      },
      deleted: {},
    };
    await start();
  });

  it('reorder sends one position patch and leaves concurrent edits elsewhere intact', async () => {
    anna.write([{ path: ['tags', 'later', 'label'], value: 'Someday' }]);
    useKeywordsStore.getState().move('invoices', 1);
    await settled();
    expect(anna.writes).toEqual([[{ path: ['tags', 'invoices', 'position'], value: 4000 }]]);
    expect(anna.namespace!.tags.later.label).toBe('Someday');
  });

  it('a tag deleted elsewhere stays deleted when edited here (invalidPatch)', async () => {
    anna.write([{ path: ['tags', 'invoices'], value: null }]);
    useKeywordsStore.getState().update('invoices', { color: 'red' });
    useKeywordsStore.getState().update('clients', { color: 'red' });
    await settled();
    expect(serverNames(anna)).toEqual(['Clients', 'Later']);
    expect(useKeywordsStore.getState().keywords.map(({ id, color }) => [id, color])).toEqual([['clients', 'red'], ['later', 'blue']]);
  });

  it('offline: sends nothing, marks nothing tried, survives restart, and reads before sending on reconnect', async () => {
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;
    useKeywordsStore.getState().add({ id: 'new', label: 'New', color: 'red' });
    useKeywordsStore.getState().remove('later');
    await settled();
    expect(anna.patchMetadata).not.toHaveBeenCalled();
    const disk = await readOwnTagsFromDisk();
    expect(disk[ANNA][0].pending.every((c) => !c.tried)).toBe(true);

    // Another device deletes a tag with the same id using a clock 1 hour ahead.
    anna.write([{ path: ['deleted', 'new'], value: inSeconds(3600) }]);

    await restartApp();
    expect(names()).toEqual(['Clients', 'Invoices', 'New']);

    anna.offline = false;
    useNetworkStore.setState({ online: true, connected: true });
    await settled();
    expect(serverNames(anna)).toEqual(['Clients', 'Invoices', 'New']);
    expect(anna.namespace!.tags.new.made).toBeGreaterThan(inSeconds(3590));
  });

  it('app killed mid-request: tried is already on disk before the request goes out', async () => {
    let sawTriedOnDisk = false;
    anna.patchMetadata.mockImplementationOnce(async (_id, _key, patches) => {
      const disk = await readOwnTagsFromDisk();
      sawTriedOnDisk = Boolean(disk[ANNA]?.[0]?.pending?.[0]?.tried?.length);
      anna.write(patches);
      // Simulate process kill: request arrived, answer never returned.
      return new Promise<never>(() => {});
    });
    useKeywordsStore.getState().add({ id: 'fresh', label: 'Fresh', color: 'green' });
    await settled();
    expect(sawTriedOnDisk).toBe(true);

    // Elsewhere, the tag was deleted before this phone comes back up.
    anna.write([{ path: ['tags', 'fresh'], value: null }, { path: ['deleted', 'fresh'], value: inSeconds(5) }]);
    await restartApp();
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(serverNames(anna)).toEqual(['Clients', 'Invoices', 'Later']);
    expect(names()).toEqual(['Clients', 'Invoices', 'Later']);
  });

  it('lost answer where request arrived and was renamed elsewhere keeps the new name', async () => {
    anna.loseAnswer = true;
    useKeywordsStore.getState().add({ id: 'fresh', label: 'Fresh', color: 'green' });
    await settled();
    anna.write([{ path: ['tags', 'fresh', 'label'], value: 'Important' }]);
    appStateListeners.forEach((h) => h('active'));
    await settled();
    expect(anna.namespace!.tags.fresh.label).toBe('Important');
    expect((await readOwnTagsFromDisk())[ANNA][0].pending).toEqual([]);
  });

  it('lost answer on delete does not delete a tag made again later', async () => {
    anna.loseAnswer = true;
    useKeywordsStore.getState().remove('clients');
    await settled();
    anna.write([
      { path: ['tags', 'clients'], value: { label: 'New Clients', color: 'blue', position: 1000, made: inSeconds(5) } },
      { path: ['deleted', 'clients'], value: null },
    ]);
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(serverNames(anna)).toContain('New Clients');
  });

  it.each([
    ['MetadataUnsupportedError', () => new MetadataUnsupportedError()],
    ['MetadataRefusedError', () => new MetadataRefusedError('forbidden', 'no')],
  ])('unmarks tried after definite refusal (%s)', async (_name, refusal) => {
    anna.patchMetadata.mockRejectedValueOnce(refusal());
    useKeywordsStore.getState().add({ id: 'fresh', label: 'Fresh', color: 'green' });
    await settled();
    const disk = await readOwnTagsFromDisk();
    expect(disk[ANNA][0].pending[0].tried).toBeUndefined();
    anna.write([{ path: ['deleted', 'fresh'], value: inSeconds(3600) }]);
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(serverNames(anna)).toContain('Fresh');
  });

  it('keeps both deletion notes when an entry had no deleted map yet (ifInState)', async () => {
    anna.namespace = { tags: { a: { label: 'A', color: 'red' }, b: { label: 'B', color: 'red' } } };
    await loadOwnTags(ANNA, { force: true });
    await settled();
    anna.beforeWrite = () => anna.write([{ path: ['tags', 'b'], value: null }, { path: ['deleted'], value: { b: 5 } }]);
    useKeywordsStore.getState().remove('a');
    await settled();
    expect(anna.namespace).toEqual({ tags: {}, deleted: { a: expect.any(Number), b: 5 } });
  });
});

describe('a full account (rule 11)', () => {
  const told = vi.fn();
  let end: () => void;
  beforeEach(async () => {
    told.mockClear();
    end = onOwnTagsRefused(told);
    anna.namespace = { tags: { a: { label: 'A', color: 'red', position: 1000 }, b: { label: 'B', color: 'blue', position: 2000 } }, deleted: {} };
    await start();
  });
  afterEach(() => end());

  it('refuses an 8 KB overflow before sending and notifies once', async () => {
    const many: KeywordDef[] = Array.from({ length: 200 }, (_, i) => ({ id: `tag-number-${i}`, label: `Tag number ${i}`, color: 'blue' }));
    expect(changeOwnTags((tags) => [...tags, ...many])).toBe(false);
    expect(told).toHaveBeenCalledWith(ANNA);
    expect(anna.writes).toEqual([]);
  });

  it('stops retrying on server refusal until room is made and notifies once across restarts', async () => {
    anna.limit = metadataValueBytes(anna.namespace);
    useKeywordsStore.getState().add(CLIENTS);
    await settled();
    expect(anna.patchMetadata).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledTimes(1);

    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(anna.patchMetadata).toHaveBeenCalledTimes(1);

    await restartApp();
    end = onOwnTagsRefused(told);
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(anna.patchMetadata).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledTimes(1);

    anna.limit = MAX_METADATA_ENTRY_BYTES;
    useKeywordsStore.getState().remove('a');
    await settled();
    expect(serverNames(anna)).toEqual(['B', 'Clients']);
  });

  it('still sends a delete without its note when the entry is full', async () => {
    anna.namespace = { tags: { a: { label: 'A' }, b: { label: 'B' } } };
    await loadOwnTags(ANNA, { force: true });
    await settled();
    anna.limit = metadataValueBytes(anna.namespace);
    useKeywordsStore.getState().remove('a');
    await settled();
    expect(anna.namespace).toEqual({ tags: { b: { label: 'B' } } });
    expect(told).not.toHaveBeenCalled();
  });

  it('keeps the old tag when a rename (delete + add) has no room for the new tag', async () => {
    anna.limit = metadataValueBytes(anna.namespace) + 20;
    changeOwnTags((tags) => tags.map((t) => (t.id === 'a' ? { ...t, id: 'a-much-longer-id', label: 'A much longer display name' } : t)));
    useKeywordsStore.getState().update('b', { color: 'green' });
    await settled();
    expect(anna.namespace!.tags).toMatchObject({ a: { label: 'A' }, b: { color: 'green' } });
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('offers a held tag once per shrink of Inbox metadata, then stays quiet until it fits', async () => {
    let sibling: { pad: string } | null = { pad: 'x'.repeat(1000) };
    anna.getMetadata.mockImplementation(async () => ({
      ...(anna.namespace ? { tags: structuredClone(anna.namespace) } : {}),
      ...(sibling ? { pad: sibling } : {}),
    }));
    await loadOwnTags(ANNA, { force: true });
    await settled();
    anna.limit = metadataValueBytes(anna.namespace);
    useKeywordsStore.getState().add(CLIENTS);
    await settled();
    expect(anna.patchMetadata).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledTimes(1);
    expect(anna.namespace!.tags.clients).toBeUndefined();

    // Less in the mailbox, and still not enough: one try, then quiet (no loop).
    sibling = { pad: 'x'.repeat(900) };
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(anna.patchMetadata).toHaveBeenCalledTimes(2);
    expect(told).toHaveBeenCalledTimes(1);

    // Same size again: stays quiet.
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(anna.patchMetadata).toHaveBeenCalledTimes(2);

    // Enough room now: saves without restarting, still told only once.
    sibling = null;
    anna.limit = MAX_METADATA_ENTRY_BYTES;
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(anna.patchMetadata).toHaveBeenCalledTimes(3);
    expect(serverNames(anna)).toEqual(['A', 'B', 'Clients']);
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('does not loop when a sibling shrinks while the tags entry itself is at the 8 KB limit', async () => {
    let sibling: { pad: string } | null = { pad: 'x'.repeat(500) };
    anna.getMetadata.mockImplementation(async () => ({
      ...(anna.namespace ? { tags: structuredClone(anna.namespace) } : {}),
      ...(sibling ? { pad: sibling } : {}),
    }));
    await loadOwnTags(ANNA, { force: true });
    await settled();

    // Go offline and add a tag; meanwhile the server's tags entry fills near 8 KB.
    useNetworkStore.setState({ online: false });
    useKeywordsStore.getState().add(CLIENTS);
    await settled();
    let i = 0;
    while (metadataValueBytes(anna.namespace) < MAX_METADATA_ENTRY_BYTES - 30) {
      anna.namespace!.tags[`t${i}`] = { label: `Tag ${i} ${'z'.repeat(80)}`, color: 'red', position: (i + 10) * 1000 };
      i++;
    }
    useNetworkStore.setState({ online: true });
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(told).toHaveBeenCalledTimes(1);
    expect(anna.patchMetadata).not.toHaveBeenCalled();

    // Sibling shrinks slightly while tags entry is still at the 8 KB limit: must settle cleanly without looping.
    sibling = { pad: 'x'.repeat(400) };
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(anna.patchMetadata).not.toHaveBeenCalled();
    expect(told).toHaveBeenCalledTimes(1);
  });
});

describe('admin policy per login (rule 9)', () => {
  it('shows admin list and reads/writes nothing when customKeywordsEnabled is false or emailKeywords is locked', async () => {
    const policy = sanitizePolicy({
      features: { customKeywordsEnabled: false },
      defaults: { emailKeywords: [INVOICES] },
    })!;
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === ANNA ? { ...a, webmailUrl: 'https://web.example.org' } : a)),
    }));
    usePolicyStore.setState({
      accountId: ANNA,
      effective: policy,
      byAccount: { [ANNA]: { policy, partial: false, fetchedAt: 1, webmailUrl: 'https://web.example.org' } },
    });
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    beginSync();
    await start();
    expect(useKeywordsStore.getState().keywords).toEqual([INVOICES]);
    expect(useKeywordsStore.getState().add(CLIENTS)).toBe(false);
    expect(anna.getMetadata).not.toHaveBeenCalled();
    expect(anna.writes).toEqual([]);

    // Also when emailKeywords is locked even if customKeywordsEnabled is true.
    const locked = sanitizePolicy({
      restrictions: { emailKeywords: { locked: true } },
      defaults: { emailKeywords: [INVOICES] },
    })!;
    usePolicyStore.setState({
      accountId: ANNA,
      effective: locked,
      byAccount: { [ANNA]: { policy: locked, partial: false, fetchedAt: 2, webmailUrl: 'https://web.example.org' } },
    });
    await start();
    expect(useKeywordsStore.getState().add(CLIENTS)).toBe(false);
    expect(anna.getMetadata).not.toHaveBeenCalled();
  });

  it('holds changes made before policy settles and drops them if own tags turn out to be off', async () => {
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === ANNA ? { ...a, webmailUrl: 'https://web.example.org' } : a)),
    }));
    // Policy not fetched yet -> unsettled.
    usePolicyStore.setState({ byAccount: {}, missingByAccount: {}, accountId: ANNA, effective: null });
    beginSync();
    await settled();
    useKeywordsStore.getState().add(CLIENTS);
    await settled();
    expect(names()).toContain('Clients');
    expect(anna.getMetadata).not.toHaveBeenCalled();

    // Policy arrives with customKeywordsEnabled: false.
    const policy = sanitizePolicy({
      features: { customKeywordsEnabled: false },
      defaults: { emailKeywords: [INVOICES] },
    })!;
    usePolicyStore.setState({
      accountId: ANNA,
      effective: policy,
      byAccount: { [ANNA]: { policy, partial: false, fetchedAt: 1, webmailUrl: 'https://web.example.org' } },
    });
    await settled();
    expect(names()).toEqual(['Invoices']);
    expect(await readOwnTagsFromDisk()).toEqual({});
    expect(anna.writes).toEqual([]);
  });

  it('waits for session when policy has group scopes', async () => {
    const scoped = sanitizePolicy({
      scopes: [{ id: 'g', match: { groups: ['team@example.org'] }, policy: { features: { customKeywordsEnabled: false }, defaults: { emailKeywords: [INVOICES] } } }],
    })!;
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === ANNA ? { ...a, webmailUrl: 'https://web.example.org' } : a)),
    }));
    mockClient.currentSession = null;
    usePolicyStore.setState({
      accountId: ANNA,
      effective: null,
      byAccount: { [ANNA]: { policy: scoped, partial: false, fetchedAt: 1, webmailUrl: 'https://web.example.org' } },
    });
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    beginSync();
    await start();
    expect(anna.getMetadata).not.toHaveBeenCalled();
  });

  it('applies policy per login independently', async () => {
    const corpPolicy = sanitizePolicy({
      features: { customKeywordsEnabled: false },
      defaults: { emailKeywords: [INVOICES] },
    })!;
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === BEN ? { ...a, webmailUrl: 'https://corp.example.org' } : a)),
    }));
    usePolicyStore.setState({
      byAccount: { [BEN]: { policy: corpPolicy, partial: false, fetchedAt: 1, webmailUrl: 'https://corp.example.org' } },
    });
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    ben.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    await start(ANNA);
    await start(BEN);
    expect(names(ANNA)).toEqual(['Clients']);
    expect(names(BEN)).toEqual(['Invoices']);
    expect(ben.getMetadata).not.toHaveBeenCalled();
    expect(useKeywordsStore.getState().add(CLIENTS, BEN)).toBe(false);
  });
});

describe('sign-out and server replacement (rule 10)', () => {
  it('forgets what the server has on sign-out, keeps unsent only when keepUnsent is true', async () => {
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    await start();
    expect(await AsyncStorage.getItem(OWN_TAGS_KEY)).toContain('Clients');

    // Explicit sign-out: drops everything for that login.
    await forgetOwnTagsForLogin(ANNA, { keepUnsent: false });
    expect(await AsyncStorage.getItem(OWN_TAGS_KEY)).toBeNull();

    // Session-limit sign-out with keepUnsent: drops server copy, keeps unsent for next sign-in.
    await start();
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;
    useKeywordsStore.getState().add(INVOICES);
    await settled();
    await forgetOwnTagsForLogin(ANNA, { keepUnsent: true });
    const raw = await AsyncStorage.getItem(OWN_TAGS_KEY);
    expect(raw).not.toContain('Clients');
    expect(raw).toContain('Invoices');

    anna.offline = false;
    useNetworkStore.setState({ online: true, connected: true });
    await start();
    expect(serverNames(anna)).toEqual(['Clients', 'Invoices']);
  });

  it('resets the device list on full sign-out only when all of it moved into an account', async () => {
    deviceList([CLIENTS]);
    await start();
    expect(useKeywordsStore.getState().moved).toEqual({ clients: true });
    await forgetMovedDeviceList();
    expect(useKeywordsStore.getState().deviceKeywords).toEqual(DEFAULT_KEYWORDS);
    expect(useKeywordsStore.getState().chosen).toBe(false);

    // Non-metadata account: list stayed on device, so full sign-out leaves it alone.
    anna.advertised = false;
    deviceList([INVOICES]);
    await start();
    await forgetMovedDeviceList();
    expect(useKeywordsStore.getState().deviceKeywords).toEqual([INVOICES]);
  });

  it('drops old server own-tag state on server replacement', async () => {
    anna.namespace = { tags: { clients: { label: 'Clients', color: 'teal' } }, deleted: {} };
    await start();
    await forgetOwnTagsServerState(ANNA, 'a');
    expect(await AsyncStorage.getItem(OWN_TAGS_KEY)).toBeNull();
  });
});

describe('Mailbox push throttling and own-state skip', () => {
  it('skips the push of our own write and reads at most once a minute on bursts of incoming mail', async () => {
    beginSync();
    await settled();
    anna.namespace = { tags: { a: { label: 'A', color: 'red', position: 1000 } }, deleted: {} };
    await start();
    vi.useFakeTimers();

    // Own write returns newState 's2' -> push with 's2' must not trigger a read.
    const readsBeforeWrite = anna.reads;
    useKeywordsStore.getState().add(CLIENTS);
    await vi.advanceTimersByTimeAsync(10);
    await flushOwnTagsStorage();
    dispatchStateChange({ '@type': 'StateChange', changed: { a: { Mailbox: `s${anna.state}` } } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(anna.reads).toBe(readsBeforeWrite);

    // 30 mails arriving 2s apart trigger only 1 read within the minute.
    for (let i = 0; i < 30; i++) {
      dispatchStateChange({ '@type': 'StateChange', changed: { a: { Mailbox: `m${i}` } } });
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(anna.reads - readsBeforeWrite).toBe(1);

    // After the quiet window, a lone change from another device shows after 5s.
    await vi.advanceTimersByTimeAsync(120_000);
    anna.write([{ path: ['tags', 'b'], value: { label: 'B', color: 'blue', position: 3000 } }]);
    dispatchStateChange({ '@type': 'StateChange', changed: { a: { Mailbox: 'remote-edit' } } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(names()).toEqual(['A', 'Clients', 'B']);
  });
});

describe('hydration barrier and cached-session gate', () => {
  it('writes nothing before the first disk read while handling a tag change, a login forget, and a server answer in flight', async () => {
    anna.namespace = {
      tags: {
        a: { label: 'A', color: 'red', position: 1000 },
        b: { label: 'B', color: 'blue', position: 2000 },
      },
      deleted: {},
    };
    ben.namespace = { tags: { x: { label: 'BenTag', color: 'green', position: 1000 } }, deleted: {} };
    await start(ANNA);
    await loadOwnTags(BEN, { force: true, openSide: true });
    await settled();

    // Make an offline change on ANNA so disk holds pending CLIENTS + cached BEN.
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;
    useKeywordsStore.getState().add(CLIENTS);
    await settled();

    // Simulate cold restart with a slow disk read on OWN_TAGS_KEY.
    stopSync();
    await flushOwnTagsStorage();
    resetKeywordsStoreForTests();
    setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : id === BEN ? ben.client : null));
    useNetworkStore.setState({ online: true, connected: true });
    anna.offline = false;
    const savedOnDisk = await AsyncStorage.getItem(OWN_TAGS_KEY);
    expect(savedOnDisk).toContain('Clients');
    expect(savedOnDisk).toContain('BenTag');

    let releaseDiskRead!: (value: string | null) => void;
    const diskReadBlocked = new Promise<string | null>((resolve) => { releaseDiskRead = resolve; });
    const origGetImpl = vi.mocked(AsyncStorage.getItem).getMockImplementation();
    let blockedFirst = false;
    const getSpy = vi.spyOn(AsyncStorage, 'getItem').mockImplementation((key) => {
      if (key === OWN_TAGS_KEY && !blockedFirst) {
        blockedFirst = true;
        return diskReadBlocked;
      }
      return origGetImpl ? origGetImpl(key) : Promise.resolve(null);
    });
    const setSpy = vi.spyOn(AsyncStorage, 'setItem');
    const removeSpy = vi.spyOn(AsyncStorage, 'removeItem');
    setSpy.mockClear();
    removeSpy.mockClear();
    const readsBefore = anna.reads;

    try {
      // 1. Start sync (kicks off hydrate) AND trigger goOn + loadOwnTags while disk read is still in flight.
      beginSync();
      useAuthStore.setState({ session: { username: 'anna@example.org', accounts: {} } as never });
      const loadPromise = loadOwnTags(ANNA, { force: true });

      // 2. Person adds a tag while disk read is still in flight: shows at once, no disk write yet.
      expect(useKeywordsStore.getState().add(INVOICES)).toBe(true);
      expect(names(ANNA)).toContain('Invoices');

      // 3. Forget BEN while disk read is still in flight: queued behind disk read, no disk write yet.
      const forgetBen = forgetOwnTagsForLogin(BEN, { keepUnsent: false });

      for (let i = 0; i < 15; i++) await Promise.resolve();
      // Proof: ZERO writes to OWN_TAGS_KEY and ZERO server reads before the first disk read completes.
      expect(setSpy.mock.calls.filter(([k]) => k === OWN_TAGS_KEY)).toHaveLength(0);
      expect(removeSpy.mock.calls.filter(([k]) => k === OWN_TAGS_KEY)).toHaveLength(0);
      expect(anna.reads).toBe(readsBefore);

      // Now let the first disk read finish.
      releaseDiskRead(savedOnDisk);
      await Promise.all([loadPromise, forgetBen]);
      await settled();

      // Both disk's pending CLIENTS and the pre-hydration INVOICES are joined and synced to the server.
      expect(serverNames(anna)).toEqual(['A', 'B', 'Clients', 'Invoices']);
      expect(names(ANNA)).toEqual(['A', 'B', 'Clients', 'Invoices']);
      // BEN was forgotten from both memory and disk.
      expect(useKeywordsStore.getState().ownEntries[BEN]).toBeUndefined();
      const onDiskAfter = await readOwnTagsFromDisk();
      expect(onDiskAfter[BEN]).toBeUndefined();
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it('tells a change apart from one of the start before, also when the clock says the same', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_798_850_000_000);
    anna.namespace = { tags: { a: { label: 'A', color: 'red', position: 1000 } }, deleted: {} };
    await start(ANNA);
    useKeywordsStore.getState().add(CLIENTS);
    await settled();
    stopSync();
    await flushOwnTagsStorage();
    resetKeywordsStoreForTests();
    setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : null));
    beginSync();
    // Before the disk is read: what it has of the start before joins this one.
    useKeywordsStore.getState().add(INVOICES);
    await settled();
    expect(serverNames(anna)).toEqual(['A', 'Clients', 'Invoices']);
    expect(names(ANNA)).toEqual(['A', 'Clients', 'Invoices']);
  });

  it('applies cold-start forgetOwnTagsServerState before hydrate so old tags never upload to a replaced server', async () => {
    anna.namespace = { tags: { old: { label: 'OldTag', color: 'red', position: 1000 } }, deleted: {} };
    await start(ANNA);

    // Cold start on a replaced server (fresh empty metadata, same JMAP id 'a').
    stopSync();
    await flushOwnTagsStorage();
    resetKeywordsStoreForTests();
    anna.namespace = null;
    setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : null));

    // Called during restoreSession() BEFORE hydrate() or startOwnTagsSync().
    await forgetOwnTagsServerState(ANNA, 'a');
    expect(await readOwnTagsFromDisk()).toEqual({});

    beginSync();
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(anna.namespace).toBeNull();
    expect(anna.writes).toHaveLength(0);
  });

  it('applies cold-start forgetOwnTagsForLogin before hydrate (both keepUnsent true and false)', async () => {
    anna.namespace = { tags: { a: { label: 'A', color: 'red', position: 1000 } }, deleted: {} };
    await start(ANNA);
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;
    useKeywordsStore.getState().add(CLIENTS);
    await settled();

    // Cold start session expiry (keepUnsent: true) before hydrate.
    stopSync();
    await flushOwnTagsStorage();
    resetKeywordsStoreForTests();
    await forgetOwnTagsForLogin(ANNA, { keepUnsent: true });
    const kept = await readOwnTagsFromDisk();
    expect(kept[ANNA]).toHaveLength(1);
    expect(kept[ANNA][0].stored).toBeNull();
    expect(kept[ANNA][0].pending.some((c) => c.id === 'clients')).toBe(true);

    // Cold start eviction (keepUnsent: false) before hydrate drops everything on disk.
    resetKeywordsStoreForTests();
    await forgetOwnTagsForLogin(ANNA, { keepUnsent: false });
    expect(await readOwnTagsFromDisk()).toEqual({});
  });

  it('shows kept tags on a cached session but neither syncs nor moves the device list until the server is confirmed', async () => {
    anna.namespace = { tags: { a: { label: 'A', color: 'red', position: 1000 } }, deleted: {} };
    await start(ANNA);
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;
    useKeywordsStore.getState().add(CLIENTS);
    await settled();

    // Also place a custom device list on disk.
    await AsyncStorage.setItem('webmail:keywords:v1', JSON.stringify([INVOICES]));

    // Cold start from cached session: isAuthenticated is true, session is null.
    stopSync();
    await flushOwnTagsStorage();
    resetKeywordsStoreForTests();
    setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : null));
    useNetworkStore.setState({ online: true, connected: true });
    anna.offline = false;
    const readsBefore = anna.reads;
    const writesBefore = anna.writes.length;

    useAuthStore.setState({ isAuthenticated: true, activeAccountId: ANNA, session: null });
    beginSync();
    await settled();
    moveDeviceList();
    await settled();

    // Kept tags (including offline CLIENTS) show right away, but ZERO server traffic and no device-list move.
    expect(names(ANNA)).toEqual(['A', 'Clients']);
    expect(anna.reads).toBe(readsBefore);
    expect(anna.writes.length).toBe(writesBefore);

    // Server confirms the session: sync and device-list move proceed automatically.
    useAuthStore.setState({ session: { username: 'anna@example.org', accounts: {} } as never });
    await settled();
    expect(anna.reads).toBeGreaterThan(readsBefore);
    expect(serverNames(anna)).toEqual(['A', 'Clients', 'Invoices']);
  });
});

describe('delete Undo and explicit colour pick', () => {
  it('Undo of a deleted tag restores its raw entry (exact colour, addedBy, unknown fields, place) over the deletion note', async () => {
    anna.namespace = {
      tags: {
        a: { label: 'A', color: 'red', position: 1000, made: 10 },
        vip: {
          label: 'VIP',
          color: '#a1b2c3',
          visibility: 'unread',
          addedBy: 'crm',
          extraFlag: 'keep',
          position: 2000,
          made: 20,
        },
        c: { label: 'C', color: 'blue-dark', position: 3000, made: 30 },
      },
      deleted: {},
    };
    useToastStore.getState().clearToasts();
    await start(ANNA);

    deleteKeywordWithUndo('vip', (_k, fb) => fb ?? '');
    await settled();
    expect(anna.namespace!.tags.vip).toBeUndefined();
    const deletedAt = anna.namespace!.deleted!.vip;
    expect(deletedAt).toBeGreaterThan(20);

    const toasts = useToastStore.getState().toasts;
    toasts[toasts.length - 1].action!.onPress();
    await settled();

    expect(anna.namespace!.tags.vip).toEqual({
      label: 'VIP',
      color: '#a1b2c3',
      visibility: 'unread',
      addedBy: 'crm',
      extraFlag: 'keep',
      position: 2000,
      made: deletedAt + 1,
    });
    expect(anna.namespace!.deleted?.vip).toBeUndefined();
    expect(names(ANNA)).toEqual(['A', 'VIP', 'C']);
  });

  it('writes an explicitly picked base colour over a webmail shade or hex colour, but leaves untouched colours alone', async () => {
    anna.namespace = {
      tags: {
        shade: { label: 'Shade', color: 'blue-dark', position: 1000 },
        hex: { label: 'Hex', color: '#a1b2c3', addedBy: 'crm', position: 2000 },
      },
      deleted: {},
    };
    await start(ANNA);

    // Rename without picking a colour leaves both shades and hex colours untouched.
    useKeywordsStore.getState().update('shade', { label: 'Shade 2' }, ANNA, { colorPicked: false });
    useKeywordsStore.getState().update('hex', { label: 'Hex 2' }, ANNA, { colorPicked: false });
    await settled();
    expect(anna.namespace!.tags.shade).toMatchObject({ label: 'Shade 2', color: 'blue-dark' });
    expect(anna.namespace!.tags.hex).toMatchObject({ label: 'Hex 2', color: '#a1b2c3', addedBy: 'crm' });

    // Explicitly picking the base colour `blue` or `gray` writes it on purpose.
    useKeywordsStore.getState().update('shade', { label: 'Shade 2', color: 'blue' }, ANNA, { colorPicked: true });
    useKeywordsStore.getState().update('hex', { label: 'Hex 2', color: 'gray' }, ANNA, { colorPicked: true });
    await settled();
    expect(anna.namespace!.tags.shade).toMatchObject({ label: 'Shade 2', color: 'blue' });
    expect(anna.namespace!.tags.hex).toMatchObject({ label: 'Hex 2', color: 'gray', addedBy: 'crm' });
  });
});

describe('secondary login policy and side-client retries', () => {
  it('settles a secondary login group-scoped org policy via its side client session while another login is active', async () => {
    const groupPolicy = sanitizePolicy({
      scopes: [
        {
          id: 'locked-team',
          match: { groups: ['locked-team@example.org'] },
          policy: {
            features: { customKeywordsEnabled: false },
            defaults: { emailKeywords: [INVOICES] },
          },
        },
      ],
    })!;
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === BEN ? { ...a, webmailUrl: 'https://web.example.org' } : a)),
    }));
    usePolicyStore.setState({
      byAccount: { [BEN]: { policy: groupPolicy, partial: false, fetchedAt: 1, webmailUrl: 'https://web.example.org' } },
    });

    // ANNA is active (singleton serves ANNA). BEN has an unsent tag and is NOT in locked-team.
    await start(ANNA);
    ben.namespace = { tags: { x: { label: 'X', color: 'red', position: 1000 } }, deleted: {} };
    ben.session = {
      username: 'ben@example.org',
      accounts: {
        b: { name: 'ben@example.org', isPersonal: true },
        g1: { name: 'other-team@example.org', isPersonal: false },
      },
    };
    await writeServerFingerprint(BEN, sessionFingerprint(ben.session as never), 'b');
    useKeywordsStore.getState().add(CLIENTS, BEN);
    await flushOwnTags(BEN, { openSide: true });
    await settled();
    expect(serverNames(ben)).toEqual(['X', 'Clients']);

    // Now if BEN IS in locked-team, a pending change on BEN is dropped instead of written.
    await forgetOwnTagsForLogin(BEN, { keepUnsent: false });
    ben.session = {
      username: 'ben@example.org',
      accounts: {
        b: { name: 'ben@example.org', isPersonal: true },
        g1: { name: 'locked-team@example.org', isPersonal: false },
      },
    };
    await writeServerFingerprint(BEN, sessionFingerprint(ben.session as never), 'b');
    const writesBefore = ben.writes.length;
    useKeywordsStore.getState().add(INVOICES, BEN);
    await loadOwnTags(BEN, { force: true, openSide: true });
    await settled();
    expect(ben.writes.length).toBe(writesBefore);
    expect(useKeywordsStore.getState().ownEntries[BEN]?.pending ?? []).toHaveLength(0);
  });

  it('handles transient side-client errors without unhandled rejection and schedules a retry', async () => {
    await start(ANNA);
    ben.namespace = { tags: { x: { label: 'X', color: 'red', position: 1000 } }, deleted: {} };
    let failSide = true;
    setOwnTagsClientProvider(async (id, opts) => {
      if (id === ANNA) return anna.client;
      if (id === BEN) {
        if (!opts?.openSide) return null;
        if (failSide) throw new Error('503 Service Unavailable');
        return ben.client;
      }
      return null;
    });

    vi.useFakeTimers();
    useKeywordsStore.getState().add(CLIENTS, BEN);
    // Must not reject on transient 5xx from side client.
    await expect(loadOwnTags(BEN, { force: true, openSide: true })).resolves.toBeUndefined();
    expect(serverNames(ben)).toEqual(['X']);

    // Once side client recovers, the scheduled retry uploads BEN's tag automatically.
    failSide = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await settled();
    expect(serverNames(ben)).toEqual(['X', 'Clients']);
  });

  it('opens at most one side client per round and stops retrying after AuthenticationError until sign-in again', async () => {
    await start(ANNA);
    ben.namespace = { tags: { x: { label: 'X', color: 'red', position: 1000 } }, deleted: {} };
    let refuse = true;
    const benCalls = vi.fn(async () => {
      if (refuse) throw new AuthenticationError('401 Unauthorized');
      return ben.client;
    });
    setOwnTagsClientProvider(async (id, opts) => {
      if (id === ANNA) return anna.client;
      if (id === BEN && opts?.openSide) return benCalls();
      return null;
    });

    useKeywordsStore.getState().add(CLIENTS, BEN);
    await settled();
    // Foreground resume triggers goOn({ force: true, openSide: true }): only ONE side open attempt.
    for (const fn of appStateListeners) fn('active');
    await settled();
    expect(benCalls).toHaveBeenCalledTimes(1);

    // Subsequent foreground resumes and online transitions must not repeat 401s.
    for (const fn of appStateListeners) fn('background');
    for (const fn of appStateListeners) fn('active');
    useNetworkStore.setState({ online: false, connected: false });
    useNetworkStore.setState({ online: true, connected: true });
    await settled();
    expect(benCalls).toHaveBeenCalledTimes(1);

    // Signing in again (lastLoginAt updated on BEN) clears the refusal and syncs BEN's tag.
    refuse = false;
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === BEN ? { ...a, lastLoginAt: 2 } : a)),
    }));
    await settled();
    expect(benCalls).toHaveBeenCalledTimes(2);
    expect(serverNames(ben)).toEqual(['X', 'Clients']);
  });

  it('never settles waiting disk changes against stock tags when pre-hydration edits happen after keepUnsent sign-out', async () => {
    anna.namespace = { tags: { a: { label: 'A', color: 'red', position: 1000 } }, deleted: { blue: 50 } };
    await start(ANNA);

    // Offline: user recreates 'blue' as "Sky", then session expires (keepUnsent: true -> stored becomes null).
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;
    useKeywordsStore.getState().add({ id: 'blue', label: 'Sky', color: 'blue' });
    await settled();
    await forgetOwnTagsForLogin(ANNA, { keepUnsent: true });

    // Cold start with slow disk read; user adds CLIENTS before hydrate finishes.
    stopSync();
    await flushOwnTagsStorage();
    resetKeywordsStoreForTests();
    setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : null));
    const savedOnDisk = await AsyncStorage.getItem(OWN_TAGS_KEY);
    let releaseRead!: (v: string | null) => void;
    const blocked = new Promise<string | null>((r) => { releaseRead = r; });
    const origGetImpl = vi.mocked(AsyncStorage.getItem).getMockImplementation();
    let intercepted = false;
    const getSpy = vi.spyOn(AsyncStorage, 'getItem').mockImplementation((key) => {
      if (key === OWN_TAGS_KEY && !intercepted) {
        intercepted = true;
        return blocked;
      }
      return origGetImpl ? origGetImpl(key) : Promise.resolve(null);
    });
    try {
      beginSync();
      useKeywordsStore.getState().add(CLIENTS);
      releaseRead(savedOnDisk);
      await settled();
    } finally {
      getSpy.mockRestore();
    }

    // Back online: both "Sky" (blue) and "Clients" settle against the server's real list and upload.
    useNetworkStore.setState({ online: true, connected: true });
    anna.offline = false;
    await loadOwnTags(ANNA, { force: true });
    await settled();
    expect(serverNames(anna)).toEqual(['A', 'Sky', 'Clients']);
  });

  it('Undo of a deleted tag after sign-out does nothing and leaves the device list untouched', async () => {
    anna.namespace = {
      tags: { vip: { label: 'Board M&A', color: '#a1b2c3', position: 1000, made: 10 } },
      deleted: {},
    };
    useToastStore.getState().clearToasts();
    await start(ANNA);

    deleteKeywordWithUndo('vip', (_k, fb) => fb ?? '');
    const undo = useToastStore.getState().toasts.at(-1)!.action!;

    // Sign ANNA out before tapping Undo.
    useAccountStore.setState({ accounts: [makeAccount(BEN, 'ben@example.org')], activeAccountId: null });
    useAuthStore.setState({ activeAccountId: null, session: null });
    await forgetOwnTagsForLogin(ANNA, { keepUnsent: false });

    undo.onPress();
    await settled();
    expect(useKeywordsStore.getState().deviceKeywords).toEqual(DEFAULT_KEYWORDS);
    expect(useKeywordsStore.getState().chosen).toBe(false);
  });

  it('persists pre-hydration changes before hydrated turns true so synchronous subscribers cannot be overwritten', async () => {
    anna.namespace = { tags: { a: { label: 'A', color: 'red', position: 1000 } }, deleted: {} };
    await start(ANNA);
    stopSync();
    await flushOwnTagsStorage();
    resetKeywordsStoreForTests();
    setOwnTagsClientProvider(async (id) => (id === ANNA ? anna.client : null));
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;

    const savedOnDisk = await AsyncStorage.getItem(OWN_TAGS_KEY);
    let releaseRead!: (v: string | null) => void;
    const blocked = new Promise<string | null>((r) => { releaseRead = r; });
    const origGetImpl = vi.mocked(AsyncStorage.getItem).getMockImplementation();
    let intercepted = false;
    const getSpy = vi.spyOn(AsyncStorage, 'getItem').mockImplementation((key) => {
      if (key === OWN_TAGS_KEY && !intercepted) {
        intercepted = true;
        return blocked;
      }
      return origGetImpl ? origGetImpl(key) : Promise.resolve(null);
    });
    const unsub = useKeywordsStore.subscribe((state, prev) => {
      if (!prev.hydrated && state.hydrated) {
        useKeywordsStore.getState().add(INVOICES);
      }
    });
    try {
      const p = useKeywordsStore.getState().hydrate();
      useKeywordsStore.getState().add(CLIENTS);
      releaseRead(savedOnDisk);
      await p;
      await flushOwnTagsStorage();
    } finally {
      unsub();
      getSpy.mockRestore();
    }

    const onDisk = await readOwnTagsFromDisk();
    const pendingIds = onDisk[ANNA]?.[0]?.pending.map((c) => c.id) ?? [];
    expect(pendingIds).toEqual(['clients', 'invoices']);
  });

  it('checks the server fingerprint for an inactive login before sending anything on a side client', async () => {
    await start(ANNA);
    ben.namespace = { tags: { x: { label: 'X', color: 'red', position: 1000 } }, deleted: {} };
    const oldSession = {
      apiUrl: 'https://old.example.org/jmap',
      username: 'ben@example.org',
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'b' },
      capabilities: { 'urn:ietf:params:jmap:core': {}, 'urn:ietf:params:jmap:metadata': {} },
      accounts: { b: { name: 'ben@example.org', isPersonal: true, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } } },
    };
    const replacedSession = {
      ...oldSession,
      apiUrl: 'https://replaced.example.org/jmap',
    };
    await writeServerFingerprint(BEN, sessionFingerprint(oldSession as never), 'b');
    ben.session = replacedSession as never;

    useKeywordsStore.getState().add(CLIENTS, BEN);
    const readsBefore = ben.reads;
    const writesBefore = ben.writes.length;
    await loadOwnTags(BEN, { force: true, openSide: true });
    await flushOwnTags(BEN, { openSide: true });
    await settled();

    // Replaced server fingerprint mismatch: zero reads and zero writes sent to BEN's server.
    expect(ben.reads).toBe(readsBefore);
    expect(ben.writes.length).toBe(writesBefore);

    // Once the recorded fingerprint matches, syncing BEN proceeds normally.
    await writeServerFingerprint(BEN, sessionFingerprint(replacedSession as never), 'b');
    await loadOwnTags(BEN, { force: true, openSide: true });
    await settled();
    expect(serverNames(ben)).toEqual(['X', 'Clients']);
  });

  it('shows a change made before the first connection in a headless widget', async () => {
    // Offline before any server connection: ANNA has no jmapAccountId yet (accountId === '').
    useNetworkStore.setState({ online: false, connected: false });
    anna.offline = true;
    await useKeywordsStore.getState().hydrate();
    useKeywordsStore.getState().add(CLIENTS, ANNA);
    await settled();

    // Simulate a headless widget process with empty account store and fresh keywords store.
    resetKeywordsStoreForTests();
    useAccountStore.setState({ accounts: [], activeAccountId: null });
    await useKeywordsStore.getState().hydrate();

    expect(
      useKeywordsStore.getState().ownTagsFor(ANNA, 'https://mail.example.org').map((t) => t.label),
    ).toContain('Clients');

    // Also when disk holds both a connected record and a pre-connect pending edit on the same server.
    const existing = JSON.parse((await AsyncStorage.getItem(OWN_TAGS_KEY))!) as Record<string, Array<Record<string, unknown>>>;
    const preConnect = existing[ANNA][0];
    await AsyncStorage.setItem(OWN_TAGS_KEY, JSON.stringify({
      [ANNA]: [
        {
          server: 'https://mail.example.org',
          accountId: 'a',
          stored: { entries: { work: { label: 'Work', color: 'blue', position: 1000 } }, extra: { deleted: {} }, patchable: true },
          knownAt: 100,
          pending: [],
          done: [],
          told: [],
        },
        preConnect,
      ],
    }));
    resetKeywordsStoreForTests();
    useAccountStore.setState({ accounts: [], activeAccountId: null });
    await useKeywordsStore.getState().hydrate();

    expect(
      useKeywordsStore.getState().ownTagsFor(ANNA, 'https://mail.example.org').map((t) => t.label),
    ).toEqual(['Work', 'Clients']);
  });
});
