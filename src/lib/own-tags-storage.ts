// The last known tags of each login's own account, kept on the device under
// the login's id, server and JMAP account id: the names are right on the first
// frame and without a connection, and changes the server hasn't taken yet
// survive closing the app at any moment (including mid-request, since `tried`
// is flushed to storage before the request goes out).
//
// Only the app process writes here: widgets, background notifications and
// device sync are read-only for tags, so single-writer serialized persistence
// is enough.

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { SharedTagChange, StoredSharedTags } from './shared-tags';

export const OWN_TAGS_KEY = 'webmail:account-tags:v1';

/** The account a record belongs to: the same address on another server or under another JMAP id is another account. */
export interface OwnTagsOwner {
  /** Empty for changes made before the login was connected. */
  accountId: string;
  /** Normalized mail server URL. */
  server: string;
}

export interface OwnTagsRecord extends OwnTagsOwner {
  stored: StoredSharedTags | null;
  /** When `stored` was read or written, or given up (null then), in milliseconds; 0 while nothing is known. */
  knownAt: number;
  /** `stored` as a whole isn't on the server yet. */
  unsaved?: boolean;
  pending: SharedTagChange[];
  /** Keys of changes that are over, and of requests that were refused. */
  done: string[];
  /** What the server had no room for: tried again when this differs or metadata shrank. */
  held?: { print: string; bytes: number };
  /** Refusals the person has heard of. */
  told: string[];
}

const MAX_KEYS = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isText) : []);

/** Canonical form of a mail server URL for comparing owners across sessions. */
export function normalizeServerUrl(url: string | null | undefined): string {
  return (url ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

function readRecord(value: unknown): OwnTagsRecord[] {
  if (!isRecord(value) || !isText(value.accountId) || !isText(value.server)) return [];
  const { stored, held } = value;
  return [{
    accountId: value.accountId,
    server: value.server,
    stored: isRecord(stored) && isRecord(stored.entries) && isRecord(stored.extra)
      ? stored as unknown as StoredSharedTags
      : null,
    knownAt: typeof value.knownAt === 'number' ? value.knownAt : 0,
    ...(value.unsaved === true ? { unsaved: true } : {}),
    pending: (Array.isArray(value.pending) ? value.pending : []).filter(
      (change) => isRecord(change) && isText(change.id) && isText(change.key),
    ) as SharedTagChange[],
    done: texts(value.done),
    ...(isRecord(held) && isText(held.print) && typeof held.bytes === 'number'
      ? { held: { print: held.print, bytes: held.bytes } }
      : {}),
    told: texts(value.told),
  }];
}

/** Undefined, and so left out, when nothing in it can be read. */
function readRecords(value: unknown): OwnTagsRecord[] | undefined {
  const records = Array.isArray(value) ? value.flatMap(readRecord) : [];
  return records.length > 0 ? records : undefined;
}

function parseAll(raw: string | null): Record<string, OwnTagsRecord[]> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, OwnTagsRecord[]> = {};
    for (const [login, value] of Object.entries(parsed)) {
      const records = readRecords(value);
      if (records) out[login] = records;
    }
    return out;
  } catch {
    return {};
  }
}

let cache: Record<string, OwnTagsRecord[]> = {};
let loadPromise: Promise<Record<string, OwnTagsRecord[]>> | null = null;
let hydrated = false;
let pendingPreHydrationOps = 0;
let storageEpoch = 0;
let writeQueue: Promise<void> = Promise.resolve();

/** Whether a kept record goes into the one of `owner`: its own, and what was made before the account was known. */
export const belongsTo = (record: OwnTagsOwner, owner: OwnTagsOwner): boolean =>
  record.server === owner.server && (record.accountId === owner.accountId || record.accountId === '');

const saysSomething = (record: OwnTagsRecord): boolean => !!record.stored || record.pending.length > 0;

/** What of a record isn't on the server: all that stays when unsent changes are kept across sign-out. */
export const onlyUnsent = (record: OwnTagsRecord): OwnTagsRecord =>
  (record.unsaved ? record : { ...record, stored: null, knownAt: 0 });

/** The keys of all lists once, the oldest left out when they are many. */
export const latestKeys = (...lists: string[][]): string[] => [...new Set(lists.flat())].sort().slice(-MAX_KEYS);

/** Read straight from AsyncStorage without mutating the in-memory cache (for widgets). */
export async function readOwnTagsFromDisk(): Promise<Record<string, OwnTagsRecord[]>> {
  try {
    return parseAll(await AsyncStorage.getItem(OWN_TAGS_KEY));
  } catch {
    return {};
  }
}

/**
 * Hydrate the in-memory mirror from AsyncStorage once. Every reader and writer
 * shares this promise so no write can ever overtake the first disk read.
 */
export function hydrateOwnTagsStorage(): Promise<Record<string, OwnTagsRecord[]>> {
  if (hydrated) return Promise.resolve(cache);
  if (!loadPromise) {
    const epoch = storageEpoch;
    loadPromise = readOwnTagsFromDisk().then((fromDisk) => {
      if (epoch !== storageEpoch) return cache;
      cache = fromDisk;
      hydrated = true;
      return cache;
    });
  }
  return loadPromise;
}

