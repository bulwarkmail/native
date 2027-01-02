// Persistent cache for full email bodies (and optional attachment blobs)
// powering offline mail viewing. Bodies are JSON-serialised and kept in
// AsyncStorage; attachment blobs go to expo-file-system under
// `Paths.document/offline-attachments/`. The store also exposes the live
// progress state the OfflineCacheBanner reads from.
//
// Storage is keyed by the email-store's `activeAccountId` so logged-in
// accounts don't leak cached bodies into each other. The store loads one
// account's bucket at a time (the active one); switching accounts via
// setAccount() persists the current bucket then hydrates the new one.

import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Email } from '../api/types';
import { applyKeywordPatch, type KeywordPatch } from '../lib/keyword-patch';

const INDEX_KEY_PREFIX = 'webmail:offline-cache:index:v2:';
// Each account's own window and total (webmail per-account caps, 92ca06c84).
const CHOICES_KEY = 'webmail:offline-cache:choices:v1';
const ENTRY_KEY_PREFIX = 'webmail:offline-cache:entry:v2:';

/**
 * Total offline mail kept across all accounts on the device, in MB. Leaves
 * room below Android's 1,024 MB AsyncStorage database cap for SQLite overhead
 * and the app's other stores while keeping 10 accounts at the 50 MB default
 * (or one account at the 500 MB maximum choice) unchanged.
 */
export const OFFLINE_CACHE_DEVICE_MAX_MB = 500;

function indexKey(accountId: string): string {
  return `${INDEX_KEY_PREFIX}${accountId}`;
}

function entryKey(accountId: string, emailId: string): string {
  return `${ENTRY_KEY_PREFIX}${accountId}:${emailId}`;
}

// Index/entry key of a message. JMAP ids are only unique per account, so a
// message from a shared (group) account is namespaced by its owning JMAP
// account id; the user's own mail keeps the bare id (backwards compatible).
export function cacheKey(emailId: string, jmapAccountId?: string): string {
  return jmapAccountId ? `${jmapAccountId}:${emailId}` : emailId;
}

export interface OfflineCacheIndexEntry {
  id: string;
  receivedAt: string;
  size: number;          // approx bytes of cached payload
  cachedAt: number;
  /** Owning JMAP account for a shared/group message; unset for own mail. */
  jmapAccountId?: string;
}

interface CacheIndex {
  entries: Record<string, OfflineCacheIndexEntry>;
}

export type SyncPhase = 'idle' | 'scanning' | 'fetching' | 'done' | 'error' | 'cancelled';

export interface SyncState {
  phase: SyncPhase;
  total: number;       // total emails the sync expects to process
  completed: number;   // emails processed (skipped or fetched)
  fetched: number;     // emails actually downloaded (not already cached)
  bytes: number;       // bytes downloaded this run
  message?: string;    // human-readable status (errors etc.)
  startedAt?: number;
  finishedAt?: number;
}

/**
 * What the user chose for one account; a missing value falls back to the
 * device-wide setting (lib/offline-scope.ts).
 */
export interface OfflineChoice {
  /** Days of mail kept. */
  days?: number;
  /** The account's total, in MB. */
  maxMB?: number;
}

const IDLE: SyncState = { phase: 'idle', total: 0, completed: 0, fetched: 0, bytes: 0 };
const EMPTY_INDEX: CacheIndex = { entries: {} };

interface OfflineCacheState {
  // Currently-loaded bucket. null = no account active (no reads/writes).
  activeAccountId: string | null;
  index: CacheIndex;
  hydrated: boolean;
  sync: SyncState;
  // Allows the sync orchestrator to abort mid-run when the user disables the
  // setting or kicks off a fresh sync. Stored on the singleton because
  // AbortControllers need to survive across the function boundary.
  abortRequested: boolean;
  /** Each account's own window and total, by local account id. */
  choices: Record<string, OfflineChoice>;
  choicesHydrated: boolean;
  hydrateChoices: () => Promise<void>;
  /** Change an account's choice; undefined values go back to the device-wide setting. */
  setChoice: (accountId: string, patch: OfflineChoice) => void;
  /** Forget an account's choice (signed out). */
  forgetChoice: (accountId: string) => void;

