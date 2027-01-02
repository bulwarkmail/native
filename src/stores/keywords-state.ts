// Core Zustand state for keyword/tag definitions, hydration barrier,
// device-list persistence, and shared per-login own-tags state helpers.

import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEFAULT_KEYWORDS,
  MOVED_STORAGE_KEY,
  NESTED_STORAGE_KEY,
  STORAGE_KEY,
  sameTags,
  type KeywordDef,
  type SharedTagsEntry,
} from '../lib/keyword-types';
import {
  applySharedTagChanges,
  ownDefinitions,
  type SharedTagChange,
} from '../lib/shared-tags';
import {
  flushOwnTagsStorage,
  hydrateOwnTagsStorage,
  latestKeys,
  normalizeServerUrl,
  readOwnTags,
  resetOwnTagsStorageForTests,
  writeOwnTags,
  type OwnTagsOwner,
  type OwnTagsRecord,
} from '../lib/own-tags-storage';
import {
  NEW_OWN_ENTRY,
  combineRecordsForOwner,
  computeOwnTags,
  copyOf,
  joinRecordWithMemory,
  type OwnTagsEntry,
} from '../lib/own-tags-records';
import { getTagPolicy, type TagPolicy } from '../lib/tag-policy-provider';
import { useAccountStore } from './account-store';

export const doneKeys = new Map<string, string[]>();
export const toldKeys = new Map<string, string[]>();
export const loginGen = new Map<string, number>();
export const preHydrationLogins = new Set<string>();

// Single hydration barrier shared by every reader/writer of own-tags storage.
let hydratePromise: Promise<void> | null = null;
let storeEpoch = 0;

export const getStoreEpoch = () => storeEpoch;
export const isAlive = (loginId: string, gen: number, epoch: number) =>
  epoch === storeEpoch && (loginGen.get(loginId) ?? 0) === gen;

const refusedListeners = new Set<(loginId: string) => void>();

/** Subscribe to "account has no room for more tags" refusals (fires once per refused change). */
export function onOwnTagsRefused(listener: (loginId: string) => void): () => void {
  refusedListeners.add(listener);
  return () => { refusedListeners.delete(listener); };
}

export function noteOwnTagsRefused(loginId: string): void {
  for (const listener of refusedListeners) {
    try { listener(loginId); } catch { /* ignore */ }
  }
}

// The admin's default tags of the active account's policy (null: the built-in ones).
let policyDefault: KeywordDef[] | null = null;
export const startingTags = (adminTags?: KeywordDef[] | null) => adminTags ?? policyDefault ?? DEFAULT_KEYWORDS;

export function tagPolicy(loginId?: string | null): TagPolicy {
  return getTagPolicy(loginId) ?? { allowed: true, settled: true, adminTags: policyDefault };
}

export function activeTagsLogin(): string | null {
  return useAccountStore.getState().activeAccountId;
}

export function ownerFor(loginId: string, entry?: OwnTagsEntry): OwnTagsOwner {
  const account = useAccountStore.getState().getAccountById(loginId);
  const server = entry?.server || normalizeServerUrl(account?.serverUrl);
  const accountId = entry?.accountId || account?.jmapAccountId || '';
  return { server, accountId };
}

export function resolveOwnTagsFrom(
  loginId: string | null | undefined,
  policy: TagPolicy,
  entry: OwnTagsEntry | undefined,
  deviceKeywords: KeywordDef[],
  chosen: boolean,
): KeywordDef[] {
  const fallback = chosen ? deviceKeywords : startingTags(policy.adminTags);
  if (!policy.allowed) return policy.adminTags ?? fallback;
  return entry && copyOf(entry) ? entry.tags : fallback;
}

export function persistDeviceList(keywords: KeywordDef[], moved?: Record<string, true | string>): void {
  void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(keywords)).catch((err) => {
    console.warn('[keywords-store] persist failed', err);
  });
  if (moved !== undefined) {
    void AsyncStorage.setItem(MOVED_STORAGE_KEY, JSON.stringify(moved)).catch((err) => {
      console.warn('[keywords-store] persist moved failed', err);
    });
  }
}

export function persistMoved(moved: Record<string, true | string>): void {
  void AsyncStorage.setItem(MOVED_STORAGE_KEY, JSON.stringify(moved)).catch((err) => {
    console.warn('[keywords-store] persist moved failed', err);
  });
}

let lastKeyAt = 0;
let keySeq = 0;

/** A key that sorts behind every one made before it on this device. */
export function newKey(): string {
  lastKeyAt = Math.max(Date.now(), lastKeyAt + 1);
  keySeq = (keySeq + 1) % 0x10000;
  return `${lastKeyAt.toString(36).padStart(9, '0')}-${keySeq.toString(36).padStart(4, '0')}`;
}

export const nowInSeconds = () => Math.floor(Date.now() / 1000);