/** Whether the first disk read has finished and no pre-hydration storage ops are waiting. */
export function isOwnTagsStorageReady(): boolean {
  return hydrated && pendingPreHydrationOps === 0;
}

/** The records by login currently held in memory. */
export function readOwnTags(): Record<string, OwnTagsRecord[]> {
  return cache;
}

function persistSnapshot(serialized: string | null): Promise<void> {
  const epoch = storageEpoch;
  writeQueue = writeQueue
    .then(async () => {
      if (epoch !== storageEpoch) return;
      if (serialized === null) await AsyncStorage.removeItem(OWN_TAGS_KEY);
      else await AsyncStorage.setItem(OWN_TAGS_KEY, serialized);
    })
    .catch((err) => {
      console.warn('[own-tags-storage] persist failed', err);
    });
  return writeQueue;
}

function serializeCache(): string | null {
  return Object.keys(cache).length > 0 ? JSON.stringify(cache) : null;
}

function applyRecords(loginId: string, records: OwnTagsRecord[]): boolean {
  const kept = records.filter(saysSomething);
  const current = cache[loginId] ?? [];
  if (JSON.stringify(current) === JSON.stringify(kept)) return false;
  if (kept.length > 0) cache = { ...cache, [loginId]: kept };
  else {
    const { [loginId]: _gone, ...rest } = cache;
    void _gone;
    cache = rest;
  }
  return true;
}

/**
 * Runs a cache mutation and persists the resulting snapshot. Before the first
 * disk read completes, every mutation waits in FIFO order behind
 * `hydrateOwnTagsStorage()` so nothing writes to disk before reading it and
 * cold-start forgets take effect on what was read.
 */
function queueMutation(mutate: () => boolean): Promise<void> {
  if (hydrated && pendingPreHydrationOps === 0) {
    if (!mutate()) return writeQueue;
    return persistSnapshot(serializeCache());
  }
  const epoch = storageEpoch;
  pendingPreHydrationOps++;
  writeQueue = writeQueue
    .then(() => hydrateOwnTagsStorage())
    .then(async () => {
      if (epoch !== storageEpoch) return;
      let changed = false;
      try {
        changed = mutate();
      } finally {
        pendingPreHydrationOps--;
      }
      if (!changed || epoch !== storageEpoch) return;
      const serialized = serializeCache();
      if (serialized === null) await AsyncStorage.removeItem(OWN_TAGS_KEY);
      else await AsyncStorage.setItem(OWN_TAGS_KEY, serialized);
    })
    .catch((err) => {
      console.warn('[own-tags-storage] persist failed', err);
    });
  return writeQueue;
}

/** Puts a record in the place of the ones belonging to the same owner; resolves once flushed to storage. */
export function writeOwnTags(loginId: string, record: OwnTagsRecord): Promise<void> {
  return queueMutation(() => {
    const others = (cache[loginId] ?? []).filter((kept) => !belongsTo(kept, record));
    return applyRecords(loginId, [...others, record]);
  });
}

/**
 * Takes a login's records out of storage. With `keepUnsent`, what the server
 * hasn't got stays for the login's next sign-in and what it has goes.
 */
export function forgetOwnTags(loginId: string, { keepUnsent = false } = {}): Promise<void> {
  return queueMutation(() => {
    const records = keepUnsent ? (cache[loginId] ?? []).map(onlyUnsent) : [];
    return applyRecords(loginId, records);
  });
}

/**
 * Applies a transform to a login's records after hydration and persists it
 * (used when a pre-hydration change is followed by a keepUnsent sign-out).
 */
export function updateOwnTagsAfterHydration(
  loginId: string,
  transform: (existing: OwnTagsRecord[]) => OwnTagsRecord[],
): Promise<void> {
  return queueMutation(() => applyRecords(loginId, transform(cache[loginId] ?? [])));
}

/** Drops records of a replaced server for `loginId`. */
export function forgetOwnTagsForServer(loginId: string, accountId?: string | null): Promise<void> {
  return queueMutation(() => {
    const current = cache[loginId] ?? [];
    if (current.length === 0) return false;
    if (!accountId) return applyRecords(loginId, []);
    return applyRecords(loginId, current.filter((r) => r.accountId !== accountId && r.accountId !== ''));
  });
}

/** Wait for all queued storage writes (including any chained during the wait) to settle. */
export async function flushOwnTagsStorage(): Promise<void> {
  while (true) {
    const current = writeQueue;
    await current;
    if (writeQueue === current) return;
  }
}

/** Test hook: clear in-memory mirror and reset hydration state. */
export function resetOwnTagsStorageForTests(): void {
  storageEpoch++;
  cache = {};
  loadPromise = null;
  hydrated = false;
  pendingPreHydrationOps = 0;
  writeQueue = Promise.resolve();
}