  // Point the store at the given account, hydrating its bucket from
  // AsyncStorage. Pass null to detach (no reads/writes will hit storage).
  setAccount: (accountId: string | null) => Promise<void>;
  hydrate: () => Promise<void>;
  has: (id: string, jmapAccountId?: string) => boolean;
  get: (id: string, jmapAccountId?: string) => Promise<Email | null>;
  /**
   * Cache a body in the loaded bucket. `forAccountId` names the account the
   * caller read it for; the put is dropped when another bucket is loaded by
   * then (an account switch during a sync). Returns false when AsyncStorage
   * refused the write (e.g. storage full).
   */
  put: (email: Email, approxBytes: number, jmapAccountId?: string, forAccountId?: string) => Promise<boolean>;
  // Apply a change to a cached email (no-op when not cached). Used to keep the
  // cached body consistent with an optimistic/queued mutation so a re-open
  // while offline reflects the new keywords / mailboxIds. `keywords` is a
  // patch (only the keywords it names change); `allKeywords` and `mailboxIds`
  // replace the map (the server's copy, read by the sync). Unchanged copies
  // are not written again.
  patch: (
    id: string,
    changes: { keywords?: KeywordPatch; allKeywords?: Record<string, boolean>; mailboxIds?: Record<string, boolean> },
    jmapAccountId?: string,
  ) => Promise<void>;
  remove: (ids: string[], jmapAccountId?: string) => Promise<void>;
  // Evict oldest-received entries until the cache fits within maxBytes. Keeps
  // the persisted cache from growing without bound on a noisy account.
  evictToFit: (maxBytes: number) => Promise<void>;
  // Evict oldest-received entries across all accounts (inactive accounts
  // first) until the combined offline cache fits within maxTotalBytes.
  evictDeviceToFit: (maxTotalBytes: number) => Promise<void>;
  clearAll: () => Promise<void>;
  // Drop every cached body of `accountId`, whether or not its bucket is the
  // loaded one: bodies are keyed by message id, and a different server can
  // hand the same ids to other messages (see lib/server-change).
  clearAccount: (accountId: string) => Promise<void>;

  // Returns cached emails whose `mailboxIds` include the given mailbox,
  // sorted by `receivedAt` (descending by default, or ascending when
  // `ascending` is true). Used by selectMailbox and offline paging.
  // Loads each entry from AsyncStorage; the index doesn't carry the mailbox set.
  getEmailsInMailbox: (
    mailboxId: string,
    limit?: number,
    jmapAccountId?: string,
    skip?: ReadonlySet<string>,
    ascending?: boolean,
  ) => Promise<Email[]>;

  totalSize: () => number;
  totalCount: () => number;

  setSyncState: (next: Partial<SyncState>) => void;
  resetSync: () => void;
  requestAbort: () => void;
  consumeAbort: () => boolean;
}

// The index is one row holding every entry, so a sync writing it after each
// message rewrote a blob of up to a few hundred KB thousands of times. One
// write per account is under way at a time; the index changed meanwhile is
// written once after it, the newest version only.
interface IndexWrite {
  next: CacheIndex | null;
  done: Promise<void>;
}
const indexWrites = new Map<string, IndexWrite>();

function persistIndex(accountId: string, index: CacheIndex): void {
  const underWay = indexWrites.get(accountId);
  if (underWay) {
    underWay.next = index;
    return;
  }
  const write: IndexWrite = { next: index, done: Promise.resolve() };
  write.done = (async () => {
    while (write.next) {
      const current = write.next;
      write.next = null;
      try {
        await AsyncStorage.setItem(indexKey(accountId), JSON.stringify(current));
      } catch (err) {
        console.warn('[offline-cache] persist index failed', err);
      }
    }
    indexWrites.delete(accountId);
  })();
  indexWrites.set(accountId, write);
}

