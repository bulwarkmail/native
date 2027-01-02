// Persists each login's last known own tags and unsent changes under
// `(loginId, server, accountId)` so tag names render immediately offline and
// unsent changes (including `tried` marks) survive closing the app at any moment.

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { SharedTagChange, StoredSharedTags } from './shared-tags';

export const OWN_TAGS_KEY = 'webmail:account-tags:v1';

export interface OwnTagsOwner {
  /** Empty for changes made before the login was connected. */
  accountId: string;
  /** Normalized mail server URL. */
  server: string;
}

export interface OwnTagsRecord extends OwnTagsOwner {
  stored: StoredSharedTags | null;
  /** When `stored` was read or written, or given up (null then), in ms; 0 while unknown. */
  knownAt: number;
  /** `stored` as a whole isn't on the server yet. */
  unsaved?: boolean;
  pending: SharedTagChange[];
  /** Keys of finished changes and refused requests. */
  done: string[];
  /** What the server had no room for: tried again when this differs or metadata shrank. */
  held?: { print: string; bytes: number };
  /** Refusals the user has already been notified about. */
  told: string[];
}

const MAX_KEYS = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isText) : []);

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

function parseAll(raw: string | null): Record<string, OwnTagsRecord[]> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, OwnTagsRecord[]> = {};
    for (const [login, value] of Object.entries(parsed)) {
      const records = Array.isArray(value) ? value.flatMap(readRecord) : [];
      if (records.length > 0) out[login] = records;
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

/** Whether a kept record belongs to `owner` (exact account id or pre-connect empty id). */
export const belongsTo = (record: OwnTagsOwner, owner: OwnTagsOwner): boolean =>
  record.server === owner.server && (record.accountId === owner.accountId || record.accountId === '');

const saysSomething = (record: OwnTagsRecord): boolean => !!record.stored || record.pending.length > 0;

/** Strips server-known state while keeping unsent changes across sign-out. */
export const onlyUnsent = (record: OwnTagsRecord): OwnTagsRecord =>
  (record.unsaved ? record : { ...record, stored: null, knownAt: 0 });

export const latestKeys = (...lists: string[][]): string[] => [...new Set(lists.flat())].sort().slice(-MAX_KEYS);

/** Reads straight from AsyncStorage without mutating the in-memory cache (for widgets). */
export async function readOwnTagsFromDisk(): Promise<Record<string, OwnTagsRecord[]>> {
  try {
    return parseAll(await AsyncStorage.getItem(OWN_TAGS_KEY));
  } catch {
    return {};
  }
}

/** Hydrates the in-memory mirror from AsyncStorage once; every writer waits behind this. */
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

export function readOwnTags(): Record<string, OwnTagsRecord[]> {
  return cache;
}

async function writeSerialized(serialized: string | null): Promise<void> {
  if (serialized === null) await AsyncStorage.removeItem(OWN_TAGS_KEY);
  else await AsyncStorage.setItem(OWN_TAGS_KEY, serialized);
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
 * Serializes cache mutations and disk writes. Before the first disk read
 * completes, mutations queue behind `hydrateOwnTagsStorage()` so nothing
 * writes to disk before reading it and cold-start forgets apply to what was read.
 */
function queueMutation(mutate: () => boolean): Promise<void> {
  const epoch = storageEpoch;
  if (hydrated && pendingPreHydrationOps === 0) {
    if (!mutate()) return writeQueue;
    const serialized = serializeCache();
    writeQueue = writeQueue
      .then(async () => {
        if (epoch !== storageEpoch) return;
        await writeSerialized(serialized);
      })
      .catch((err) => {
        console.warn('[own-tags-storage] persist failed', err);
      });
    return writeQueue;
  }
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
      await writeSerialized(serializeCache());
    })
    .catch((err) => {
      console.warn('[own-tags-storage] persist failed', err);
    });
  return writeQueue;
}

export function writeOwnTags(loginId: string, record: OwnTagsRecord): Promise<void> {
  return queueMutation(() => {
    const others = (cache[loginId] ?? []).filter((kept) => !belongsTo(kept, record));
    return applyRecords(loginId, [...others, record]);
  });
}

export function forgetOwnTags(loginId: string, { keepUnsent = false } = {}): Promise<void> {
  return queueMutation(() => {
    const records = keepUnsent ? (cache[loginId] ?? []).map(onlyUnsent) : [];
    return applyRecords(loginId, records);
  });
}

export function updateOwnTagsAfterHydration(
  loginId: string,
  transform: (existing: OwnTagsRecord[]) => OwnTagsRecord[],
): Promise<void> {
  return queueMutation(() => applyRecords(loginId, transform(cache[loginId] ?? [])));
}

export function forgetOwnTagsForServer(loginId: string, accountId?: string | null): Promise<void> {
  return queueMutation(() => {
    const current = cache[loginId] ?? [];
    if (current.length === 0) return false;
    if (!accountId) return applyRecords(loginId, []);
    return applyRecords(loginId, current.filter((r) => r.accountId !== accountId && r.accountId !== ''));
  });
}

export async function flushOwnTagsStorage(): Promise<void> {
  while (true) {
    const current = writeQueue;
    await current;
    if (writeQueue === current) return;
  }
}

export function resetOwnTagsStorageForTests(): void {
  storageEpoch++;
  cache = {};
  loadPromise = null;
  hydrated = false;
  pendingPreHydrationOps = 0;
  writeQueue = Promise.resolve();
}
