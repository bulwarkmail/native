// Tag definitions for every signed-in login and group account:
// - A login's own tags live in its own Inbox metadata (`org.bulwarkmail.tags`,
//   lib/shared-tags.ts) on servers that support JMAP Metadata (Stalwart 1.0+),
//   and in this device's list (`webmail:keywords:v1`) otherwise.
// - Changes show at once, wait in `pending` (persisted per login, server and
//   JMAP account id in lib/own-tags-storage.ts) until the server accepts them,
//   and flush `tried` to storage before any write leaves the device.
// - Group accounts' shared tags are read-only here and keyed by login + JMAP
//   account id so two servers with the same account id never collide.

import React from 'react';
import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { TagColorName } from '../theme/data-palettes';
import { jmapClient, JMAPClient, AuthenticationError } from '../api/jmap-client';
import type { JMAPSession } from '../api/types';
import {
  advertisesBulwarkMetadata,
  getBulwarkMetadata,
  MetadataChangedError,
  MetadataPatchError,
  MetadataRefusedError,
  MetadataTooLargeError,
  MetadataUnsupportedError,
  patchBulwarkMetadataEntry,
  supportsBulwarkMetadata,
  type MetadataClient,
} from '../api/bulwark-metadata';
import {
  NO_OWN_TAGS,
  SHARED_TAGS_KEY,
  applySharedTagChanges,
  listWithChanges,
  makesTag,
  markTried,
  mergeSharedTags,
  ownDefinitions,
  ownTagChanges,
  parseSharedTags,
  planSharedTagsSave,
  readSharedTags,
  rebaseChanges,
  restoreTagChanges,
  settleChanges,
  storedFromList,
  unmarkTried,
  wasTagDeleted,
  type RawSharedTag,
  type SharedTagChange,
  type StoredSharedTags,
} from '../lib/shared-tags';
import {
  belongsTo,
  flushOwnTagsStorage,
  forgetOwnTags,
  forgetOwnTagsForServer,
  hydrateOwnTagsStorage,
  latestKeys,
  normalizeServerUrl,
  onlyUnsent,
  readOwnTags,
  resetOwnTagsStorageForTests,
  updateOwnTagsAfterHydration,
  writeOwnTags,
  type OwnTagsOwner,
  type OwnTagsRecord,
} from '../lib/own-tags-storage';
import { servedLoginOf } from '../lib/draft-login';
import { readServerFingerprint, sessionFingerprint } from '../lib/server-fingerprint';
import { getTagPolicy, setLoginSessionProvider, type TagPolicy } from '../lib/tag-policy-provider';
import { useAccountStore } from './account-store';
import { useNetworkStore } from './network-store';

const STORAGE_KEY = 'webmail:keywords:v1';
const NESTED_STORAGE_KEY = 'webmail:keywords:nested:v1';
const MOVED_STORAGE_KEY = 'webmail:keywords:moved:v1';

export type KeywordColor = TagColorName;

/**
 * Whether a tag shows in the sidebar always, only while it has unread mail,
 * or never (webmail KeywordVisibility).
 */
export type KeywordVisibility = 'show' | 'hide' | 'unread';

export interface KeywordDef {
  /** JMAP keyword suffix, `$label:<id>`; `parent/child` when nested. */
  id: string;
  label: string;
  color: KeywordColor;
  /** Absent on tags stored before this was configurable: shown. */
  visibility?: KeywordVisibility;
}

// Same ids/labels/colours as the webmail's DEFAULT_KEYWORDS
// (stores/settings-keywords.ts): the default tags are named after their colour,
// so a message tagged `$label:blue` on one client is the same tag on the other.
export const DEFAULT_KEYWORDS: KeywordDef[] = [
  { id: 'red',    label: 'Red',    color: 'red' },
  { id: 'orange', label: 'Orange', color: 'orange' },
  { id: 'yellow', label: 'Yellow', color: 'yellow' },
  { id: 'green',  label: 'Green',  color: 'green' },
  { id: 'blue',   label: 'Blue',   color: 'blue' },
  { id: 'purple', label: 'Purple', color: 'purple' },
  { id: 'pink',   label: 'Pink',   color: 'pink' },
];

/** The colour a tag falls back to when its definition is gone. */
export const FALLBACK_KEYWORD_COLOR: KeywordColor = 'gray';

/** JMAP keyword token used on emails for a given keyword id. */
export function keywordToken(id: string): string {
  return `$label:${id}`;
}

/** A group account's shared tags (lib/shared-tags.ts), as last read. */
export interface SharedTagsEntry {
  /** Server and user that read them: account ids repeat across servers. */
  login: string;
  tags: KeywordDef[];
  loadedAt: number;
}

export type OwnTagsStatus = 'loading' | 'unsupported' | 'unavailable' | 'ready';

/** A login's own tags, as read from its Inbox metadata plus any unsent changes. */
export interface OwnTagsEntry {
  status: OwnTagsStatus;
  tags: KeywordDef[];
  stored: StoredSharedTags | null;
  pending: SharedTagChange[];
  loadedAt: number;
  readFailedAt: number | null;
  unsaved: boolean;
  knownAt: number;
  held?: { print: string; bytes: number };
  server: string;
  accountId: string;
}

/** Shared tags older than this are read again when a view asks for them. */
export const SHARED_TAGS_STALE_MS = 2 * 60_000;
/** Own tags the server hasn't taken are tried again after this, then exponentially up to 30 min. */
export const UNSENT_RETRY_MS = 60_000;
/** Push-triggered reloads wait this long for quiet. */
export const PUSH_DEBOUNCE_MS = 5_000;
/** Pushes make a login's own tags be read at most this often: each new mail brings one. */
export const OWN_PUSH_READ_MS = 60_000;

export function sharedTagsKey(login: string, accountId: string): string {
  return `${login}|${accountId}`;
}

/** The login the JMAP client is connected as, '' before a session. */
export function currentTagsLogin(): string {
  const user = jmapClient.username;
  const server = jmapClient.serverUrl;
  return user && server ? `${server}|${user}` : '';
}

export function sharedTagsForAccount(
  sharedTags: Readonly<Record<string, SharedTagsEntry>>,
  login: string,
  accountId: string,
): SharedTagsEntry | undefined {
  if (!login || !accountId) return undefined;
  return sharedTags[sharedTagsKey(login, accountId)];
}

/** Client surface used for reading and writing a login's own tags. */
export interface OwnTagsClient {
  readonly accountId: string;
  readonly serverUrl: string;
  readonly isConnected: boolean;
  readonly session?: JMAPSession | null;
  advertisesMetadata: (accountId: string) => boolean;
  supportsMetadata: (accountId: string) => boolean;
  getMetadata: (accountId: string) => Promise<Record<string, unknown> | null>;
  patchMetadata: (
    accountId: string,
    key: string,
    patches: Array<{ path: string[]; value: unknown }>,
    options?: { since?: Record<string, unknown> },
  ) => Promise<{ newState?: string }>;
}

/** Thrown before sending when the singleton client moved to another login. */
class ClientMovedError extends Error {
  constructor() {
    super('The client moved to another account');
    this.name = 'ClientMovedError';
  }
}

export function wrapJmapClientForOwnTags(client: JMAPClient, expectedLogin?: string): OwnTagsClient {
  const meta: MetadataClient = client;
  const assertSame = () => {
    if (expectedLogin && servedLoginOf(client) !== expectedLogin) throw new ClientMovedError();
  };
  return {
    get accountId() { return client.connectedAccountId ?? ''; },
    get serverUrl() { return client.serverUrl ?? ''; },
    get isConnected() { return client.isConnected && (!expectedLogin || servedLoginOf(client) === expectedLogin); },
    get session() { return client.currentSession; },
    advertisesMetadata: (accountId) => advertisesBulwarkMetadata(accountId, meta, 'shared'),
    supportsMetadata: (accountId) => supportsBulwarkMetadata(accountId, meta, 'shared'),
    getMetadata: async (accountId) => {
      assertSame();
      return getBulwarkMetadata(accountId, meta, 'shared');
    },
    patchMetadata: async (accountId, key, patches, options) => {
      assertSame();
      return patchBulwarkMetadataEntry(accountId, key, patches, { client: meta, since: options?.since, scope: 'shared' });
    },
  };
}