export function timeAfter(loginId: string, now = Date.now()): number {
  return Math.max(now, (useKeywordsStore.getState().ownEntries[loginId]?.knownAt ?? 0) + 1);
}

export function recordOf(loginId: string, entry: OwnTagsEntry): OwnTagsRecord {
  const owner = ownerFor(loginId, entry);
  return {
    ...owner,
    stored: entry.stored,
    knownAt: entry.knownAt,
    ...(entry.unsaved ? { unsaved: true } : {}),
    pending: entry.pending,
    done: doneKeys.get(loginId) ?? [],
    ...(entry.held ? { held: entry.held } : {}),
    told: toldKeys.get(loginId) ?? [],
  };
}

export function entryOf(loginId: string): OwnTagsEntry | undefined {
  return useKeywordsStore.getState().ownEntries[loginId];
}

export function setOwnEntry(loginId: string, patch: Partial<OwnTagsEntry>, options?: { persist?: boolean }): Promise<void> {
  let savedEntry: OwnTagsEntry | null = null;
  useKeywordsStore.setState((state) => {
    const previous = state.ownEntries[loginId] ?? NEW_OWN_ENTRY;
    const owner = ownerFor(loginId, previous);
    const next: OwnTagsEntry = {
      ...previous,
      ...patch,
      server: patch.server ?? (previous.server || owner.server),
      accountId: patch.accountId ?? (previous.accountId || owner.accountId),
    };
    next.tags = computeOwnTags(next.stored, next.pending, previous.tags);
    savedEntry = next;
    const ownEntries = { ...state.ownEntries, [loginId]: next };
    const active = activeTagsLogin();
    const keywords = active === loginId
      ? resolveOwnTagsFrom(active, tagPolicy(active), next, state.deviceKeywords, state.chosen)
      : state.keywords;
    return {
      ownEntries,
      keywords: sameTags(keywords, state.keywords) ? state.keywords : keywords,
    };
  });
  if (options?.persist === false || !savedEntry) return Promise.resolve();
  return writeOwnTags(loginId, recordOf(loginId, savedEntry));
}

function omitPending({ pending: _pending, ...rest }: Partial<OwnTagsEntry>): Partial<OwnTagsEntry> {
  void _pending;
  return rest;
}

export function finish(loginId: string, changes: SharedTagChange[], patch: Partial<OwnTagsEntry> = {}): Promise<void> {
  const over = new Set(changes.map((change) => change.key));
  doneKeys.set(loginId, latestKeys(doneKeys.get(loginId) ?? [], changes.map((change) => change.key!)));
  const currentPending = patch.pending ?? entryOf(loginId)?.pending ?? [];
  return setOwnEntry(loginId, {
    pending: currentPending.filter((change) => !over.has(change.key)),
    ...omitPending(patch),
  });
}

export function takeRecordIntoMemory(loginId: string, record: OwnTagsRecord): void {
  doneKeys.set(loginId, record.done);
  toldKeys.set(loginId, record.told);
  void setOwnEntry(loginId, {
    stored: record.stored,
    unsaved: record.unsaved === true,
    knownAt: record.knownAt,
    held: record.held,
    pending: record.pending,
    server: record.server,
    accountId: record.accountId,
  }, { persist: false });
}

/** Loads the matching persisted OwnTagsRecord for `loginId` into memory without writing back. */
export function loadOwnTagsRecordFromStorage(loginId: string, explicitOwner?: Partial<OwnTagsOwner>): void {
  const combined = combineRecordsForOwner(readOwnTags()[loginId], explicitOwner ?? {}, ownerFor(loginId, entryOf(loginId)));
  if (combined) takeRecordIntoMemory(loginId, combined);
}

/** Joins a pre-connect in-memory entry (`accountId === ''`) with any existing `(server, accountId)` record on disk. */
export function joinPreConnectEntryWithDisk(loginId: string, owner: OwnTagsOwner): void {
  const mem = entryOf(loginId);
  if (!mem || mem.accountId !== '' || !owner.accountId) return;
  const records = (readOwnTags()[loginId] ?? []).filter((r) => r.server === owner.server && r.accountId === owner.accountId);
  if (records.length === 0) return;
  const disk = combineRecordsForOwner(records, owner, owner);
  if (!disk) return;
  const state = useKeywordsStore.getState();
  const joined = joinRecordWithMemory(
    loginId,
    ownerFor(loginId, mem),
    mem,
    doneKeys.get(loginId) ?? [],
    toldKeys.get(loginId) ?? [],
    disk,
    state.deviceKeywords,
    state.chosen,
    state.moved,
  );
  takeRecordIntoMemory(loginId, joined);
}