/** Wait for the index writes of an account under way, and drop the queued one. */
async function settleIndexWrites(accountId: string): Promise<void> {
  const write = indexWrites.get(accountId);
  if (!write) return;
  write.next = null;
  await write.done;
}

async function loadIndex(accountId: string): Promise<CacheIndex> {
  try {
    const raw = await AsyncStorage.getItem(indexKey(accountId));
    if (raw) {
      const parsed = JSON.parse(raw) as CacheIndex;
      if (parsed && typeof parsed === 'object' && parsed.entries) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[offline-cache] hydrate failed', err);
  }
  return { entries: {} };
}

function sameSet(a: Record<string, boolean> | undefined, b: Record<string, boolean> | undefined): boolean {
  const ak = Object.keys(a ?? {}).filter((k) => a![k]);
  const bk = Object.keys(b ?? {}).filter((k) => b![k]);
  return ak.length === bk.length && ak.every((k) => !!b?.[k]);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 100_000 ? value : undefined;
}

function sanitizeChoices(raw: Record<string, unknown>): Record<string, OfflineChoice> {
  const out: Record<string, OfflineChoice> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || id === '__proto__') continue;
    const v = value as Record<string, unknown>;
    const choice: OfflineChoice = {};
    const days = positiveInt(v.days);
    const maxMB = positiveInt(v.maxMB);
    if (days) choice.days = days;
    if (maxMB) choice.maxMB = maxMB;
    out[id] = choice;
  }
  return out;
}

function persistChoices(choices: Record<string, OfflineChoice>): void {
  void AsyncStorage.setItem(CHOICES_KEY, JSON.stringify(choices)).catch((err) => {
    console.warn('[offline-cache] persist choices failed', err);
  });
}

// Bumped whenever another bucket is loaded or the loaded one is cleared: an
// index read or a write still under way from before must not bring old
// entries into what is loaded now.
let bucketEpoch = 0;