type ClientProvider = (loginId: string, options?: { openSide?: boolean }) => Promise<OwnTagsClient | null>;
type SessionConfirmedProvider = (loginId: string) => boolean;

const sideClients = new Map<string, JMAPClient>();
const sideSessions = new Map<string, JMAPSession>();
const sideClientOpening = new Map<string, Promise<{ client: OwnTagsClient | null; retryable: boolean }>>();
const sideAuthRefused = new Set<string>();
let customClientProvider: ClientProvider | null = null;
let sessionConfirmedProvider: SessionConfirmedProvider | null = null;

setLoginSessionProvider((loginId) => sideSessions.get(loginId) ?? sideClients.get(loginId)?.currentSession ?? null);

/** Test / live-rig hook: provide OwnTagsClient instances per login without touching the singleton. */
export function setOwnTagsClientProvider(provider: ClientProvider | null): void {
  customClientProvider = provider;
  sideClients.clear();
  sideSessions.clear();
  sideClientOpening.clear();
  sideAuthRefused.clear();
}

/** Clears a recorded side-client password/token refusal after the person signs in again. */
export function clearOwnTagsAuthRefusal(loginId: string): void {
  sideAuthRefused.delete(loginId);
}

/** Wired by own-tags-sync so a cached session waits for server confirmation before syncing or moving. */
export function setOwnTagsSessionConfirmedProvider(provider: SessionConfirmedProvider | null): void {
  sessionConfirmedProvider = provider;
}

function isSessionConfirmed(loginId: string): boolean {
  return sessionConfirmedProvider ? sessionConfirmedProvider(loginId) : true;
}

/**
 * Checks that an inactive login's side-client session matches the server
 * fingerprint last recorded for that login. If no fingerprint is recorded or
 * it differs (server replaced), refuse to sync via the side client so nothing
 * is sent to a replaced server until the user switches to that login.
 */
async function sideServerFingerprintMatches(loginId: string, session: JMAPSession): Promise<boolean> {
  try {
    const recorded = await readServerFingerprint(loginId);
    return recorded !== null && recorded === sessionFingerprint(session);
  } catch {
    return false;
  }
}

async function resolveClient(
  loginId: string,
  options?: { openSide?: boolean },
): Promise<{ client: OwnTagsClient | null; retryable: boolean }> {
  if (!isSessionConfirmed(loginId)) return { client: null, retryable: false };
  const isInactive = loginId !== activeTagsLogin();
  if (customClientProvider) {
    if (isInactive && options?.openSide && sideAuthRefused.has(loginId)) {
      return { client: null, retryable: false };
    }
    if (isInactive && options?.openSide) {
      const inflight = sideClientOpening.get(loginId);
      if (inflight) return inflight;
    }
    const open = (async (): Promise<{ client: OwnTagsClient | null; retryable: boolean }> => {
      try {
        const client = await customClientProvider!(loginId, options);
        if (!client) return { client: null, retryable: !!options?.openSide };
        if (isInactive && client.session) {
          if (!(await sideServerFingerprintMatches(loginId, client.session))) {
            return { client: null, retryable: false };
          }
        }
        if (client.session) sideSessions.set(loginId, client.session);
        return { client, retryable: false };
      } catch (err) {
        if (err instanceof AuthenticationError) {
          if (isInactive) sideAuthRefused.add(loginId);
          return { client: null, retryable: false };
        }
        return { client: null, retryable: true };
      }
    })();
    if (isInactive && options?.openSide) {
      sideClientOpening.set(loginId, open);
      void open.finally(() => {
        if (sideClientOpening.get(loginId) === open) sideClientOpening.delete(loginId);
      });
    }
    return open;
  }
  if (servedLoginOf(jmapClient) === loginId && jmapClient.isConnected && jmapClient.connectedAccountId) {
    sideAuthRefused.delete(loginId);
    return { client: wrapJmapClientForOwnTags(jmapClient, loginId), retryable: false };
  }
  if (!options?.openSide) return { client: null, retryable: false };
  if (sideAuthRefused.has(loginId)) return { client: null, retryable: false };
  const account = useAccountStore.getState().getAccountById(loginId);
  if (!account || account.needsSignIn) return { client: null, retryable: false };
  const existing = sideClients.get(loginId);
  if (existing?.isConnected && existing.connectedAccountId) {
    if (existing.currentSession) sideSessions.set(loginId, existing.currentSession);
    return { client: wrapJmapClientForOwnTags(existing), retryable: false };
  }
  const opening = sideClientOpening.get(loginId);
  if (opening) return opening;
  sideClients.delete(loginId);
  const open = (async (): Promise<{ client: OwnTagsClient | null; retryable: boolean }> => {
    const client = new JMAPClient();
    try {
      if (!(await client.loadAccount(loginId))) return { client: null, retryable: false };
    } catch (err) {
      if (err instanceof AuthenticationError) {
        sideAuthRefused.add(loginId);
        return { client: null, retryable: false };
      }
      return { client: null, retryable: true };
    }
    if (!client.connectedAccountId || !client.currentSession) return { client: null, retryable: true };
    if (!(await sideServerFingerprintMatches(loginId, client.currentSession))) {
      return { client: null, retryable: false };
    }
    sideClients.set(loginId, client);
    sideSessions.set(loginId, client.currentSession);
    return { client: wrapJmapClientForOwnTags(client), retryable: false };
  })();
  sideClientOpening.set(loginId, open);
  void open.finally(() => {
    if (sideClientOpening.get(loginId) === open) sideClientOpening.delete(loginId);
  });
  return open;
}

/** Whether `loginId` has a connected client right now (synchronously), and if so whether it advertises metadata. */
function syncMetadataSupport(loginId: string): boolean | null {
  if (!isSessionConfirmed(loginId)) return null;
  if (customClientProvider) return null;
  if (servedLoginOf(jmapClient) === loginId && jmapClient.isConnected && jmapClient.connectedAccountId) {
    return advertisesBulwarkMetadata(jmapClient.connectedAccountId, jmapClient, 'shared');
  }
  const side = sideClients.get(loginId);
  if (side?.isConnected && side.connectedAccountId) {
    return advertisesBulwarkMetadata(side.connectedAccountId, side, 'shared');
  }
  return null;
}

const NEW_OWN_ENTRY: OwnTagsEntry = {
  status: 'loading',
  tags: [],
  stored: null,
  pending: [],
  loadedAt: 0,
  readFailedAt: null,
  unsaved: false,
  knownAt: 0,
  server: '',
  accountId: '',
};

const sharedInflight = new Map<string, Promise<void>>();
const sharedReadAt = new Map<string, number>();

// Per-login own-tags runtime state (mirrors webmail stores/shared-tags-store.ts).
const inflightOwn = new Map<string, Promise<void>>();
const turns = new Map<string, Promise<unknown>>();
const ownStates = new Map<string, Set<string>>();
const lastRead = new Map<string, Record<string, unknown>>();
const doneKeys = new Map<string, string[]>();
const toldKeys = new Map<string, string[]>();
const offers = new Map<string, { print: string; step: number }>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const retryDelays = new Map<string, number>();
const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastPushRead = new Map<string, number>();
const loginGen = new Map<string, number>();
// Single hydration barrier shared by every reader/writer of own-tags storage.
let hydratePromise: Promise<void> | null = null;
let storeEpoch = 0;
const preHydrationLogins = new Set<string>();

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

export function sameTags(a: readonly KeywordDef[], b: readonly KeywordDef[]): boolean {
  return a.length === b.length
    && a.every((t, i) => t.id === b[i].id && t.label === b[i].label && t.color === b[i].color && t.visibility === b[i].visibility);
}

// The admin's default tags of the active account's policy (null: the built-in ones).
let policyDefault: KeywordDef[] | null = null;
const startingTags = (adminTags?: KeywordDef[] | null) => adminTags ?? policyDefault ?? DEFAULT_KEYWORDS;