export function tellNoRoom(loginId: string, keys: string[]): void {
  const told = toldKeys.get(loginId) ?? [];
  if (keys.every((name) => told.includes(name))) return;
  toldKeys.set(loginId, latestKeys(told, keys));
  void setOwnEntry(loginId, {});
  noteOwnTagsRefused(loginId);
}

export interface KeywordsState {
  /** The active login's own tags (from its account, or this device's list). */
  keywords: KeywordDef[];
  /** Bumped whenever policy or active account visibility refreshes. */
  policyVersion: number;
  /** This device's own list (never mirrored with an account's copy). */
  deviceKeywords: KeywordDef[];
  /** Which device-list tag ids moved into an account (`true`) or belong to a non-metadata login (`loginId`). */
  moved: Record<string, true | string>;
  /** Per-login own-tags entries, keyed by registry login id. */
  ownEntries: Record<string, OwnTagsEntry>;
  hydrated: boolean;
  /** The user has tags of their own on this device (stored, or changed since). */
  chosen: boolean;
  /** The admin's default tags, null for none; see lib/policy-keywords. */
  applyPolicyDefault: (keywords: KeywordDef[] | null) => void;
  /** Nested tags on: `work/clients` is drawn under `work`. */
  nested: boolean;
  setNested: (nested: boolean) => void;
  /** Shared tag definitions of group accounts, keyed by `${login}|${jmapAccountId}`. */
  sharedTags: Record<string, SharedTagsEntry>;
  /** Read a group account's shared tags from its Inbox metadata. */
  loadSharedTags: (accountId: string, options?: { force?: boolean }) => Promise<void>;
  hydrate: () => Promise<void>;
  /** Read a specific login's own tags (defaults to active login). Read-only, safe in widgets. */
  ownTagsFor: (loginId?: string | null, serverUrl?: string | null) => KeywordDef[];
  add: (kw: KeywordDef, loginId?: string | null) => boolean;
  update: (id: string, patch: Partial<Omit<KeywordDef, 'id'>>, loginId?: string | null, options?: { colorPicked?: boolean }) => boolean;
  remove: (id: string, loginId?: string | null) => boolean;
  /** Puts a tag back at `index` (the Undo after deleting it). */
  insert: (kw: KeywordDef, index: number, loginId?: string | null) => boolean;
  /** Move a tag one step up (-1) or down (+1). */
  move: (id: string, delta: -1 | 1, loginId?: string | null) => boolean;
  /** Replace the tag order/list for the login. */
  reorder: (next: KeywordDef[], loginId?: string | null) => boolean;
  /** Sort the login's tags A–Z by display label. */
  sortAlphabetically: (loginId?: string | null) => boolean;
  resetDefaults: (loginId?: string | null) => boolean;
}

const unboundAction = (): boolean => false;