export const useOfflineCacheStore = create<OfflineCacheState>((set, get) => ({
  activeAccountId: null,
  index: { entries: {} },
  hydrated: false,
  sync: { ...IDLE },
  abortRequested: false,
  choices: {},
  choicesHydrated: false,

  hydrateChoices: async () => {
    if (get().choicesHydrated) return;
    let stored: Record<string, OfflineChoice> = {};
    try {
      const raw = await AsyncStorage.getItem(CHOICES_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = sanitizeChoices(parsed);
    } catch (err) {
      console.warn('[offline-cache] choices hydrate failed', err);
    }
    // Choices made before the stored ones were read win.
    set({ choices: { ...stored, ...get().choices }, choicesHydrated: true });
  },

  setChoice: (accountId, patch) => {
    const next: OfflineChoice = { ...get().choices[accountId], ...patch };
    for (const key of Object.keys(next) as Array<keyof OfflineChoice>) if (next[key] === undefined) delete next[key];
    const choices = { ...get().choices, [accountId]: next };
    set({ choices });
    persistChoices(choices);
  },

  forgetChoice: (accountId) => {
    if (!(accountId in get().choices)) return;
    const choices = { ...get().choices };
    delete choices[accountId];
    set({ choices });
    persistChoices(choices);
  },

  setAccount: async (accountId) => {
    const state = get();
    if (state.activeAccountId === accountId) {
      // Same account — make sure we've hydrated.
      if (!state.hydrated) await get().hydrate();
      return;
    }
    // Drop any in-flight sync state from the previous account; the abort flag
    // makes runOfflineSync stop on its next chunk boundary.
    const epoch = ++bucketEpoch;
    set({
      activeAccountId: accountId,
      index: { ...EMPTY_INDEX },
      hydrated: false,
      sync: { ...IDLE },
      abortRequested: true,
    });
    if (accountId) {
      const index = await loadIndex(accountId);
      // Re-check in case another setAccount call, or a clearAccount(), raced
      // past us.
      if (epoch !== bucketEpoch || get().activeAccountId !== accountId) return;
      set({ index, hydrated: true, abortRequested: false });
    } else {
      set({ hydrated: true, abortRequested: false });
    }
  },

  hydrate: async () => {
    const state = get();
    if (state.hydrated) return;
    const accountId = state.activeAccountId;
    if (!accountId) {
      // No active account yet — mark hydrated so callers that block on this
      // (selectMailbox cache-seed path) don't spin. Reads will return empty.
      set({ hydrated: true });
      return;
    }
    const epoch = bucketEpoch;
    const index = await loadIndex(accountId);
    if (epoch !== bucketEpoch || get().activeAccountId !== accountId) return;
    set({ index, hydrated: true });
  },

  has: (id, jmapAccountId) => Boolean(get().index.entries[cacheKey(id, jmapAccountId)]),

  get: async (id, jmapAccountId) => {
    const state = get();
    if (!state.activeAccountId) return null;
    const key = cacheKey(id, jmapAccountId);
    if (!state.index.entries[key]) return null;
    try {
      const raw = await AsyncStorage.getItem(entryKey(state.activeAccountId, key));
      if (!raw) return null;
      return JSON.parse(raw) as Email;
    } catch (err) {
      console.warn('[offline-cache] get failed', id, err);
      return null;
    }
  },

  put: async (email, approxBytes, jmapAccountId, forAccountId) => {
    const state = get();
    const accountId = state.activeAccountId;
    if (!accountId) return true;
    if (forAccountId !== undefined && forAccountId !== accountId) return true;
    const epoch = bucketEpoch;
    const key = cacheKey(email.id, jmapAccountId);
    const indexed = key in state.index.entries;
    try {
      await AsyncStorage.setItem(entryKey(accountId, key), JSON.stringify(email));
    } catch (err) {
      console.warn('[offline-cache] put failed', email.id, err);
      return false;
    }
    // Re-read the active account in case it changed while we were awaiting
    // AsyncStorage — don't stamp the new account's index with the old
    // account's entry, nor put it back into a bucket cleared meanwhile. A body
    // no index names goes again: clearAccount, which removes what the index
    // names, would leave it on the device after a sign-out.
    if (epoch !== bucketEpoch || get().activeAccountId !== accountId) {
      const loaded = get().activeAccountId === accountId && key in get().index.entries;
      if (!indexed && !loaded) await AsyncStorage.removeItem(entryKey(accountId, key)).catch(() => undefined);
      return true;
    }
    const nextEntries = {
      ...get().index.entries,
      [key]: {
        id: email.id,
        receivedAt: email.receivedAt,
        size: approxBytes,
        cachedAt: Date.now(),
        ...(jmapAccountId ? { jmapAccountId } : {}),
      },
    };
    const index = { entries: nextEntries };
    set({ index });
    persistIndex(accountId, index);
    return true;
  },

  patch: async (id, changes, jmapAccountId) => {
    const accountId = get().activeAccountId;
    const key = cacheKey(id, jmapAccountId);
    if (!accountId || !get().index.entries[key]) return;
    const epoch = bucketEpoch;
    try {
      const raw = await AsyncStorage.getItem(entryKey(accountId, key));
      if (!raw) return;
      const email = JSON.parse(raw) as Email;
      const updated: Email = {
        ...email,
        ...(changes.mailboxIds ? { mailboxIds: changes.mailboxIds } : {}),
        ...(changes.allKeywords ? { keywords: changes.allKeywords } : {}),
        ...(changes.keywords ? { keywords: applyKeywordPatch(email.keywords, changes.keywords) } : {}),
      };
      if (sameSet(updated.keywords, email.keywords) && sameSet(updated.mailboxIds, email.mailboxIds)) return;
      if (epoch !== bucketEpoch || get().activeAccountId !== accountId) return;
      await AsyncStorage.setItem(entryKey(accountId, key), JSON.stringify(updated));
    } catch (err) {
      console.warn('[offline-cache] patch failed', id, err);
    }
  },

  remove: async (ids, jmapAccountId) => {
    if (ids.length === 0) return;
    const accountId = get().activeAccountId;
    if (!accountId) return;
    const keys = ids.map((id) => cacheKey(id, jmapAccountId));
    await Promise.all(
      keys.map((key) => AsyncStorage.removeItem(entryKey(accountId, key)).catch(() => undefined)),
    );
    if (get().activeAccountId !== accountId) return;
    const next = { ...get().index.entries };
    for (const key of keys) delete next[key];
    const index = { entries: next };
    set({ index });
    persistIndex(accountId, index);
  },

  evictToFit: async (maxBytes) => {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;
    const accountId = get().activeAccountId;
    if (!accountId) return;
    const epoch = bucketEpoch;
    let total = get().totalSize();
    if (total <= maxBytes) return;
    // Drop the oldest mail first (by receivedAt) — that's what users expect a
    // bounded "recent mail" cache to shed when it overflows.
    const sorted = Object.values(get().index.entries).sort((a, b) => {
      const at = a.receivedAt ? new Date(a.receivedAt).getTime() : 0;
      const bt = b.receivedAt ? new Date(b.receivedAt).getTime() : 0;
      return at - bt;
    });
    const toRemove: Array<{ id: string; jmapAccountId?: string }> = [];
    for (const entry of sorted) {
      if (total <= maxBytes) break;
      toRemove.push({ id: entry.id, jmapAccountId: entry.jmapAccountId });
      total -= entry.size;
    }
    // Group by namespace so each remove() call addresses the right keys.
    const byAccount = new Map<string | undefined, string[]>();
    for (const r of toRemove) {
      const list = byAccount.get(r.jmapAccountId);
      if (list) list.push(r.id); else byAccount.set(r.jmapAccountId, [r.id]);
    }
    for (const [jmapAccountId, ids] of byAccount) {
      if (epoch !== bucketEpoch || get().activeAccountId !== accountId) return;
      await get().remove(ids, jmapAccountId);
    }
  },

  evictDeviceToFit: async (maxTotalBytes) => {
    if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) return;
    const activeId = get().activeAccountId;
    const epoch = bucketEpoch;
    let keys: readonly string[];
    try {
      keys = await AsyncStorage.getAllKeys();
    } catch {
      return;
    }
    const otherIds = keys
      .filter((k) => k.startsWith(INDEX_KEY_PREFIX))
      .map((k) => k.slice(INDEX_KEY_PREFIX.length))
      .filter((id) => id !== activeId);

    const otherIndexes = new Map<string, CacheIndex>();
    let total = get().totalSize();
    for (const id of otherIds) {
      if (epoch !== bucketEpoch || get().activeAccountId !== activeId) return;
      const idx = await loadIndex(id);
      otherIndexes.set(id, idx);
      for (const e of Object.values(idx.entries)) total += e.size;
    }
    if (total <= maxTotalBytes) return;

    // Shed oldest mail from inactive accounts first so the account the user is
    // currently syncing keeps its recent mail whenever possible.
    const candidates: Array<{ accountId: string; key: string; entry: OfflineCacheIndexEntry; at: number }> = [];
    for (const [accountId, idx] of otherIndexes) {
      for (const [key, entry] of Object.entries(idx.entries)) {
        candidates.push({
          accountId,
          key,
          entry,
          at: entry.receivedAt ? new Date(entry.receivedAt).getTime() : 0,
        });
      }
    }
    candidates.sort((a, b) => a.at - b.at);

    const touched = new Map<string, string[]>();
    for (const item of candidates) {
      if (total <= maxTotalBytes) break;
      const list = touched.get(item.accountId);
      if (list) list.push(item.key);
      else touched.set(item.accountId, [item.key]);
      total -= item.entry.size;
    }

    for (const [accountId, removeKeys] of touched) {
      if (epoch !== bucketEpoch || get().activeAccountId !== activeId) return;
      await settleIndexWrites(accountId);
      const current = await loadIndex(accountId);
      const nextEntries = { ...current.entries };
      for (const key of removeKeys) delete nextEntries[key];
      await Promise.all(
        removeKeys.map((key) => AsyncStorage.removeItem(entryKey(accountId, key)).catch(() => undefined)),
      );
      if (Object.keys(nextEntries).length === 0) {
        await AsyncStorage.removeItem(indexKey(accountId)).catch(() => undefined);
      } else {
        await AsyncStorage.setItem(indexKey(accountId), JSON.stringify({ entries: nextEntries })).catch(() => undefined);
      }
    }

    if (epoch !== bucketEpoch || get().activeAccountId !== activeId) return;
    if (get().totalSize() > maxTotalBytes) {
      await get().evictToFit(maxTotalBytes);
    }
  },

  clearAll: async () => {
    const accountId = get().activeAccountId;
    if (!accountId) return;
    const ids = Object.keys(get().index.entries);
    await Promise.all(
      ids.map((id) => AsyncStorage.removeItem(entryKey(accountId, id)).catch(() => undefined)),
    );
    if (get().activeAccountId !== accountId) return;
    const index = { entries: {} };
    set({ index, sync: { ...IDLE } });
    persistIndex(accountId, index);
  },

  clearAccount: async (accountId) => {
    const loaded = get().activeAccountId === accountId;
    const keys = new Set(loaded ? Object.keys(get().index.entries) : []);
    if (loaded) {
      // A sync still filling the bucket stops at its next chunk, and a read
      // of the index still under way must not bring the old entries back.
      bucketEpoch += 1;
      set({ index: { entries: {} }, hydrated: true, sync: { ...IDLE }, abortRequested: true });
    }
    // The stored index as well: the loaded one may not have been read yet,
    // or may not have been written yet.
    // A write still under way would bring the index back after its removal.
    await settleIndexWrites(accountId);
    for (const key of Object.keys((await loadIndex(accountId)).entries)) keys.add(key);
    await Promise.all(
      [...keys].map((key) => AsyncStorage.removeItem(entryKey(accountId, key)).catch(() => undefined)),
    );
    await AsyncStorage.removeItem(indexKey(accountId)).catch(() => undefined);
  },

  getEmailsInMailbox: async (mailboxId, limit = 200, jmapAccountId, skip, ascending = false) => {
    const state = get();
    const accountId = state.activeAccountId;
    if (!accountId) return [];
    // Sort the index by receivedAt first so we don't have to read entries
    // we won't return — the index already carries receivedAt. Only the
    // requested namespace (own mail, or one shared account) is scanned.
    const sorted = Object.values(state.index.entries)
      .filter((e) => e.jmapAccountId === jmapAccountId)
      .sort((a, b) => {
        const at = a.receivedAt ? new Date(a.receivedAt).getTime() : 0;
        const bt = b.receivedAt ? new Date(b.receivedAt).getTime() : 0;
        return ascending ? at - bt : bt - at;
      });
    const matches: Email[] = [];
    for (const entry of sorted) {
      if (matches.length >= limit) break;
      if (skip?.has(entry.id)) continue;
      try {
        const raw = await AsyncStorage.getItem(entryKey(accountId, cacheKey(entry.id, entry.jmapAccountId)));
        if (!raw) continue;
        const email = JSON.parse(raw) as Email;
        if (email.mailboxIds?.[mailboxId]) {
          matches.push(email);
        }
      } catch {
        // skip corrupt entries — they'll be replaced on next sync
      }
    }
    return matches;
  },

  totalSize: () => {
    let n = 0;
    for (const e of Object.values(get().index.entries)) n += e.size;
    return n;
  },

  totalCount: () => Object.keys(get().index.entries).length,

  setSyncState: (next) => set({ sync: { ...get().sync, ...next } }),

  resetSync: () => set({ sync: { ...IDLE }, abortRequested: false }),

  requestAbort: () => set({ abortRequested: true }),

  consumeAbort: () => {
    const v = get().abortRequested;
    if (v) set({ abortRequested: false });
    return v;
  },
}));