function tagPolicy(loginId?: string | null): TagPolicy {
  return getTagPolicy(loginId) ?? { allowed: true, settled: true, adminTags: policyDefault };
}

export function activeTagsLogin(): string | null {
  return useAccountStore.getState().activeAccountId;
}

function ownerFor(loginId: string, entry?: OwnTagsEntry): OwnTagsOwner {
  const account = useAccountStore.getState().getAccountById(loginId);
  const server = entry?.server || normalizeServerUrl(account?.serverUrl);
  const accountId = entry?.accountId || account?.jmapAccountId || '';
  return { server, accountId };
}

function copyOf(entry: OwnTagsEntry | undefined): StoredSharedTags | null {
  return entry && (entry.status !== 'unsupported' || entry.unsaved) ? entry.stored : null;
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

function isUnsent(entry: OwnTagsEntry | undefined): boolean {
  return !!entry && (entry.unsaved || entry.pending.length > 0);
}

function persistDeviceList(keywords: KeywordDef[], moved?: Record<string, true | string>): void {
  void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(keywords)).catch((err) => {
    console.warn('[keywords-store] persist failed', err);
  });
  if (moved !== undefined) {
    void AsyncStorage.setItem(MOVED_STORAGE_KEY, JSON.stringify(moved)).catch((err) => {
      console.warn('[keywords-store] persist moved failed', err);
    });
  }
}

function persistMoved(moved: Record<string, true | string>): void {
  void AsyncStorage.setItem(MOVED_STORAGE_KEY, JSON.stringify(moved)).catch((err) => {
    console.warn('[keywords-store] persist moved failed', err);
  });
}

let lastKeyAt = 0;
let keySeq = 0;

/** A key that sorts behind every one made before it on this device. */
function newKey(): string {
  lastKeyAt = Math.max(Date.now(), lastKeyAt + 1);
  keySeq = (keySeq + 1) % 0x10000;
  return `${lastKeyAt.toString(36).padStart(9, '0')}-${keySeq.toString(36).padStart(4, '0')}`;
}

const nowInSeconds = () => Math.floor(Date.now() / 1000);

function timeAfter(loginId: string, now = Date.now()): number {
  return Math.max(now, (useKeywordsStore.getState().ownEntries[loginId]?.knownAt ?? 0) + 1);
}