export const useKeywordsStore = create<KeywordsState>((set, get) => ({
  keywords: DEFAULT_KEYWORDS,
  policyVersion: 0,
  deviceKeywords: DEFAULT_KEYWORDS,
  moved: {},
  ownEntries: {},
  hydrated: false,
  chosen: false,
  nested: false,
  sharedTags: {},

  applyPolicyDefault: (keywords) => {
    policyDefault = keywords;
    const state = get();
    const nextDevice = state.hydrated && !state.chosen ? startingTags() : state.deviceKeywords;
    const active = activeTagsLogin();
    const nextKeywords = resolveOwnTagsFrom(active, tagPolicy(active), active ? state.ownEntries[active] : undefined, nextDevice, state.chosen);
    set({
      deviceKeywords: nextDevice,
      keywords: sameTags(nextKeywords, state.keywords) ? state.keywords : nextKeywords,
    });
  },

  setNested: (nested) => {
    set({ nested });
    void AsyncStorage.setItem(NESTED_STORAGE_KEY, nested ? 'true' : 'false').catch((err) => {
      console.warn('[keywords-store] persist nested failed', err);
    });
  },

  loadSharedTags: () => Promise.resolve(),

  hydrate: () => {
    if (get().hydrated) return Promise.resolve();
    if (hydratePromise) return hydratePromise;
    const epoch = storeEpoch;
    hydratePromise = (async () => {
      try {
        const [raw, rawNested, rawMoved] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEY),
          AsyncStorage.getItem(NESTED_STORAGE_KEY),
          AsyncStorage.getItem(MOVED_STORAGE_KEY),
          hydrateOwnTagsStorage(),
        ]);
        // Wait for any cold-start forget queued before the disk read finished
        // so it takes effect on what was read before we populate memory.
        await flushOwnTagsStorage();
        if (epoch !== storeEpoch) return;

        const nested = rawNested === 'true';
        let diskMoved: Record<string, true | string> = {};
        if (rawMoved) {
          try {
            const parsedMoved: unknown = JSON.parse(rawMoved);
            if (parsedMoved && typeof parsedMoved === 'object' && !Array.isArray(parsedMoved)) {
              diskMoved = parsedMoved as Record<string, true | string>;
            }
          } catch { /* ignore */ }
        }
        let deviceKeywords = get().chosen ? get().deviceKeywords : startingTags();
        let chosen = get().chosen;
        const moved = { ...diskMoved, ...get().moved };
        if (raw && !chosen) {
          const parsed = JSON.parse(raw) as KeywordDef[];
          if (Array.isArray(parsed)) {
            deviceKeywords = parsed;
            chosen = true;
          }
        }

        // Join pre-hydration in-memory changes with what was on disk, and load
        // every other signed-in login's cached own-tags record read-only.
        const storedAll = readOwnTags();
        const toPersist: Array<[string, OwnTagsRecord]> = [];
        for (const login of [...preHydrationLogins]) {
          preHydrationLogins.delete(login);
          const mem = get().ownEntries[login];
          if (!mem) continue;
          const acc = useAccountStore.getState().getAccountById(login);
          const disk = combineRecordsForOwner(
            storedAll[login],
            { server: acc?.serverUrl, accountId: acc?.jmapAccountId },
            ownerFor(login, mem),
          );
          const joined = joinRecordWithMemory(
            login,
            ownerFor(login, mem),
            mem,
            doneKeys.get(login) ?? [],
            toldKeys.get(login) ?? [],
            disk,
            deviceKeywords,
            chosen,
            moved,
          );
          takeRecordIntoMemory(login, joined);
          toPersist.push([login, joined]);
        }

        for (const account of useAccountStore.getState().accounts) {
          if (storedAll[account.id] && !get().ownEntries[account.id]) {
            loadOwnTagsRecordFromStorage(account.id, { server: account.serverUrl, accountId: account.jmapAccountId });
          }
        }
        const active = activeTagsLogin();
        if (active && storedAll[active] && !get().ownEntries[active]) {
          loadOwnTagsRecordFromStorage(active);
        }
        const activeEntry = active ? get().ownEntries[active] : undefined;
        const keywords = resolveOwnTagsFrom(active, tagPolicy(active), activeEntry, deviceKeywords, chosen);
        for (const [login, rec] of toPersist) {
          void writeOwnTags(login, rec);
        }
        set({ deviceKeywords, keywords, nested, moved, chosen, hydrated: true });

        if (toPersist.length > 0) await flushOwnTagsStorage();
        return;
      } catch (err) {
        console.warn('[keywords-store] hydrate failed', err);
      }
      if (epoch === storeEpoch) set({ hydrated: true });
    })().finally(() => {
      if (epoch === storeEpoch) hydratePromise = null;
    });
    return hydratePromise;
  },

  ownTagsFor: (loginId, serverUrl) => {
    const login = loginId === undefined ? activeTagsLogin() : loginId;
    const state = get();
    let entry = login ? state.ownEntries[login] : undefined;
    // Headless widget fallback: read from hydrated storage cache without writing.
    if (login && !entry) {
      const records = readOwnTags()[login];
      if (records && records.length > 0) {
        const server = serverUrl !== undefined
          ? normalizeServerUrl(serverUrl)
          : normalizeServerUrl(useAccountStore.getState().getAccountById(login)?.serverUrl);
        const matching = (server ? records.filter((r) => r.server === server) : records)
          .sort((a, b) => b.knownAt - a.knownAt);
        const rec = matching.find((r) => r.stored) ?? matching[0];
        if (rec?.stored) {
          entry = {
            ...NEW_OWN_ENTRY,
            status: 'ready',
            stored: rec.stored,
            pending: rec.pending,
            tags: ownDefinitions(applySharedTagChanges(rec.stored, rec.pending)),
            unsaved: rec.unsaved === true,
            knownAt: rec.knownAt,
            server: rec.server,
            accountId: rec.accountId,
          };
        }
      }
    }
    return resolveOwnTagsFrom(login, tagPolicy(login), entry, state.deviceKeywords, state.chosen);
  },

  add: unboundAction,
  update: unboundAction,
  remove: unboundAction,
  insert: unboundAction,
  move: unboundAction,
  reorder: unboundAction,
  sortAlphabetically: unboundAction,
  resetDefaults: unboundAction,
}));

export function resetKeywordsStateForTests(): void {
  storeEpoch++;
  hydratePromise = null;
  preHydrationLogins.clear();
  for (const map of [doneKeys, toldKeys, loginGen]) {
    map.clear();
  }
  refusedListeners.clear();
  policyDefault = null;
  lastKeyAt = 0;
  keySeq = 0;
  resetOwnTagsStorageForTests();
  useKeywordsStore.setState({
    keywords: DEFAULT_KEYWORDS,
    deviceKeywords: DEFAULT_KEYWORDS,
    moved: {},
    ownEntries: {},
    hydrated: false,
    chosen: false,
    nested: false,
    sharedTags: {},
  });
}