function recordOf(loginId: string, entry: OwnTagsEntry): OwnTagsRecord {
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

function inTurn<T>(loginId: string, task: () => Promise<T>): Promise<T> {
  const run = (turns.get(loginId) ?? Promise.resolve()).then(task);
  turns.set(loginId, run.catch(() => {}));
  return run;
}

function noteOwnState(loginId: string, state: string | undefined): void {
  if (!state) return;
  const own = ownStates.get(loginId) ?? new Set<string>();
  own.add(state);
  ownStates.set(loginId, own);
}

function entryOf(loginId: string): OwnTagsEntry | undefined {
  return useKeywordsStore.getState().ownEntries[loginId];
}

function computeTags(stored: StoredSharedTags | null, pending: SharedTagChange[], previousTags: KeywordDef[]): KeywordDef[] {
  if (!stored) return [];
  const next = ownDefinitions(applySharedTagChanges(stored, pending));
  return sameTags(next, previousTags) ? previousTags : next;
}

function setOwnEntry(loginId: string, patch: Partial<OwnTagsEntry>, options?: { persist?: boolean }): Promise<void> {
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
    next.tags = computeTags(next.stored, next.pending, previous.tags);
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

function finish(loginId: string, changes: SharedTagChange[], patch: Partial<OwnTagsEntry> = {}): Promise<void> {
  const over = new Set(changes.map((change) => change.key));
  doneKeys.set(loginId, latestKeys(doneKeys.get(loginId) ?? [], changes.map((change) => change.key!)));
  const currentPending = patch.pending ?? entryOf(loginId)?.pending ?? [];
  return setOwnEntry(loginId, {
    pending: currentPending.filter((change) => !over.has(change.key)),
    ...omitPending(patch),
  });
}

function takeRecordIntoMemory(loginId: string, record: OwnTagsRecord): void {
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

function combineRecordsForOwner(
  records: OwnTagsRecord[] | undefined,
  explicitOwner: Partial<OwnTagsOwner>,
  fallback: OwnTagsOwner,
): OwnTagsRecord | null {
  if (!records || records.length === 0) return null;
  const server = explicitOwner.server !== undefined ? normalizeServerUrl(explicitOwner.server) : fallback.server;
  const kept = records.filter((r) => r.server === server).sort((a, b) => b.knownAt - a.knownAt);
  if (kept.length === 0) return null;
  const accountId = explicitOwner.accountId
    || fallback.accountId
    || kept.find((r) => r.accountId !== '')?.accountId
    || '';
  const owner: OwnTagsOwner = { server, accountId };
  const matches = kept.filter((r) => belongsTo(r, owner));
  if (matches.length === 0) return null;
  // Combine any pre-connect record (accountId === '') with the account's record.
  const primary = matches.find((r) => r.accountId === accountId) ?? matches[0];
  const preConnect = matches.filter((r) => r !== primary);
  if (preConnect.length === 0) {
    return { ...primary, ...owner };
  }
  const done = new Set([...primary.done, ...preConnect.flatMap((r) => r.done)]);
  let pending = [...primary.pending, ...preConnect.flatMap((r) => r.pending)]
    .filter((c) => !done.has(c.key!))
    .sort((a, b) => (a.key! < b.key! ? -1 : a.key! > b.key! ? 1 : 0));
  const seenKeys = new Set<string>();
  pending = pending.filter((c) => {
    if (seenKeys.has(c.key!)) return false;
    seenKeys.add(c.key!);
    return true;
  });
  let stored = primary.stored;
  let unsaved = primary.unsaved;
  if (!stored) {
    const withStored = preConnect.find((r) => r.stored);
    if (withStored) {
      stored = withStored.stored;
      unsaved = withStored.unsaved;
    }
  }
  let gone: SharedTagChange[] = [];
  if (stored && !unsaved) {
    for (const other of preConnect) {
      if (other.unsaved && other.stored) pending = rebaseChanges(pending, other.stored, stored);
    }
    ({ left: pending, gone } = settleChanges(stored, pending));
  }
  return {
    ...primary,
    ...owner,
    stored,
    ...(unsaved ? { unsaved: true } : {}),
    pending,
    done: latestKeys(primary.done, ...preConnect.map((r) => r.done), gone.map((c) => c.key!)),
    told: latestKeys(primary.told, ...preConnect.map((r) => r.told)),
  };
}

/**
 * Joins changes made in memory (before disk finished reading or before the
 * JMAP account id was known) with a record already on disk, keeping disk's
 * pending changes first and settling memory's changes behind them by the rules
 * of `settleChanges` and `rebaseChanges`.
 */
function joinRecordWithMemory(
  loginId: string,
  mem: OwnTagsEntry,
  memDone: string[],
  memTold: string[],
  disk: OwnTagsRecord | null,
  deviceKeywords: KeywordDef[],
  chosen: boolean,
  moved: Record<string, true | string>,
): OwnTagsRecord {
  const owner = ownerFor(loginId, mem);
  if (disk && disk.stored) {
    const diskCurrent = applySharedTagChanges(disk.stored, disk.pending);
    let memPending = mem.unsaved && mem.stored
      ? rebaseChanges(mem.pending, mem.stored, diskCurrent)
      : mem.pending;
    if (mem.unsaved && mem.stored) {
      // Positions in `memPending` were computed against a pre-hydration fallback list,
      // not `disk`'s real positions; place newly made tags behind `disk`'s last tag.
      let maxPos = 0;
      for (const entry of Object.values(diskCurrent.entries)) {
        if (typeof entry.position === 'number' && Number.isFinite(entry.position) && entry.position > maxPos) {
          maxPos = entry.position;
        }
      }
      memPending = memPending.map((change) => {
        if (!makesTag(change) || !change.value) return change;
        maxPos += 1000;
        return { ...change, value: { ...change.value, position: maxPos } };
      });
    }
    const doneSet = new Set([...disk.done, ...memDone]);
    const seen = new Set<string>();
    const combined: SharedTagChange[] = [];
    for (const change of [...disk.pending, ...memPending]) {
      if (!change.key || doneSet.has(change.key) || seen.has(change.key)) continue;
      seen.add(change.key);
      combined.push(change);
    }
    const { left, gone } = settleChanges(disk.stored, combined);
    return {
      server: disk.server || owner.server,
      accountId: disk.accountId || owner.accountId,
      stored: disk.stored,
      knownAt: disk.knownAt,
      ...(disk.unsaved ? { unsaved: true } : {}),
      pending: left,
      done: latestKeys(disk.done, memDone, gone.map((c) => c.key!)),
      ...(disk.held ? { held: disk.held } : {}),
      told: latestKeys(disk.told, memTold),
    };
  }
  if (disk) {
    // `disk.stored` is null (e.g. after keepUnsent sign-out). Never settle
    // waiting changes against `mem.stored` (stock tags): keep them intact
    // until the login's real list arrives from the server.
    const doneSet = new Set([...disk.done, ...memDone]);
    const seen = new Set<string>();
    const combined: SharedTagChange[] = [];
    for (const change of [...disk.pending, ...mem.pending]) {
      if (!change.key || doneSet.has(change.key) || seen.has(change.key)) continue;
      seen.add(change.key);
      combined.push(change);
    }
    return {
      server: disk.server || owner.server,
      accountId: disk.accountId || owner.accountId,
      stored: null,
      knownAt: disk.knownAt,
      pending: combined,
      done: latestKeys(disk.done, memDone),
      ...(disk.held ? { held: disk.held } : {}),
      told: latestKeys(disk.told, memTold),
    };
  }
  if (mem.unsaved && mem.stored && chosen) {
    const diskBase = storedFromList(listForAccount(loginId, deviceKeywords, moved));
    const rebased = rebaseChanges(mem.pending, mem.stored, diskBase);
    const { left, gone } = settleChanges(diskBase, rebased);
    return {
      ...owner,
      stored: diskBase,
      knownAt: mem.knownAt,
      unsaved: true,
      pending: left,
      done: latestKeys(memDone, gone.map((c) => c.key!)),
      ...(mem.held ? { held: mem.held } : {}),
      told: memTold,
    };
  }
  return recordOf(loginId, mem);
}

/** Loads the matching persisted OwnTagsRecord for `loginId` into memory without writing back. */
export function loadOwnTagsRecordFromStorage(loginId: string, explicitOwner?: Partial<OwnTagsOwner>): void {
  const combined = combineRecordsForOwner(readOwnTags()[loginId], explicitOwner ?? {}, ownerFor(loginId, entryOf(loginId)));
  if (combined) takeRecordIntoMemory(loginId, combined);
}

/** Joins a pre-connect in-memory entry (`accountId === ''`) with any existing `(server, accountId)` record on disk. */
function joinPreConnectEntryWithDisk(loginId: string, owner: OwnTagsOwner): void {
  const mem = entryOf(loginId);
  if (!mem || mem.accountId !== '' || !owner.accountId) return;
  const records = (readOwnTags()[loginId] ?? []).filter((r) => r.server === owner.server && r.accountId === owner.accountId);
  if (records.length === 0) return;
  const disk = combineRecordsForOwner(records, owner, owner);
  if (!disk) return;
  const state = useKeywordsStore.getState();
  const joined = joinRecordWithMemory(
    loginId,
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

function tellNoRoom(loginId: string, keys: string[]): void {
  const told = toldKeys.get(loginId) ?? [];
  if (keys.every((name) => told.includes(name))) return;
  toldKeys.set(loginId, latestKeys(told, keys));
  void setOwnEntry(loginId, {});
  noteOwnTagsRefused(loginId);
}

function printOf(entry: OwnTagsEntry): string {
  const text = JSON.stringify([entry.unsaved === true, entry.stored?.entries, entry.pending.map((change) => change.key)]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${text.length.toString(36)}-${hash.toString(36)}`;
}

const bytesRead = (loginId: string) => JSON.stringify(lastRead.get(loginId) ?? {}).length;
const actionOf = (change: SharedTagChange) => change.key!.split('.')[0];

function withoutNewTags(pending: SharedTagChange[]): SharedTagChange[] {
  const making = pending.filter(makesTag);
  const actions = new Set(making.map(actionOf));
  const ids = new Set(making.map((change) => change.id.toLowerCase()));
  return pending.filter((change) => !actions.has(actionOf(change)) && !ids.has(change.id.toLowerCase()));
}

function nextOffer(loginId: string, entry: OwnTagsEntry): SharedTagChange[] | null {
  const print = printOf(entry);
  if (entry.held?.print === print) {
    if (bytesRead(loginId) >= entry.held.bytes) return null;
    // There is less in the mailbox than at the refusal: everything is offered once more.
    offers.delete(loginId);
    void setOwnEntry(loginId, { held: undefined, knownAt: timeAfter(loginId, 0) });
  }
  const known = offers.get(loginId);
  const step = known?.print === print ? known.step : 0;
  offers.set(loginId, { print, step });
  if (step === 0) return entry.pending;
  if (!entry.unsaved) {
    const smaller = withoutNewTags(entry.pending);
    const deletes = smaller.filter((change) => change.value === null);
    if (step === 1 && smaller.length > 0 && smaller.length < entry.pending.length) return smaller;
    if (step <= 2 && deletes.length > 0) {
      offers.set(loginId, { print, step: 2 });
      return deletes.map(({ at: _at, ...change }) => { void _at; return change; });
    }
  }
  void setOwnEntry(loginId, { held: { print, bytes: bytesRead(loginId) }, knownAt: timeAfter(loginId, 0) });
  tellNoRoom(loginId, entry.pending.length > 0 ? entry.pending.map((change) => change.key!) : [print]);
  return null;
}

/** Persists `tried` to AsyncStorage BEFORE the request leaves the device. */
async function noteTried(loginId: string, offer: SharedTagChange[]): Promise<string> {
  const request = newKey();
  const sent = new Set(offer.map((change) => change.key));
  const nextPending = (entryOf(loginId)?.pending ?? []).map((change) =>
    (sent.has(change.key) ? markTried([change], request)[0] : change),
  );
  await setOwnEntry(loginId, { pending: nextPending });
  return request;
}

/** Removes `request` from `tried` after a definite refusal (or nothing sent). */
async function noteRefused(loginId: string, request: string): Promise<void> {
  doneKeys.set(loginId, latestKeys(doneKeys.get(loginId) ?? [], [request]));
  await setOwnEntry(loginId, { pending: unmarkTried(entryOf(loginId)?.pending ?? [], new Set([request])) });
}

function takeOwnRead(loginId: string, found: StoredSharedTags | null): Promise<void> {
  const before = entryOf(loginId) ?? NEW_OWN_ENTRY;
  const now = Date.now();
  const answer = { status: 'ready' as const, loadedAt: now, readFailedAt: null, knownAt: timeAfter(loginId, now) };
  if (!found) {
    // Nobody takes the whole entry away: what this device knows of it goes up again.
    if (before.stored || before.pending.some(makesTag)) {
      return setOwnEntry(loginId, { ...answer, stored: before.stored ?? NO_OWN_TAGS, unsaved: true });
    }
    return finish(loginId, before.pending, answer);
  }
  const pending = before.unsaved && before.stored ? rebaseChanges(before.pending, before.stored, found) : before.pending;
  const { left, gone } = settleChanges(found, pending);
  return finish(loginId, gone, { ...answer, stored: found, unsaved: false, pending: left });
}

const isAlive = (loginId: string, gen: number, epoch: number) =>
  epoch === storeEpoch && (loginGen.get(loginId) ?? 0) === gen;

async function readOwn(loginId: string, client: OwnTagsClient, accountId: string, gen: number, epoch: number): Promise<boolean> {
  if (!isAlive(loginId, gen, epoch) || !useNetworkStore.getState().online || !isSessionConfirmed(loginId)) return false;
  let metadata: Record<string, unknown> | null = null;
  try {
    metadata = client.supportsMetadata(accountId) ? await client.getMetadata(accountId) : null;
  } catch (err) {
    if (err instanceof ClientMovedError) return false;
    metadata = null;
  }
  if (!isAlive(loginId, gen, epoch)) return false;
  if (!metadata) {
    lastRead.delete(loginId);
    await setOwnEntry(loginId, {
      status: entryOf(loginId)?.status === 'ready' ? 'ready' : 'unavailable',
      readFailedAt: Date.now(),
    });
    return false;
  }
  lastRead.set(loginId, metadata);
  const value = metadata[SHARED_TAGS_KEY];
  await takeOwnRead(loginId, value ? readSharedTags(value) : null);
  return true;
}

function scheduleUnsentRetry(loginId: string): void {
  const existing = retryTimers.get(loginId);
  if (existing) clearTimeout(existing);
  const delay = retryDelays.get(loginId) ?? UNSENT_RETRY_MS;
  const timer = setTimeout(() => {
    retryTimers.delete(loginId);
    if (!isUnsent(entryOf(loginId))) return;
    if (!useNetworkStore.getState().online) {
      scheduleUnsentRetry(loginId);
      return;
    }
    retryDelays.set(loginId, Math.min(delay * 2, 30 * 60_000));
    void loadOwnTags(loginId, { force: true, openSide: true });
  }, delay);
  retryTimers.set(loginId, timer);
}

async function sendOwn(loginId: string, client: OwnTagsClient, accountId: string, gen: number, epoch: number): Promise<void> {
  for (let conflicts = 0; isAlive(loginId, gen, epoch);) {
    const entry = entryOf(loginId);
    const policy = tagPolicy(loginId);
    if (!entry || !isUnsent(entry) || entry.status === 'unsupported' || !policy.allowed || !policy.settled) return;
    // Without a connection or a confirmed session nothing goes out, so nothing counts as tried.
    if (!useNetworkStore.getState().online || !isSessionConfirmed(loginId)) return;
    if (!lastRead.has(loginId)) {
      const ok = await readOwn(loginId, client, accountId, gen, epoch);
      if (ok) continue;
      if (isAlive(loginId, gen, epoch) && useNetworkStore.getState().online && isSessionConfirmed(loginId)) {
        scheduleUnsentRetry(loginId);
      }
      return;
    }
    if (!entry.stored) return;
    const offer = nextOffer(loginId, entry);
    if (!offer) return;
    let request: string | null = null;
    try {
      const plan = planSharedTagsSave({ ...entry.stored, patchable: entry.stored.patchable && !entry.unsaved }, offer);
      if (plan.patches.length > 0) {
        // A map written whole must not go over what another device wrote since the read.
        const isWhole = plan.patches.some(({ path }) => path.length < 2);
        const since = lastRead.get(loginId);
        // Persist `tried` BEFORE the request goes out so a kill mid-request preserves it.
        request = await noteTried(loginId, offer);
        if (!isAlive(loginId, gen, epoch)) return;
        if (
          !useNetworkStore.getState().online
          || !isSessionConfirmed(loginId)
          || entryOf(loginId)?.stored !== entry.stored
          || lastRead.get(loginId) !== since
        ) {
          await noteRefused(loginId, request);
          if (!useNetworkStore.getState().online || !isSessionConfirmed(loginId)) return;
          continue;
        }
        const { newState } = await client.patchMetadata(accountId, SHARED_TAGS_KEY, plan.patches, isWhole ? { since } : undefined);
        if (!isAlive(loginId, gen, epoch)) return;
        noteOwnState(loginId, newState);
      }
      retryDelays.delete(loginId);
      await finish(loginId, offer, { stored: plan.result, unsaved: false, knownAt: timeAfter(loginId), held: undefined });
    } catch (error) {
      if (!isAlive(loginId, gen, epoch)) return;
      const isTooLarge = error instanceof MetadataTooLargeError;
      const conflict = error instanceof MetadataPatchError || error instanceof MetadataChangedError;
      const isRefused = isTooLarge
        || conflict
        || error instanceof MetadataUnsupportedError
        || error instanceof MetadataRefusedError
        || error instanceof ClientMovedError;
      if (request && isRefused) await noteRefused(loginId, request);
      if (isTooLarge) {
        offers.set(loginId, { print: printOf(entry), step: (offers.get(loginId)?.step ?? 0) + 1 });
        continue;
      }
      lastRead.delete(loginId);
      if (error instanceof ClientMovedError) return;
      if (conflict && conflicts++ < 5) continue;
      if (useNetworkStore.getState().online) scheduleUnsentRetry(loginId);
      return;
    }
  }
}

/** Reads a login's own tags from its account and sends any unsent changes. */
export function loadOwnTags(
  loginId: string,
  options: { force?: boolean; openSide?: boolean } = {},
): Promise<void> {
  if (!useNetworkStore.getState().online) return Promise.resolve();
  if (!isSessionConfirmed(loginId)) return Promise.resolve();
  const running = inflightOwn.get(loginId);
  if (running && !options.force) return running;
  const gen = loginGen.get(loginId) ?? 0;
  const epoch = storeEpoch;

  const run = (async () => {
    await useKeywordsStore.getState().hydrate();
    if (!isAlive(loginId, gen, epoch)) return;
    if (!useNetworkStore.getState().online || !isSessionConfirmed(loginId)) return;
    let policy = tagPolicy(loginId);
    if (!policy.allowed && policy.settled) return;
    if (!policy.settled && !(options.openSide && policy.needsSession)) return;

    const { client, retryable } = await resolveClient(loginId, { openSide: options.openSide });
    if (!isAlive(loginId, gen, epoch)) return;
    if (!client || !client.accountId) {
      if (retryable && isUnsent(entryOf(loginId)) && useNetworkStore.getState().online && isSessionConfirmed(loginId)) {
        scheduleUnsentRetry(loginId);
      }
      return;
    }
    if (!policy.settled) {
      policy = tagPolicy(loginId);
      if (policy.settled && !policy.allowed) {
        dropUnsentOwnTags(loginId);
        return;
      }
      if (!policy.settled || !policy.allowed) return;
    }
    const accountId = client.accountId;
    const server = normalizeServerUrl(client.serverUrl || useAccountStore.getState().getAccountById(loginId)?.serverUrl);
    const current = entryOf(loginId);

    // Same address on another server or under another JMAP account id: start clean for it.
    if (current && (current.server !== server || !['', accountId].includes(current.accountId))) {
      clearMemoryForLogin(loginId, { bumpGen: false });
    }
    if (!entryOf(loginId)) {
      loadOwnTagsRecordFromStorage(loginId, { server, accountId });
    } else if (entryOf(loginId)!.accountId === '' && accountId !== '') {
      joinPreConnectEntryWithDisk(loginId, { server, accountId });
    }
    const existing = entryOf(loginId);
    if (!options.force && (existing?.status === 'ready' || existing?.status === 'unsupported') && existing.loadedAt > 0 && !isUnsent(existing)) {
      return;
    }
    if (!existing) {
      await setOwnEntry(loginId, { status: 'loading', server, accountId, loadedAt: 0, readFailedAt: null }, { persist: false });
    } else if (existing.server !== server || existing.accountId !== accountId) {
      await setOwnEntry(loginId, { server, accountId });
    }
    if (!isAlive(loginId, gen, epoch)) return;

    if (!client.advertisesMetadata(accountId)) {
      await setOwnEntry(loginId, { status: 'unsupported', loadedAt: Date.now(), server, accountId }, { persist: false });
      return;
    }

    await inTurn(loginId, async () => {
      if (!isAlive(loginId, gen, epoch)) return;
      if (await readOwn(loginId, client, accountId, gen, epoch)) {
        await sendOwn(loginId, client, accountId, gen, epoch);
      } else if (isAlive(loginId, gen, epoch) && isUnsent(entryOf(loginId)) && useNetworkStore.getState().online && isSessionConfirmed(loginId)) {
        scheduleUnsentRetry(loginId);
      }
    });
  })().finally(() => {
    if (inflightOwn.get(loginId) === run) inflightOwn.delete(loginId);
  });
  inflightOwn.set(loginId, run);
  return run;
}

/** Sends any unsent own-tag changes for `loginId` and waits for the attempt. */
export async function flushOwnTags(loginId: string, options?: { openSide?: boolean }): Promise<void> {
  const gen = loginGen.get(loginId) ?? 0;
  const epoch = storeEpoch;
  await useKeywordsStore.getState().hydrate();
  if (!isAlive(loginId, gen, epoch)) return;
  if (!isUnsent(entryOf(loginId))) return;
  let policy = tagPolicy(loginId);
  if (!policy.allowed && policy.settled) return;
  if (!policy.settled && !(options?.openSide && policy.needsSession)) return;
  if (!useNetworkStore.getState().online || !isSessionConfirmed(loginId)) return;
  const { client, retryable } = await resolveClient(loginId, { openSide: options?.openSide });
  if (!isAlive(loginId, gen, epoch)) return;
  if (!client || !client.accountId) {
    if (retryable && isUnsent(entryOf(loginId)) && useNetworkStore.getState().online && isSessionConfirmed(loginId)) {
      scheduleUnsentRetry(loginId);
    }
    return;
  }
  if (!policy.settled) {
    policy = tagPolicy(loginId);
    if (policy.settled && !policy.allowed) {
      dropUnsentOwnTags(loginId);
      return;
    }
    if (!policy.settled || !policy.allowed) return;
  }
  if (!client.advertisesMetadata(client.accountId)) {
    await setOwnEntry(loginId, { status: 'unsupported', loadedAt: Date.now() }, { persist: false });
    return;
  }
  await inTurn(loginId, () => sendOwn(loginId, client, client.accountId, gen, epoch));
}

/** Logins that currently have unsent own-tag changes in memory. */
export function loginsWithUnsentOwnTags(): string[] {
  return Object.entries(useKeywordsStore.getState().ownEntries)
    .filter(([, entry]) => isUnsent(entry))
    .map(([login]) => login);
}

/** Forget cached reads so the next send reads fresh from the server first. */
export function clearOwnTagsLastRead(): void {
  lastRead.clear();
}

/** Handles a Mailbox StateChange push for the active login's own account. */
export function handleOwnTagsMailboxStateChange(jmapAccountId: string, state: string): void {
  const login = servedLoginOf(jmapClient);
  if (!login) return;
  const entry = entryOf(login);
  const expectedAccount = entry?.accountId || jmapClient.connectedAccountId;
  if (!expectedAccount || expectedAccount !== jmapAccountId) return;
  // Skip the push caused by our own write.
  if (ownStates.get(login)?.delete(state)) return;
  if (entry && entry.status !== 'ready' && entry.status !== 'unavailable') return;
  if (pushTimers.has(login)) return;
  const wait = Math.max(PUSH_DEBOUNCE_MS, (lastPushRead.get(login) ?? 0) + OWN_PUSH_READ_MS - Date.now());
  const timer = setTimeout(() => {
    pushTimers.delete(login);
    if (servedLoginOf(jmapClient) !== login) return;
    lastPushRead.set(login, Date.now());
    void loadOwnTags(login, { force: true });
  }, wait);
  pushTimers.set(login, timer);
}

function clearMemoryForLogin(loginId: string, { bumpGen = true } = {}): void {
  if (bumpGen) loginGen.set(loginId, (loginGen.get(loginId) ?? 0) + 1);
  preHydrationLogins.delete(loginId);
  const retry = retryTimers.get(loginId);
  if (retry) clearTimeout(retry);
  const push = pushTimers.get(loginId);
  if (push) clearTimeout(push);
  for (const map of [inflightOwn, turns, ownStates, lastRead, doneKeys, toldKeys, offers, retryTimers, retryDelays, pushTimers, lastPushRead, sideClients, sideSessions, sideClientOpening]) {
    map.delete(loginId);
  }
  sideAuthRefused.delete(loginId);
  useKeywordsStore.setState((state) => {
    if (!(loginId in state.ownEntries)) return state;
    const { [loginId]: _gone, ...ownEntries } = state.ownEntries;
    void _gone;
    const active = activeTagsLogin();
    const keywords = active === loginId
      ? resolveOwnTagsFrom(active, tagPolicy(active), undefined, state.deviceKeywords, state.chosen)
      : state.keywords;
    return {
      ownEntries,
      keywords: sameTags(keywords, state.keywords) ? state.keywords : keywords,
    };
  });
}

/**
 * Drops a login's own-tags copy from memory and device storage on sign-out.
 * With `keepUnsent`, what the server has is removed while unsent changes stay
 * for that login's next sign-in.
 */
export async function forgetOwnTagsForLogin(loginId: string, options?: { keepUnsent?: boolean }): Promise<void> {
  const preHydrationMem = preHydrationLogins.has(loginId) ? entryOf(loginId) : undefined;
  const preDone = preHydrationMem ? (doneKeys.get(loginId) ?? []) : [];
  const preTold = preHydrationMem ? (toldKeys.get(loginId) ?? []) : [];
  clearMemoryForLogin(loginId);
  if (options?.keepUnsent && preHydrationMem) {
    await updateOwnTagsAfterHydration(loginId, (diskRecords) => {
      const owner = ownerFor(loginId, preHydrationMem);
      const disk = combineRecordsForOwner(diskRecords, owner, owner);
      const joined = joinRecordWithMemory(loginId, preHydrationMem, preDone, preTold, disk, DEFAULT_KEYWORDS, false, {});
      const others = diskRecords.filter((kept) => !belongsTo(kept, joined));
      return [...others, joined].map(onlyUnsent);
    });
    return;
  }
  await forgetOwnTags(loginId, options);
}

/** Drops server-derived own-tag state when the server behind an account is replaced. */
export async function forgetOwnTagsServerState(loginId: string, previousJmapAccountId?: string | null): Promise<void> {
  clearMemoryForLogin(loginId);
  await forgetOwnTagsForServer(loginId, previousJmapAccountId);
}

/** Drops unsent changes for `loginId` (e.g. policy turned own tags off, or unsupported server took them into device list). */
export function dropUnsentOwnTags(loginId: string): void {
  if (!useKeywordsStore.getState().hydrated) return;
  const entry = entryOf(loginId);
  if (!entry) return;
  void finish(loginId, entry.pending, entry.unsaved ? { stored: null, unsaved: false, knownAt: timeAfter(loginId) } : {});
}

/** Adds changes to a login's own entry, updates the UI at once, and kicks off sending. */
export function changeOwnEntry(
  loginId: string,
  changes: SharedTagChange[],
  first?: { stored: StoredSharedTags },
): void {
  const action = newKey();
  const stamped = changes.map((change, i) => ({ ...change, key: `${action}.${String(i).padStart(3, '0')}` }));
  const isHydrated = useKeywordsStore.getState().hydrated;
  if (!isHydrated) preHydrationLogins.add(loginId);
  void setOwnEntry(loginId, {
    pending: [...(entryOf(loginId)?.pending ?? []), ...stamped],
    ...(first ? { stored: first.stored, unsaved: true, knownAt: timeAfter(loginId) } : {}),
  }, { persist: isHydrated });
  if (!isHydrated) {
    void useKeywordsStore.getState().hydrate().then(() => flushOwnTags(loginId));
  } else {
    void flushOwnTags(loginId);
  }
}

/** Changes this device's list, marking any newly added tag with `login` so it won't leak into another account. */
function changeDeviceList(tags: KeywordDef[], login: string | null): void {
  const { deviceKeywords, moved } = useKeywordsStore.getState();
  let nextMoved = moved;
  const had = new Set(deviceKeywords.map((tag) => tag.id.toLowerCase()));
  for (const tag of tags) {
    const id = tag.id.toLowerCase();
    if (login && !deviceKeywords.includes(tag) && (!had.has(id) || moved[id] === true)) {
      nextMoved = { ...nextMoved, [id]: login };
    }
  }
  useKeywordsStore.setState((state) => {
    const active = activeTagsLogin();
    const keywords = !active
      ? tags
      : resolveOwnTagsFrom(active, tagPolicy(active), state.ownEntries[active], tags, true);
    return {
      deviceKeywords: tags,
      chosen: true,
      moved: nextMoved,
      keywords: sameTags(keywords, state.keywords) ? state.keywords : keywords,
    };
  });
  persistDeviceList(tags, nextMoved === moved ? undefined : nextMoved);
}

/** The tags of the device list that may go into `login`'s account: not ones created for another non-metadata login. */
export function listForAccount(login: string, tags: KeywordDef[], moved = useKeywordsStore.getState().moved): KeywordDef[] {
  return tags.filter((tag) => {
    const mark = moved[tag.id.toLowerCase()];
    return typeof mark !== 'string' || mark === login;
  });
}

function keepsTagsInAccount(login: string): boolean {
  const entry = entryOf(login);
  if (entry?.status === 'unsupported') return false;
  const live = syncMetadataSupport(login);
  if (live !== null) return live;
  return !!useAccountStore.getState().getAccountById(login) || !!entry;
}

type TagsChange = (tags: KeywordDef[]) => KeywordDef[];
type TagsChangeOptions = { pickedColors?: ReadonlySet<string> };

function planOwnChange(
  change: TagsChange,
  login: string | null,
  options?: TagsChangeOptions,
): { changes: SharedTagChange[]; first?: { stored: StoredSharedTags } } | null {
  if (!login) return null;
  if (!keepsTagsInAccount(login)) return null;
  const entry = entryOf(login);
  const pending = entry?.pending ?? [];
  const copy = copyOf(entry);
  const before = useKeywordsStore.getState().ownTagsFor(login);
  const after = change(before);
  if (after === before) return { changes: [] };
  if (copy) {
    const changes = ownTagChanges(applySharedTagChanges(copy, pending), after, nowInSeconds(), options);
    planSharedTagsSave(copy, [...pending, ...changes]);
    return { changes };
  }
  const seen = storedFromList(before);
  const stored = storedFromList(listForAccount(login, before));
  const changes = rebaseChanges(ownTagChanges(seen, after, nowInSeconds(), options), seen, stored);
  if (changes.length === 0) return { changes };
  try {
    planSharedTagsSave(stored, [...pending, ...changes]);
  } catch (error) {
    // A device list too big for an account stays on the device and can still be changed there.
    if (error instanceof MetadataTooLargeError) return null;
    throw error;
  }
  return { changes, first: { stored } };
}

/** Whether the account has room for `change`; notifies listeners once if not. */
export function hasRoomForTags(change: TagsChange, loginId?: string | null, options?: TagsChangeOptions): boolean {
  const login = loginId === undefined ? activeTagsLogin() : loginId;
  try {
    planOwnChange(change, login, options);
    return true;
  } catch (error) {
    if (!(error instanceof MetadataTooLargeError)) throw error;
    if (login) noteOwnTagsRefused(login);
    return false;
  }
}

/**
 * Changes a login's own tags (the active one's when omitted). Shows at once
 * and sends to the account as soon as it can. Returns false when refused by
 * policy or when the account has no room.
 */
export function changeOwnTags(change: TagsChange, loginId?: string | null, options?: TagsChangeOptions): boolean {
  const login = loginId === undefined ? activeTagsLogin() : loginId;
  if (!tagPolicy(login).allowed || !hasRoomForTags(change, login, options)) return false;
  const plan = planOwnChange(change, login, options);
  if (plan) {
    if (plan.changes.length > 0) changeOwnEntry(login!, plan.changes, plan.first);
    return true;
  }
  const state = useKeywordsStore.getState();
  const before = login ? state.ownTagsFor(login) : state.keywords;
  const after = change(before);
  if (after !== before) changeDeviceList(after, login);
  return true;
}

export interface RawOwnTagSnapshot {
  id: string;
  raw: RawSharedTag;
}

/** Captures the raw stored entry of a tag before deletion so Undo restores all fields verbatim. */
export function snapshotRawOwnTag(id: string, loginId?: string | null): RawOwnTagSnapshot | null {
  const login = loginId === undefined ? activeTagsLogin() : loginId;
  if (!login) return null;
  const entry = entryOf(login);
  const copy = copyOf(entry);
  if (!copy || !entry) return null;
  const shown = applySharedTagChanges(copy, entry.pending);
  const folded = id.toLowerCase();
  const key = Object.prototype.hasOwnProperty.call(shown.entries, id)
    ? id
    : Object.keys(shown.entries).find((k) => k.toLowerCase() === folded);
  if (!key) return null;
  return { id: key, raw: structuredClone(shown.entries[key]) };
}

/** Restores a deleted raw tag entry as a tag made again over any deletion note. */
export function restoreRawOwnTag(
  snapshot: RawOwnTagSnapshot,
  index: number,
  loginId?: string | null,
): boolean {
  const login = loginId === undefined ? activeTagsLogin() : loginId;
  if (!login || !tagPolicy(login).allowed) return false;
  const entry = entryOf(login);
  const copy = copyOf(entry);
  if (!copy || !entry) return false;
  const shown = applySharedTagChanges(copy, entry.pending);
  const changes = restoreTagChanges(shown, snapshot.id, snapshot.raw, index, nowInSeconds());
  if (changes.length === 0) return true;
  try {
    planSharedTagsSave(copy, [...entry.pending, ...changes]);
  } catch (error) {
    if (error instanceof MetadataTooLargeError) {
      noteOwnTagsRefused(login);
      return false;
    }
    throw error;
  }
  changeOwnEntry(login, changes);
  return true;
}

/** As many of `tags` as fit behind `shown`. */
function thatFit(
  stored: StoredSharedTags,
  pending: SharedTagChange[],
  shown: KeywordDef[],
  tags: KeywordDef[],
): SharedTagChange[] {
  for (let count = tags.length; count > 0; count--) {
    const changes = ownTagChanges(applySharedTagChanges(stored, pending), [...shown, ...tags.slice(0, count)], null);
    try {
      planSharedTagsSave(stored, [...pending, ...changes]);
      return changes;
    } catch {
      // Try one fewer.
    }
  }
  return [];
}

const wasRead = (entry: OwnTagsEntry | undefined): entry is OwnTagsEntry =>
  entry?.status === 'ready' && entry.loadedAt > 0 && entry.readFailedAt === null;

/**
 * Moves the device's list once into the active login's account (Rule 8), or
 * folds waiting changes into the device list if the server keeps no metadata (Rule 14).
 */
export function moveDeviceList(): void {
  const login = activeTagsLogin();
  if (!login) return;
  const state = useKeywordsStore.getState();
  if (!state.hydrated) return;
  if (!isSessionConfirmed(login)) return;
  const { allowed, settled, adminTags } = tagPolicy(login);
  if (!allowed || !settled) return;

  const entry = state.ownEntries[login];
  if (entry?.status === 'unsupported') {
    if (!entry.unsaved && entry.pending.length === 0) return;
    const base = state.chosen ? state.deviceKeywords : startingTags(adminTags);
    const next = listWithChanges(base, entry.pending);
    if (next !== base) changeDeviceList(next, login);
    dropUnsentOwnTags(login);
    return;
  }

  const list = state.deviceKeywords;
  const isMade = state.chosen && !sameTags(list, DEFAULT_KEYWORDS) && !(adminTags && sameTags(list, adminTags));
  if (!isMade) return;
  const waiting = listForAccount(login, list, state.moved).filter((tag) => state.moved[tag.id.toLowerCase()] !== true);
  if (!wasRead(entry) || waiting.length === 0) return;

  if (!entry.stored) {
    // Already moved into another account: this one shows the device list until its first change.
    if (Object.values(state.moved).includes(true)) return;
    const stored = storedFromList(waiting);
    try {
      planSharedTagsSave(stored, []);
    } catch {
      // Too many for an account: stay on the device.
      return;
    }
    changeOwnEntry(login, [], { stored });
    return;
  }

  const known = new Set(entry.tags.map((tag) => tag.id.toLowerCase()));
  const shown = applySharedTagChanges(entry.stored, entry.pending);
  const usable = new Set(Object.keys(storedFromList(waiting).entries));
  const missing = waiting.filter((tag) => usable.has(tag.id) && !known.has(tag.id.toLowerCase()) && !wasTagDeleted(shown, tag.id));
  if (missing.length === 0) {
    // Mark only after the server has taken everything.
    if (entry.unsaved || entry.pending.length > 0) return;
    const nextMoved = { ...state.moved, ...Object.fromEntries(waiting.map((tag) => [tag.id.toLowerCase(), true as const])) };
    useKeywordsStore.setState({ moved: nextMoved });
    persistMoved(nextMoved);
    return;
  }
  const changes = thatFit(entry.stored, entry.pending, entry.tags, missing);
  if (changes.length > 0) changeOwnEntry(login, changes);
  else tellNoRoom(login, missing.map((tag) => `list:${tag.id.toLowerCase()}`));
}

/**
 * When the last account signs out, reset the device list back to defaults if
 * every tag in it has already moved into an account, so the next person on
 * this device doesn't see the previous person's tag names.
 */
export async function forgetMovedDeviceList(): Promise<void> {
  if (!useKeywordsStore.getState().hydrated) await useKeywordsStore.getState().hydrate();
  const { chosen, deviceKeywords, moved } = useKeywordsStore.getState();
  if (!chosen || deviceKeywords.some((tag) => moved[tag.id.toLowerCase()] !== true)) return;
  const reset = startingTags();
  useKeywordsStore.setState({
    deviceKeywords: reset,
    keywords: reset,
    chosen: false,
    moved: {},
  });
  await AsyncStorage.multiRemove([STORAGE_KEY, MOVED_STORAGE_KEY]).catch(() => undefined);
}

/** Recompute the top-level `keywords` (active login's own tags) after an account or policy change. */
export function refreshVisibleOwnTags(): void {
  const active = activeTagsLogin();
  if (useKeywordsStore.getState().hydrated && active && !entryOf(active)) loadOwnTagsRecordFromStorage(active);
  useKeywordsStore.setState((state) => {
    const next = resolveOwnTagsFrom(active, tagPolicy(active), active ? state.ownEntries[active] : undefined, state.deviceKeywords, state.chosen);
    return {
      policyVersion: state.policyVersion + 1,
      ...(sameTags(next, state.keywords) ? {} : { keywords: next }),
    };
  });
}

interface KeywordsState {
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

  loadSharedTags: (accountId, options) => {
    const login = currentTagsLogin();
    if (!login || !accountId || accountId === jmapClient.connectedAccountId) return Promise.resolve();
    const key = sharedTagsKey(login, accountId);
    const current = get().sharedTags[key];
    const readAt = Math.max(current?.loadedAt ?? 0, sharedReadAt.get(key) ?? 0);
    if (!options?.force && current?.login === login && Date.now() - readAt < SHARED_TAGS_STALE_MS) {
      return Promise.resolve();
    }
    const running = sharedInflight.get(key);
    if (running) return running;
    const run = (async () => {
      const entries = await getBulwarkMetadata(accountId);
      if (currentTagsLogin() !== login) return;
      if (!entries) return;
      const tags = parseSharedTags(entries[SHARED_TAGS_KEY]);
      sharedReadAt.set(key, Date.now());
      const prev = get().sharedTags[key];
      if (prev?.login === login && sameTags(prev.tags, tags)) return;
      set((s) => ({
        sharedTags: {
          ...s.sharedTags,
          [key]: { login, tags, loadedAt: Date.now() },
        },
      }));
    })().finally(() => sharedInflight.delete(key));
    sharedInflight.set(key, run);
    return run;
  },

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

  add: (kw, loginId) => changeOwnTags((tags) => (tags.some((known) => known.id === kw.id) ? tags : [...tags, kw]), loginId),

  update: (id, patch, loginId, options) => {
    const picked = options?.colorPicked ?? (patch.color !== undefined);
    return changeOwnTags(
      (tags) => (tags.some((k) => k.id === id) ? tags.map((k) => (k.id === id ? { ...k, ...patch } : k)) : tags),
      loginId,
      picked ? { pickedColors: new Set([id]) } : undefined,
    );
  },

  remove: (id, loginId) => changeOwnTags(
    (tags) => (tags.some((k) => k.id === id) ? tags.filter((k) => k.id !== id) : tags),
    loginId,
  ),

  insert: (kw, index, loginId) => changeOwnTags((tags) => {
    if (tags.some((k) => k.id === kw.id)) return tags;
    const next = [...tags];
    next.splice(Math.min(Math.max(index, 0), next.length), 0, kw);
    return next;
  }, loginId),

  move: (id, delta, loginId) => changeOwnTags((tags) => {
    const index = tags.findIndex((k) => k.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= tags.length) return tags;
    const next = [...tags];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    return next;
  }, loginId),

  reorder: (next, loginId) => changeOwnTags(() => next, loginId),

  sortAlphabetically: (loginId) => changeOwnTags((tags) => {
    const next = [...tags].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    return next.every((t, i) => t.id === tags[i].id) ? tags : next;
  }, loginId),

  resetDefaults: (loginId) => {
    const login = loginId === undefined ? activeTagsLogin() : loginId;
    const policy = tagPolicy(login);
    if (!policy.allowed) return false;
    const defaults = startingTags(policy.adminTags);
    if (login && copyOf(entryOf(login))) {
      return changeOwnTags(() => defaults, login);
    }
    set({ keywords: defaults, deviceKeywords: defaults, chosen: false, moved: {} });
    void AsyncStorage.multiRemove([STORAGE_KEY, MOVED_STORAGE_KEY]).catch((err) => {
      console.warn('[keywords-store] reset failed', err);
    });
    return true;
  },
}));

/** React hook: the own tags of `loginId` (or the active login when omitted). */
export function useOwnTags(loginId?: string | null): KeywordDef[] {
  const active = useAccountStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);
  const login = loginId === undefined ? active : loginId;
  const entry = useKeywordsStore((s) => (login ? s.ownEntries[login] : undefined));
  const deviceKeywords = useKeywordsStore((s) => s.deviceKeywords);
  const chosen = useKeywordsStore((s) => s.chosen);
  const policyVersion = useKeywordsStore((s) => s.policyVersion);
  return React.useMemo(
    () => resolveOwnTagsFrom(login, tagPolicy(login), entry, deviceKeywords, chosen),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [login, accounts, entry, deviceKeywords, chosen, policyVersion],
  );
}

/**
 * The tag definitions for messages of a JMAP account: a group account's
 * shared tags first (read from its Inbox metadata, Stalwart 1.0), then the
 * login's own tags; just the login's own tags for their own account or before
 * the shared ones are known. `accountId` undefined means the user's own.
 */
export function useAccountKeywordDefs(accountId: string | undefined, loginId?: string | null): KeywordDef[] {
  const personal = useOwnTags(loginId);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const login = currentTagsLogin();
  const key = accountId && login ? sharedTagsKey(login, accountId) : '';
  const entry = useKeywordsStore((s) => (key ? s.sharedTags[key] : undefined));
  const loadSharedTags = useKeywordsStore((s) => s.loadSharedTags);
  React.useEffect(() => {
    if (accountId && login) void loadSharedTags(accountId);
  }, [accountId, login, activeAccountId, loadSharedTags]);
  return React.useMemo(
    () => (entry && entry.login === login ? mergeSharedTags(entry.tags, personal) : personal),
    [entry, login, personal],
  );
}

/** Test hook: reset all in-memory own-tag and shared-tag state. */
export function resetKeywordsStoreForTests(): void {
  storeEpoch++;
  hydratePromise = null;
  preHydrationLogins.clear();
  for (const timer of retryTimers.values()) clearTimeout(timer);
  for (const timer of pushTimers.values()) clearTimeout(timer);
  for (const map of [
    sharedInflight, sharedReadAt, inflightOwn, turns, ownStates, lastRead,
    doneKeys, toldKeys, offers, retryTimers, retryDelays, pushTimers, lastPushRead, loginGen, sideClients, sideSessions, sideClientOpening,
  ]) {
    map.clear();
  }
  sideAuthRefused.clear();
  refusedListeners.clear();
  customClientProvider = null;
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
