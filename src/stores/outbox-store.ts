// Persistent offline action queue ("outbox") for mail mutations.
//
// Every mutation the app performs on a message reduces to one of four
// idempotent primitives:
//   - keywords:  set or clear individual keywords (read/unread, flag, pin, …)
//   - mailboxes: replace the full mailboxIds map (move, trash)
//   - archive:   file into Archive with the user's year/month auto-foldering
//   - destroy:   permanently delete the message
//
// Because each primitive assigns a target state rather than a delta, replaying
// it is safe regardless of the server's current state, so we can coalesce
// repeated edits to the same message (last-write-wins) and retry on a flaky
// connection without corrupting anything. Keyword ops name only the keywords
// the user changed, so replay never touches ones another client set meanwhile.
//
// When the device is online and nothing is already queued for a message, the
// op runs immediately (preserving today's behaviour, including surfacing real
// server errors to the caller). Otherwise it's persisted to AsyncStorage and
// replayed by flush() once connectivity returns, and not before the auth store
// has resumed the account (see `resumed`). Storage is keyed per account,
// mirroring offline-cache-store, so queues never leak between logins: an op
// belongs to the login it was made in, and one that breaks after the app went
// to another account waits in its own login's stored queue (enqueueFor).
//
// Messages sent while offline wait here too (`sends`, see lib/send-queue.ts):
// the same flush sends them after the mutation ops, once each, looking for
// a copy of the message first whenever an earlier attempt may have got
// through.

import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { makeKeyedLane } from '../lib/lane';
import { clearSends, readSends, writeSends } from './outbox-sends';
import { generateUUID } from '../lib/uuid';
import { generateAccountId } from '../lib/account-utils';
import { LoginMovedError, stayInLogin } from '../lib/login-guard';
import { isTransientNetworkError, isAuthError } from '../lib/network-error';
import { isJMAPSetError } from '../api/jmap-result';
import { useNetworkStore } from './network-store';
import { jmapClient } from '../api/jmap-client';
import {
  patchKeywordsForEmails, setEmailMailboxes, destroyEmails, archiveEmails, unprefixMailboxId,
} from '../api/email';
import type { OutgoingEmail } from '../api/email';
import type { SecureMode } from '../lib/crypto/secure-send';
import type { KeywordPatch } from '../lib/keyword-patch';
import { useSettingsStore, type ArchiveMode } from './settings-store';
import { replyKeywordPatch } from '../lib/reply-mark-read';
import {
  afterFailure, canCancel, checkRegisteredOutboxPolicy, classifySendFailure, newQueuedSend, startAttempt, withoutServerIds,
  type QueuedSend, type QueuedSendPayload,
} from '../lib/send-queue';

const KEY_PREFIX = 'webmail:outbox:v1:';
const FAILED_SUFFIX = ':failed';
const SENDS_SUFFIX = ':sends';
// Give up on an op that the server keeps rejecting (a non-transient failure)
// after this many attempts so one poison entry can't wedge the whole queue.
const MAX_ATTEMPTS = 5;
// Back-off after a transient break (a blip NetInfo never reports, a server
// hiccup) or a refusal: 5 s, 15 s, 45 s, … capped at 5 minutes.
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

function storageKey(accountId: string): string {
  return `${KEY_PREFIX}${accountId}`;
}

// `accountId` is the JMAP account the message lives under. Absent for the
// user's own mail (the client's primary account); set when the message belongs
// to a shared/group account, so replay after a reconnect still targets it.
export type OutboxOp =
  | { kind: 'keywords'; emailId: string; accountId?: string; patch: KeywordPatch }
  | { kind: 'mailboxes'; emailId: string; accountId?: string; mailboxIds: Record<string, boolean> }
  | {
      /**
       * Archive with the configured year/month auto-foldering re-applied on
       * replay (the plain `mailboxes` fallback used to land in the Archive
       * root). `archiveMailboxId` is the raw id of the account's Archive.
       */
      kind: 'archive';
      emailId: string;
      accountId?: string;
      archiveMailboxId: string;
      mode: ArchiveMode;
      receivedAt: string;
    }
  | { kind: 'destroy'; emailId: string; accountId?: string };

export interface OutboxEntry {
  id: string;
  op: OutboxOp;
  createdAt: number;
  attempts: number;
  lastError?: string;
}

interface OutboxState {
  // Currently-loaded account bucket. null = detached (no reads/writes).
  activeAccountId: string | null;
  entries: OutboxEntry[];
  /**
   * Ops the server rejected repeatedly. They are kept (not dropped silently)
   * so the user can retry or discard them; the list view is refreshed when an
   * op lands here so the optimistic edit is reverted.
   */
  failed: OutboxEntry[];
  /**
   * Messages sent while offline, oldest first: waiting, on their way, or
   * failed (kept until the user retries, moves them to Drafts or discards
   * them).
   */
  sends: QueuedSend[];
  hydrated: boolean;
  flushing: boolean;
  /** Set after an authentication failure; cleared by setAccount()/resume(). */
  paused: boolean;
  /**
   * False from attaching an account until the auth store calls resume() for
   * it, once the account's session is up and the server behind it was
   * checked (lib/server-change), and again while another account is being
   * signed in (suspend). Until then ops queue and flush waits: the JMAP
   * client may still serve the previous account, and a replaced server may
   * have given the queued ids to other messages.
   */
  resumed: boolean;

  setAccount: (accountId: string | null) => Promise<void>;
  /**
   * The account's session is up and its server was checked: load its queue
   * if needed, then replay it. Only for the account attached, which is the
   * one the mail list shows (the email store attaches it).
   */
  resume: (accountId: string) => Promise<void>;
  /**
   * Hold the queue while the JMAP client signs in to another account (one
   * being added). Returns the account it was resumed for, to resume should
   * that sign-in fail.
   */
  suspend: () => string | null;
  hydrate: () => Promise<void>;
  enqueue: (op: OutboxOp) => void;
  count: () => number;
  pendingForEmail: (emailId: string) => OutboxEntry[];
  flush: () => Promise<void>;
  /** Move every failed op back into the queue and flush. */
  retryFailed: () => Promise<void>;
  /**
   * Queue a message to send once online. `maybeSent`: an attempt already
   * went out without an answer. Returns the id after storage succeeds,
   * or null if the message could not be queued.
   */
  enqueueSend: (payload: QueuedSendPayload, opts?: { maybeSent?: boolean }) => Promise<string | null>;
  /** Try a failed message again. */
  retrySend: (id: string) => Promise<void>;
  /**
   * Take a message out of the queue, not while it is on its way. With
   * `keepAsDraft` it is saved to Drafts first (needs the server); it stays
   * queued, as failed, when that fails. Resolves to whether it went.
   */
  cancelSend: (id: string, opts?: { keepAsDraft?: boolean }) => Promise<boolean>;
  discardFailed: () => void;
  clear: () => Promise<void>;
  /** Drop an account's queued and failed ops and its messages, loaded or not. Resolves to how many went. */
  clearAccount: (accountId: string) => Promise<number>;
  /**
   * Drop an account's queued and failed ops, loaded or not. Every op names a
   * message by its server id, which a different server can have given to
   * another message (see lib/server-change). The messages waiting to be sent
   * stay, without the ids in them. Resolves to how many ops went.
   */
  forgetServer: (accountId: string) => Promise<number>;
}

function persist(accountId: string, entries: OutboxEntry[]): void {
  void AsyncStorage.setItem(storageKey(accountId), JSON.stringify(entries)).catch((err) => {
    console.warn('[outbox] persist failed', err);
  });
}

const sendLane = makeKeyedLane();
const sendsKey = (accountId: string) => storageKey(accountId) + SENDS_SUFFIX;

async function reportStorageFailure(err: unknown): Promise<void> {
  console.warn('[outbox] storage failed', err);
  const [{ toast }, { useLocaleStore }] = await Promise.all([import('./toast-store'), import('./locale-store')]);
  toast.error(useLocaleStore.getState().t('outbox.storage_failed', 'Could not access the Outbox. Check free space and try again.'));
}

async function loadSends(accountId: string): Promise<QueuedSend[]> {
  try {
    return await readSends(sendsKey(accountId));
  } catch (err) {
    void reportStorageFailure(err);
    return [];
  }
}

function persistFailed(accountId: string, failed: OutboxEntry[]): void {
  void AsyncStorage.setItem(storageKey(accountId) + FAILED_SUFFIX, JSON.stringify(failed)).catch((err) => {
    console.warn('[outbox] persist failed-list failed', err);
  });
}

// Keyword ops queued by earlier builds carried the message's whole keyword
// map, which the server took as a replacement. That map can't tell which
// keyword the user changed, so it replays as a patch that only sets the
// keywords it holds (clearing the other half of the exclusive `$junk` /
// `$notjunk` pair) and clears nothing else: an unread or unstar queued back
// then is lost, but no star or tag another client set gets erased.
type LegacyKeywordsOp = { kind: 'keywords'; emailId: string; accountId?: string; keywords: Record<string, boolean> };

function upgradeEntry(entry: OutboxEntry): OutboxEntry {
  const op = entry.op as OutboxOp | LegacyKeywordsOp;
  if (op.kind !== 'keywords' || !('keywords' in op)) return entry;
  const patch: KeywordPatch = {};
  for (const [keyword, on] of Object.entries(op.keywords ?? {})) if (on) patch[keyword] = true;
  if (patch.$junk && !patch.$notjunk) patch.$notjunk = null;
  if (patch.$notjunk && !patch.$junk) patch.$junk = null;
  return { ...entry, op: { kind: 'keywords', emailId: op.emailId, accountId: op.accountId, patch } };
}

async function load(accountId: string, suffix = ''): Promise<OutboxEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(storageKey(accountId) + suffix);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return (parsed as OutboxEntry[]).map(upgradeEntry);
    }
  } catch (err) {
    console.warn('[outbox] hydrate failed', err);
  }
  return [];
}

async function runOp(op: OutboxOp): Promise<void> {
  switch (op.kind) {
    case 'keywords':
      return patchKeywordsForEmails([op.emailId], op.patch, op.accountId);
    case 'mailboxes':
      return setEmailMailboxes(op.emailId, op.mailboxIds, op.accountId);
    case 'archive': {
      // The foldering needs the account's current folder list; read it from
      // the email store lazily (it imports this module, so no static import).
      const stay = stayInLogin(jmapClient);
      const login = useOutboxStore.getState().activeAccountId;
      const { useEmailStore } = await import('./email-store');
      stay();
      // The stores go to another account before the client does.
      if (useOutboxStore.getState().activeAccountId !== login) throw new LoginMovedError();
      const all = useEmailStore.getState().mailboxes;
      const scoped = all
        .filter((m) => (op.accountId ? m.isShared && m.accountId === op.accountId : !m.isShared))
        .map((m) => (m.isShared
          ? { ...m, id: m.originalId ?? m.id, parentId: m.parentId ? unprefixMailboxId(m.parentId, m.accountId) : m.parentId }
          : m));
      await archiveEmails(
        [{ id: op.emailId, receivedAt: op.receivedAt }],
        op.archiveMailboxId,
        op.mode,
        scoped,
        op.accountId,
      );
      return;
    }
    case 'destroy':
      return destroyEmails([op.emailId], op.accountId);
  }
}

// A move-like op replaces the whole mailboxIds map; `mailboxes` and `archive`
// therefore coalesce with each other (the latest wins).
function opFamily(op: OutboxOp): string {
  return op.kind === 'archive' ? 'mailboxes' : op.kind;
}

// A queue with `op` added.
function withOp(queue: OutboxEntry[], op: OutboxOp): OutboxEntry[] {
  // Message identity is (account, id): JMAP ids are only unique within an
  // account, and the queue can hold ops for shared accounts alongside own.
  const sameMessage = (other: OutboxOp) =>
    other.emailId === op.emailId && other.accountId === op.accountId;
  const added: OutboxEntry = { id: generateUUID(), op, createdAt: Date.now(), attempts: 0 };

  if (op.kind === 'destroy') {
    // Destroy is terminal — drop any pending edits for this message and
    // append the destroy so it runs last.
    return [...queue.filter((e) => !sameMessage(e.op)), added];
  }
  // A queued destroy wins; further edits to a doomed message are pointless.
  if (queue.some((e) => sameMessage(e.op) && e.op.kind === 'destroy')) return queue;
  // Coalesce: replace any pending op of the same family for this message
  // (full-state replace makes the latest one authoritative; keyword
  // patches merge, the later value winning per keyword). Keep its
  // position so creation order is preserved for replay.
  const idx = queue.findIndex((e) => sameMessage(e.op) && opFamily(e.op) === opFamily(op));
  if (idx < 0) return [...queue, added];
  const prev = queue[idx].op;
  const merged: OutboxOp = prev.kind === 'keywords' && op.kind === 'keywords'
    ? { ...op, patch: { ...prev.patch, ...op.patch } }
    : op;
  const entries = [...queue];
  entries[idx] = { ...entries[idx], op: merged, attempts: 0, lastError: undefined };
  return entries;
}

let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
/**
 * A flush was asked for while one ran (a message queued or retried then):
 * the running one works from lists it took when it started, so another
 * follows it.
 */
let flushAgain = false;

// Reads of a bucket from storage. A read still running when the account
// changes or its queue is cleared must not put the old entries back, so
// each one carries the epoch it started in; callers of the same account
// share the read in flight.
let loadEpoch = 0;
let bucketLoad: { accountId: string; epoch: number; promise: Promise<void> } | null = null;

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry(): void {
  clearRetry();
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 3 ** retryAttempt);
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void useOutboxStore.getState().flush();
  }, delay);
}

// Whether the JMAP client serves the account (username@host) whose queue it
// is. The client moves to an account being added or switched to before the
// auth store moves the queue, and it serves no account while it loads one.
// An op replayed through another account's session names the message by an
// id that account may use for another one: own-mail ops take the client's
// primary account.
function clientServes(accountId: string | null): boolean {
  if (!accountId || !jmapClient.isConnected) return false;
  const { username, serverUrl } = jmapClient;
  return !!username && !!serverUrl && generateAccountId(username, serverUrl) === accountId;
}

// How often each account's queue was dropped (signed out, another server
// behind it): what was on its way before that must not come back after it.
const drops = new Map<string, number>();
const dropsOf = (accountId: string) => drops.get(accountId) ?? 0;
const noteDrop = (accountId: string) => { drops.set(accountId, dropsOf(accountId) + 1); };

// Changes to the stored queue of an account that isn't attached, one after
// another so none overwrites the one before.
let storedChanges: Promise<void> = Promise.resolve();

/**
 * Adds to the queue of `accountId` whether it is attached or not. `attached`
 * runs when it is; otherwise `stored` reads and writes its stored queue. The
 * read comes first, so the account can still be attached during it.
 */
function changeQueueOf<T>(
  accountId: string,
  read: () => Promise<T>,
  attached: () => void,
  stored: (queue: T) => Promise<void>,
): Promise<void> {
  const before = dropsOf(accountId);
  const isAttached = () => useOutboxStore.getState().activeAccountId === accountId;
  if (isAttached()) {
    attached();
    return Promise.resolve();
  }
  storedChanges = storedChanges.then(async () => {
    const queue = await read();
    if (dropsOf(accountId) !== before) return;
    if (isAttached()) attached();
    else await stored(queue);
  }).catch((err) => {
    console.warn('[outbox] could not keep an action for its account', err);
  });
  return storedChanges;
}

/** Queue ops for the login they were made in, also when another one is attached now. */
function enqueueFor(accountId: string, ops: OutboxOp[]): Promise<void> {
  return changeQueueOf(
    accountId,
    () => load(accountId),
    () => {
      const store = useOutboxStore.getState();
      for (const op of ops) store.enqueue(op);
      void store.flush();
    },
    (queue) => AsyncStorage.setItem(storageKey(accountId), JSON.stringify(ops.reduce(withOp, queue))),
  );
}

// Run `change` on the attached queue, once it is read when it isn't yet.
function onceHydrated(change: () => void, again: () => unknown): void {
  const store = useOutboxStore.getState();
  if (store.hydrated) change();
  else void store.hydrate().then(again);
}

/**
 * Change the queued messages of `accountId`, attached or not: an attempt can
 * end after the app went to another account, and the message has to leave its
 * queue all the same. `change` gives the list back as it is to change nothing.
 */
function changeSends(
  accountId: string,
  change: (sends: QueuedSend[]) => QueuedSend[],
  onError: (err: unknown) => void = reportStorageFailure,
): Promise<boolean> {
  const generation = dropsOf(accountId);
  let releaseBusy: ((err: unknown) => void) | null = null;
  return sendLane(accountId, async () => {
    const store = useOutboxStore.getState();
    const attached = store.activeAccountId === accountId && store.hydrated;
    // An empty view may mean hydration failed. Never replace an unreadable queue.
    const before = attached && store.sends.length ? store.sends : await readSends(sendsKey(accountId));
    if (dropsOf(accountId) !== generation) return false;
    const sends = change(before);
    if (sends === before) return false;
    // If a busy entry (sending / takingBack) is leaving that state and disk
    // rejects the update, release it in memory so controls aren't wedged until restart.
    const stuckIds = new Set(
      before
        .filter((s) => (s.status === 'sending' || s.takingBack) && !sends.some((n) => n === s))
        .map((s) => s.id),
    );
    if (attached && stuckIds.size > 0) {
      releaseBusy = (err: unknown) => {
        if (dropsOf(accountId) !== generation) return;
        const current = useOutboxStore.getState();
        if (current.activeAccountId !== accountId) return;
        const reason = err instanceof Error ? err.message : String(err);
        useOutboxStore.setState({
          sends: current.sends.map((s) => {
            if (!stuckIds.has(s.id) || (s.status !== 'sending' && !s.takingBack)) return s;
            const next = sends.find((n) => n.id === s.id);
            if (next && next.status !== 'sending' && !next.takingBack) return next;
            return {
              ...s,
              status: 'failed' as const,
              takingBack: undefined,
              maybeSent: s.maybeSent || s.status === 'sending',
              lastError: reason,
            };
          }),
        });
      };
    }
    await writeSends(sendsKey(accountId), sends);
    releaseBusy = null;
    if (dropsOf(accountId) !== generation) return false;
    if (attached && useOutboxStore.getState().activeAccountId === accountId) useOutboxStore.setState({ sends });
    return true;
  }).catch((err) => {
    releaseBusy?.(err);
    onError(err);
    return false;
  });
}

// Revert the optimistic edit the dropped op stood for: re-read the list.
async function refreshAfterDrop(): Promise<void> {
  try {
    const { useEmailStore } = await import('./email-store');
    const store = useEmailStore.getState();
    await Promise.all([store.fetchMailboxes(), store.refreshEmails()]);
  } catch (err) {
    console.warn('[outbox] refresh after drop failed', err);
  }
}

// Load the attached account's bucket, or join the read already under way.
function loadBucket(accountId: string): Promise<void> {
  if (bucketLoad && bucketLoad.accountId === accountId && bucketLoad.epoch === loadEpoch) {
    return bucketLoad.promise;
  }
  const epoch = ++loadEpoch;
  // Start the mutation reads immediately, before any early enqueue can persist.
  const ops = Promise.all([load(accountId), load(accountId, FAILED_SUFFIX)]);
  const promise = sendLane(accountId, async () => {
    const [[entries, failed], sends] = await Promise.all([ops, loadSends(accountId)]);
    const store = useOutboxStore.getState();
    if (epoch !== loadEpoch || store.activeAccountId !== accountId) return;
    // Ops the user made while the bucket was loading go after the stored
    // ones, and the stored list is written again with them: their persist
    // replaced it with only the new ops.
    const early = store.entries;
    const merged = early.length > 0 ? [...entries, ...early] : entries;
    useOutboxStore.setState({ entries: merged, failed, sends, hydrated: true });
    if (early.length > 0) persist(accountId, merged);
  }).finally(() => {
    if (bucketLoad?.promise === promise) bucketLoad = null;
  });
  bucketLoad = { accountId, epoch, promise };
  return promise;
}

export const useOutboxStore = create<OutboxState>((set, get) => ({
  activeAccountId: null,
  entries: [],
  failed: [],
  sends: [],
  hydrated: false,
  flushing: false,
  paused: false,
  resumed: false,

  setAccount: async (accountId) => {
    const state = get();
    if (state.activeAccountId === accountId) {
      if (!state.hydrated) await get().hydrate();
      set({ paused: false });
      return;
    }
    clearRetry();
    retryAttempt = 0;
    // Each attach reads the bucket afresh; a read from before is dropped.
    loadEpoch += 1;
    set({ activeAccountId: accountId, entries: [], failed: [], sends: [], hydrated: false, paused: false, resumed: false });
    if (accountId) {
      await loadBucket(accountId);
    } else {
      set({ hydrated: true });
    }
  },

  resume: async (accountId) => {
    // An older sign-in or switch that ends after a newer one began must not
    // take the queue over for the account it was after.
    if (get().activeAccountId !== accountId) return;
    await get().setAccount(accountId);
    // Another account may have been attached while this one loaded.
    if (get().activeAccountId !== accountId) return;
    set({ resumed: true, paused: false });
    await get().flush();
  },

  suspend: () => {
    const { activeAccountId, resumed } = get();
    clearRetry();
    set({ resumed: false });
    return resumed ? activeAccountId : null;
  },

  hydrate: async () => {
    const state = get();
    if (state.hydrated) return;
    const accountId = state.activeAccountId;
    if (!accountId) {
      set({ hydrated: true });
      return;
    }
    await loadBucket(accountId);
  },

  enqueue: (op) => {
    const accountId = get().activeAccountId;
    if (!accountId) {
      console.warn('[outbox] enqueue with no active account; dropping op', op.kind);
      return;
    }
    const queue = get().entries;
    const entries = withOp(queue, op);
    if (entries === queue) return;

    set({ entries });
    persist(accountId, entries);
  },

  count: () => get().entries.length,

  pendingForEmail: (emailId) => get().entries.filter((e) => e.op.emailId === emailId),

  flush: async () => {
    if (get().flushing) {
      flushAgain = true;
      return;
    }
    if (get().paused || !get().resumed || !get().hydrated) return;
    const accountId = get().activeAccountId;
    if (!accountId) return;
    // Drafts a composer kept on the device while the server couldn't take
    // them (lib/compose-rescue) go to Drafts now.
    if (clientServes(accountId) && useNetworkStore.getState().online) void saveRescuedDrafts(accountId);
    void reportUnfinishedBcc(accountId);
    if (get().entries.length === 0 && !hasWaitingSends()) return;
    // Need a live client that's actually serving this account, and a network.
    if (!clientServes(accountId)) return;
    if (!useNetworkStore.getState().online) return;

    set({ flushing: true });
    flushAgain = false;
    let brokeTransient = false;
    // The server refused an op it gets asked again: it may only have been
    // unable to for the moment.
    let refused = false;
    let dropped = false;
    // An entry that took on a later edit while its op was out runs again.
    let changedInFlight = false;
    try {
      // Process oldest-first so dependent moves replay in the order they were
      // made. We snapshot the order but re-read the live list each iteration,
      // since a concurrent enqueue may have coalesced/removed entries.
      const ordered = [...get().entries].sort((a, b) => a.createdAt - b.createdAt);

      for (const snapshot of ordered) {
        if (get().activeAccountId !== accountId) break;     // account switched
        if (!get().resumed) break;                           // another account signing in
        if (!useNetworkStore.getState().online) break;       // went offline
        // The client can move on while an op is in flight: to an account
        // being added, before the queue moves with it.
        if (!clientServes(accountId)) break;

        const entry = get().entries.find((e) => e.id === snapshot.id);
        if (!entry) continue;                                // removed/coalesced

        try {
          try {
            await runOp(entry.op);
          } catch (err) {
            // The message was deleted elsewhere while the op waited: there
            // is nothing left to apply it to, so it is done, not failed.
            if (!(isJMAPSetError(err) && err.type === 'notFound')) throw err;
          }
          // An edit queued meanwhile was merged into this entry (an Undo of
          // the star being sent): dropping the entry would lose it.
          if (!removeEntry(accountId, entry.id, entry.op)) changedInFlight = true;
          retryAttempt = 0;
        } catch (err) {
          if (get().activeAccountId !== accountId) break;
          if (isAuthError(err)) {
            // Revoked password / expired session: nothing will succeed until
            // the user signs in again. Keep the queue and stop trying.
            recordError(accountId, entry.id, err, false);
            set({ paused: true });
            break;
          }
          if (isTransientNetworkError(err)) {
            // Connectivity blip — stop and retry with back-off.
            recordError(accountId, entry.id, err, false);
            brokeTransient = true;
            break;
          }
          // Server rejected it. Count the attempt; park it in `failed` once
          // we've given up so one bad op can't block everything behind it.
          const attempts = (entry.attempts ?? 0) + 1;
          if (attempts >= MAX_ATTEMPTS) {
            console.warn('[outbox] parking op after repeated failures', entry.op.kind, err);
            moveToFailed(accountId, entry.id, err);
            dropped = true;
          } else {
            recordError(accountId, entry.id, err, true);
            refused = true;
          }
        }
      }
      // Queued messages go after the mutation ops, and only while the
      // connection holds.
      if (!brokeTransient && !get().paused && hasWaitingSends()) {
        const result = await flushSends(accountId);
        if (result === 'transient') brokeTransient = true;
      }
    } finally {
      set({ flushing: false });
    }
    if (brokeTransient && (get().entries.length > 0 || hasWaitingSends())) scheduleRetry();
    else if (changedInFlight || flushAgain) void get().flush();
    else if (refused && get().activeAccountId === accountId && !get().paused) scheduleRetry();
    if (dropped) void refreshAfterDrop();
  },

  retryFailed: async () => {
    const accountId = get().activeAccountId;
    if (!accountId) return;
    const failed = get().failed;
    if (failed.length === 0) return;
    const entries = [
      ...get().entries,
      ...failed.map((e) => ({ ...e, attempts: 0, lastError: undefined })),
    ];
    set({ entries, failed: [], paused: false });
    persist(accountId, entries);
    persistFailed(accountId, []);
    await get().flush();
  },

  enqueueSend: async (payload, opts) => {
    const accountId = get().activeAccountId;
    if (!accountId) {
      console.warn('[outbox] enqueueSend with no active account');
      return null;
    }
    const send = newQueuedSend(generateUUID(), payload, Date.now(), !!opts?.maybeSent);
    const generation = dropsOf(accountId);
    await get().hydrate();
    if (get().activeAccountId !== accountId || !get().hydrated || generation !== dropsOf(accountId)) return null;
    // The composer reports a failed write and keeps its draft.
    if (!await changeSends(accountId, (sends) => [...sends, send], () => undefined)) return null;
    void get().flush();
    return send.id;
  },

  retrySend: async (id) => {
    const accountId = get().activeAccountId;
    const send = get().sends.find((s) => s.id === id);
    if (!accountId || !send || send.status !== 'failed' || send.takingBack) return;
    // The attempts start over; an unconfirmed one keeps its mark, so the
    // message is looked for first.
    if (!await updateSend(accountId, { ...send, status: 'queued', attempts: 0, lastError: undefined }, send)) return;
    if (get().activeAccountId !== accountId) return;
    set({ paused: false });
    await get().flush();
  },

  cancelSend: async (id, opts) => {
    const accountId = get().activeAccountId;
    const send = get().sends.find((s) => s.id === id);
    if (!accountId || !send || !canCancel(send)) return false;
    const gone = () => removeSend(accountId, id);
    // Nothing reached the server: a discard needs no lookup.
    if (!opts?.keepAsDraft && !send.maybeSent) return removeSend(accountId, id, send);
    // It leaves the queue only once it is taken back. Until then no flush
    // sends it, and an app killed meanwhile still has it.
    if (!await updateSend(accountId, { ...send, status: 'failed', takingBack: true, lastError: undefined }, send)) return false;
    const p = send.payload;
    // Each step only in the login whose Outbox the message is in, and only
    // while its ids still count (forgetServer).
    const inLogin = stayInLogin(jmapClient, accountId);
    const before = dropsOf(accountId);
    const stay = () => {
      inLogin();
      if (dropsOf(accountId) !== before) throw new Error('The mail server changed');
    };
    try {
      let unconfirmedTakeBack = false;
      // An attempt that may have reached the server is looked for first, as
      // before a resend: a message that went out must not come back as a
      // draft. One the server still holds for later (a "send later") is
      // cancelled there, or it would go out all the same.
      if (send.maybeSent) {
        const [{ takeBackQueuedSend }, { useEmailStore }] = await Promise.all([
          import('../api/queued-send'),
          import('./email-store'),
        ]);
        const mailboxes = useEmailStore.getState().mailboxes;
        stay();
        const found = await takeBackQueuedSend(send, mailboxes);
        let released = found.kind === 'released';
        if (found.kind === 'notSent' && found.unconfirmed) unconfirmedTakeBack = true;
        if (found.kind === 'held') {
          const [{ cancelScheduledToDrafts }, { cancelScheduledSend }, { JMAPSetError }] = await Promise.all([
            import('../lib/compose-scheduled'),
            import('../api/email'),
            import('../api/jmap-result'),
          ]);
          stay();
          try {
            if (opts?.keepAsDraft) {
              const { inDrafts } = await cancelScheduledToDrafts(found, mailboxes, jmapClient.accountId, stay);
              void notifySendCancelled(inDrafts ? 'drafts' : 'notMoved');
            } else {
              await cancelScheduledSend(found.emailSubmissionId, found.accountId);
              void notifySendCancelled('sent');
            }
            return gone();
          } catch (err) {
            // The server refused the cancel: it let the message go meanwhile.
            if (!(err instanceof JMAPSetError)) throw err;
            released = true;
          }
        }
        if (released) {
          flagOriginal(accountId, send);
          void notifyAlreadySent(send);
          return gone();
        }
      }
      if (!opts?.keepAsDraft) {
        if (unconfirmedTakeBack) void notifyMaybeSent(send);
        return gone();
      }
      const draftsMailboxId = p.draftsMailboxId ?? await ownDraftsFolder();
      const { saveDraftVersion } = await import('../api/email');
      stay();
      await saveDraftVersion(p.outgoing, draftsMailboxId, p.draftId, undefined, p.draftAccountId);
      if (unconfirmedTakeBack) void notifyMaybeSent(send);
      return gone();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await changeSends(accountId, (sends) => (
        sends.some((s) => s.id === id)
          ? sends.map((s) => (s.id === id ? { ...s, status: 'failed', takingBack: undefined, lastError: message } : s))
          : sends
      ));
      return false;
    }
  },

  discardFailed: () => {
    const accountId = get().activeAccountId;
    set({ failed: [] });
    if (accountId) persistFailed(accountId, []);
  },

  clear: async () => {
    const accountId = get().activeAccountId;
    clearRetry();
    set({ entries: [], failed: [], sends: [] });
    if (accountId) {
      noteDrop(accountId);
      await AsyncStorage.removeItem(storageKey(accountId)).catch(() => undefined);
      await AsyncStorage.removeItem(storageKey(accountId) + FAILED_SUFFIX).catch(() => undefined);
      await sendLane(accountId, () => clearSends(sendsKey(accountId))).catch(reportStorageFailure);
    }
  },

  clearAccount: async (accountId) => {
    noteDrop(accountId);
    const state = get();
    const loaded = state.activeAccountId === accountId && state.hydrated;
    let dropped = loaded ? state.entries.length + state.failed.length + state.sends.length : 0;
    if (state.activeAccountId === accountId) {
      clearRetry();
      // A read of the bucket still under way must not bring the ops back.
      loadEpoch += 1;
      set({ entries: [], failed: [], sends: [], hydrated: true });
    }
    if (!loaded) {
      const [entries, failed, sends] = await Promise.all([
        load(accountId), load(accountId, FAILED_SUFFIX), loadSends(accountId),
      ]);
      dropped = entries.length + failed.length + sends.length;
    }
    await AsyncStorage.removeItem(storageKey(accountId)).catch(() => undefined);
    await AsyncStorage.removeItem(storageKey(accountId) + FAILED_SUFFIX).catch(() => undefined);
    await sendLane(accountId, () => clearSends(sendsKey(accountId))).catch(reportStorageFailure);
    return dropped;
  },

  forgetServer: async (accountId) => {
    noteDrop(accountId);
    const attached = () => get().activeAccountId === accountId;
    const [entries, failed] = attached() && get().hydrated
      ? [get().entries, get().failed]
      : await Promise.all([load(accountId), load(accountId, FAILED_SUFFIX)]);
    if (attached()) {
      clearRetry();
      // A read of the bucket still under way must not bring the ops back.
      if (!get().hydrated) loadEpoch += 1;
      set({ entries: [], failed: [] });
    }
    await AsyncStorage.removeItem(storageKey(accountId));
    await AsyncStorage.removeItem(storageKey(accountId) + FAILED_SUFFIX);
    if (attached()) await get().hydrate();
    // On the device before the new server is recorded.
    await changeSends(accountId, (sends) => (sends.length ? sends.map(withoutServerIds) : sends), (err) => { throw err; });
    return entries.length + failed.length;
  },
}));

/** How much waits in an account's queue on the device, loaded or not. */
export async function queuedIn(accountId: string): Promise<{ sends: number; changes: number }> {
  const [entries, failed, sends] = await Promise.all([
    load(accountId), load(accountId, FAILED_SUFFIX), loadSends(accountId),
  ]);
  return { sends: sends.length, changes: entries.length + failed.length };
}

// ── Internal helpers that mutate+persist the live list ──────────────────────

/**
 * Drops a replayed entry, also when its account isn't attached any more: left
 * in the stored queue, it would run a second time later. Only while the entry
 * still holds the op that was `sent`: one an enqueue coalesced into while it
 * was out stays, and false says so.
 */
function removeEntry(accountId: string, id: string, sent: OutboxOp): boolean {
  // By value: a queue read again from storage holds other objects.
  const done = (e: OutboxEntry) => e.id === id && JSON.stringify(e.op) === JSON.stringify(sent);
  let changed = false;
  void changeQueueOf(
    accountId,
    () => load(accountId),
    () => onceHydrated(() => {
      const before = useOutboxStore.getState().entries;
      const entries = before.filter((e) => !done(e));
      changed = entries.some((e) => e.id === id);
      if (entries.length === before.length) return;
      useOutboxStore.setState({ entries });
      persist(accountId, entries);
    }, () => removeEntry(accountId, id, sent)),
    async (queue) => {
      const entries = queue.filter((e) => !done(e));
      if (entries.length < queue.length) await AsyncStorage.setItem(storageKey(accountId), JSON.stringify(entries));
    },
  );
  return !changed;
}

// ── Queued messages ─────────────────────────────────────────────────────────

function hasWaitingSends(): boolean {
  return useOutboxStore.getState().sends.some((s) => s.status === 'queued');
}

function updateSend(accountId: string, next: QueuedSend, expected?: QueuedSend): Promise<boolean> {
  return changeSends(accountId, (sends) => (
    // The message itself as the queue has it: its ids can have been dropped
    // during the attempt (forgetServer).
    sends.some((s) => s.id === next.id && (!expected || s === expected))
      ? sends.map((s) => (s.id === next.id ? { ...next, payload: s.payload } : s))
      : sends
  ));
}

function removeSend(accountId: string, id: string, expected?: QueuedSend): Promise<boolean> {
  return changeSends(accountId, (sends) => (
    sends.some((s) => s.id === id && (!expected || s === expected)) ? sends.filter((s) => s.id !== id) : sends
  ));
}

/** The login's own Drafts folder as the server has it now, for a message that names none. */
async function ownDraftsFolder(): Promise<string> {
  const { getMailboxes } = await import('../api/email');
  const drafts = (await getMailboxes()).find((m) => m.role === 'drafts');
  if (!drafts) throw new Error('No Drafts folder');
  return drafts.id;
}

/**
 * Send the waiting messages, oldest first. 'transient' when the connection
 * broke (or an answer never came), so the flush retries with back-off.
 */
async function flushSends(accountId: string): Promise<'done' | 'transient'> {
  const waiting = useOutboxStore.getState().sends
    .filter((s) => s.status === 'queued')
    .sort((a, b) => a.createdAt - b.createdAt);
  if (waiting.length === 0) return 'done';
  const [{ runQueuedSend }, { useEmailStore }] = await Promise.all([
    import('../api/queued-send'),
    import('./email-store'),
  ]);
  for (const snapshot of waiting) {
    const store = useOutboxStore.getState();
    if (store.activeAccountId !== accountId || !store.resumed || store.paused) break;
    if (!useNetworkStore.getState().online || !clientServes(accountId)) break;
    const current = store.sends.find((s) => s.id === snapshot.id);
    if (!current || current.status !== 'queued') continue;     // cancelled or retried meanwhile

    const blockedReason = checkRegisteredOutboxPolicy(current);
    if (blockedReason) {
      // Nothing was asked now: an earlier attempt can still have gone out.
      const next = { ...afterFailure(current, 'refused', blockedReason), maybeSent: current.maybeSent };
      await updateSend(accountId, next);
      void notifyQueuedSendFailed(next, blockedReason);
      continue;
    }

    // Marked before the request leaves: from here on it may reach the server.
    const started = startAttempt(current);
    const before = dropsOf(accountId);
    if (!await updateSend(accountId, started, current)) return 'transient';
    const active = useOutboxStore.getState();
    if (dropsOf(accountId) !== before || active.activeAccountId !== accountId || !active.resumed || !clientServes(accountId)) {
      if (dropsOf(accountId) === before) await updateSend(accountId, current);
      break;
    }
    try {
      const outcome = await runQueuedSend(current, useEmailStore.getState().mailboxes);
      await removeSend(accountId, current.id);
      retryAttempt = 0;
      void afterQueuedSend(accountId, dropsOf(accountId) === before ? started : withoutServerIds(started), outcome);
    } catch (err) {
      const kind = classifySendFailure(err, isTransientNetworkError);
      const message = err instanceof Error ? err.message : String(err);
      const next = afterFailure(started, kind, message);
      // Turned away now says nothing about an attempt before this one.
      if (kind === 'auth' && current.maybeSent) next.maybeSent = true;
      // Another server can't be asked whether this one took it (withoutServerIds).
      if (next.maybeSent && dropsOf(accountId) !== before) next.status = 'failed';
      await updateSend(accountId, next);
      // Refused, or unconfirmed too often: it waits for the user now, and
      // nothing retries it, so say so whatever the reason.
      if (next.status === 'failed') void notifyQueuedSendFailed(started, message);
      if (kind === 'auth') {
        // Not the queue of an account opened meanwhile.
        if (useOutboxStore.getState().activeAccountId === accountId) useOutboxStore.setState({ paused: true });
        break;
      }
      if (kind === 'offline' || kind === 'unconfirmed') return 'transient';
      // Refused: the others go on.
    }
  }
  return 'done';
}

type QueuedSendOutcomeLike = { kind: 'sent'; result: { refusedRecipients?: Array<{ email: string }> } } | { kind: 'alreadySent' };

// Flag the message a sent one replied to or forwarded, in the login it was
// sent from: the app can be on another one by now.
function flagOriginal(login: string, send: QueuedSend): void {
  const original = send.payload.original;
  if (!original) return;
  applyOrQueue({
    kind: 'keywords',
    emailId: original.emailId,
    accountId: original.accountId,
    patch: replyKeywordPatch(original.keyword, useSettingsStore.getState().markReadOnReply !== false),
  }, undefined, login).catch(() => undefined);
}

// Flag the original and say the message went. Lazy imports: these pull in
// the UI stores, which the queue itself doesn't need.
async function afterQueuedSend(login: string, send: QueuedSend, outcome: QueuedSendOutcomeLike): Promise<void> {
  flagOriginal(login, send);
  try {
    const [{ toast }, { useLocaleStore }, { partlyRefusedWarning }] = await Promise.all([
      import('./toast-store'), import('./locale-store'), import('../lib/send-failure-message'),
    ]);
    const t = useLocaleStore.getState().t;
    const refused = outcome.kind === 'sent' ? outcome.result.refusedRecipients ?? [] : [];
    if (refused.length > 0) {
      const { title, message } = partlyRefusedWarning(refused as Parameters<typeof partlyRefusedWarning>[0], t);
      toast.warning(title, { message, duration: 10_000 });
    } else {
      toast.success(t('outbox.sent', 'Message from the Outbox sent'), { message: send.payload.outgoing.subject || undefined });
    }
  } catch (err) {
    console.warn('[outbox] could not report a queued send', err);
  }
}

/** A draft kept on the device, encrypted to the own key for the server. Rejects without a key: the draft stays. */
async function sealKeptDraft(login: string, outgoing: OutgoingEmail, mode: SecureMode, jmapAccountId?: string): Promise<OutgoingEmail> {
  const [{ DraftSealer }, { draftKeyFor }, { useLocaleStore }] = await Promise.all([
    import('../lib/crypto/sealed-draft'), import('../lib/crypto/keyring'), import('./locale-store'),
  ]);
  const inLogin = async <T>(work: () => Promise<T>): Promise<T> => {
    if (!clientServes(login)) throw new Error('Account switched');
    return work();
  };
  const key = draftKeyFor(mode, outgoing.from[0]?.email ?? '');
  if (!key) throw new Error('No key to encrypt the draft to');
  const note = useLocaleStore.getState().t('email_composer.draft_encrypted_note', 'Encrypted draft. Open it in Bulwark with your key unlocked.');
  const { sealed } = await new DraftSealer().seal(outgoing, { key, accountId: jmapAccountId, note }, {
    fetchBlob: (...args) => inLogin(async () => (await import('../lib/email-export')).fetchBlobBytes(...args)),
    upload: (...args) => inLogin(async () => (await import('../api/blob')).uploadBytes(...args)),
  });
  return sealed;
}

/** Save the drafts composers kept on the device (lib/compose-rescue) and say where they went. */
async function saveRescuedDrafts(accountId: string): Promise<void> {
  try {
    const { flushRescuedDrafts, rescuedDrafts } = await import('../lib/compose-rescue');
    if ((await rescuedDrafts(accountId)).length === 0) return;
    const { saveDraftVersion } = await import('../api/email');
    const before = dropsOf(accountId);
    await flushRescuedDrafts(accountId, {
      save: async (draft) => {
        // The client moved on to another account meanwhile.
        if (!clientServes(accountId)) throw new Error('Account switched');
        const draftsMailboxId = draft.draftsMailboxId ?? await ownDraftsFolder();
        if (!clientServes(accountId)) throw new Error('Account switched');
        // Read with the ids of a server that may be gone: the next flush reads it again.
        if (dropsOf(accountId) !== before) throw new Error('The mail server changed');
        const outgoing = draft.encrypt ? await sealKeptDraft(accountId, draft.outgoing, draft.encrypt, draft.jmapAccountId) : draft.outgoing;
        if (!clientServes(accountId)) throw new Error('Account switched');
        // An implicit draft owner is the login, even when From moved to a group.
        const previousAccountId = draft.previousDraftAccountId
          ?? (draft.previousDraftId && draft.jmapAccountId ? jmapClient.accountId : undefined);
        const saved = await saveDraftVersion(
          outgoing,
          draftsMailboxId,
          draft.previousDraftId,
          draft.jmapAccountId,
          previousAccountId,
        );
        if (draft.encrypt && saved.previousLeft && clientServes(accountId)) {
          const { removeReadableDraft } = await import('../lib/readable-draft');
          await removeReadableDraft(saved, draft.previousDraftId, previousAccountId);
        }
        return saved;
      },
      saved: () => {
        void (async () => {
          const [{ toast }, { useLocaleStore }] = await Promise.all([import('./toast-store'), import('./locale-store')]);
          const t = useLocaleStore.getState().t;
          toast.info(t('email_composer.rescued_draft_title', 'Saved to Drafts'), {
            message: t('email_composer.rescued_draft_body', "A message you were writing couldn't be saved earlier. It is in Drafts now."),
          });
        })().catch(() => undefined);
      },
    });
  } catch (err) {
    console.warn('[outbox] could not save kept drafts', err);
  }
}

/** Say which Bcc recipients may not have their copy of an encrypted message, because the app was killed while sending. */
async function reportUnfinishedBcc(accountId: string): Promise<void> {
  try {
    const { takeUnfinishedBcc } = await import('../lib/compose-rescue');
    const sends = await takeUnfinishedBcc(accountId);
    if (sends.length === 0) return;
    const [{ Alert }, { useLocaleStore }, { missedBccNotice }] = await Promise.all([
      import('react-native'), import('./locale-store'), import('../lib/bcc-copy-actions'),
    ]);
    for (const { subject, recipients } of sends) {
      const { title, message } = missedBccNotice(recipients.map((recipient) => ({ recipient, unconfirmed: true })), useLocaleStore.getState().t);
      Alert.alert(title, [subject, message].filter(Boolean).join('\n\n'));
    }
  } catch (err) {
    console.warn('[outbox] could not report unfinished Bcc copies', err);
  }
}

/**
 * Taking back a message the server held for later: the held send was
 * cancelled. Its copy went back to Drafts, stayed in Sent because the move
 * failed, or stays in Sent on a discard.
 */
async function notifySendCancelled(where: 'drafts' | 'notMoved' | 'sent'): Promise<void> {
  try {
    const [{ toast }, { useLocaleStore }] = await Promise.all([import('./toast-store'), import('./locale-store')]);
    const t = useLocaleStore.getState().t;
    if (where === 'drafts') {
      toast.info(t('scheduled.send_cancelled', 'Send cancelled'), {
        message: t('scheduled.cancel_to_drafts_body', 'The message will not be sent. It goes back to your Drafts.'),
      });
    } else if (where === 'notMoved') {
      toast.info(t('scheduled.cancelled_not_moved', 'Send cancelled, but not moved to Drafts'), {
        message: t('scheduled.cancelled_not_moved_body', 'The message will not be sent. It is still in Sent.'),
      });
    } else {
      toast.info(t('scheduled.send_cancelled', 'Send cancelled'), {
        message: t('scheduled.cancel_body', 'The message will not be delivered. A copy stays in your Sent folder.'),
      });
    }
  } catch (err) {
    console.warn('[outbox] could not report a cancelled send', err);
  }
}

/** Taking back a message found to have gone out already: nothing became a draft. */
async function notifyAlreadySent(send: QueuedSend): Promise<void> {
  try {
    const [{ toast }, { useLocaleStore }] = await Promise.all([import('./toast-store'), import('./locale-store')]);
    const t = useLocaleStore.getState().t;
    toast.info(t('outbox.already_sent', 'This message was already sent'), {
      message: send.payload.outgoing.subject || undefined,
    });
  } catch (err) {
    console.warn('[outbox] could not report an already sent message', err);
  }
}

/** Taking back a message whose earlier attempt left an unsubmitted draft: a pruned submission can't be ruled out. */
async function notifyMaybeSent(send: QueuedSend): Promise<void> {
  try {
    const [{ toast }, { useLocaleStore }] = await Promise.all([import('./toast-store'), import('./locale-store')]);
    const t = useLocaleStore.getState().t;
    toast.warning(t('email_composer.send_timeout_title', 'No answer from the server'), {
      message: [
        send.payload.outgoing.subject,
        t('email_composer.send_timeout_body', 'The message may already have gone out. Check your Sent folder before sending it again.'),
      ].filter(Boolean).join(': '),
      duration: 10_000,
    });
  } catch (err) {
    console.warn('[outbox] could not warn about an unclear send', err);
  }
}

async function notifyQueuedSendFailed(send: QueuedSend, message: string): Promise<void> {
  try {
    const [{ toast }, { useLocaleStore }] = await Promise.all([import('./toast-store'), import('./locale-store')]);
    const t = useLocaleStore.getState().t;
    toast.error(t('outbox.send_failed', 'A message in the Outbox could not be sent'), {
      message: [send.payload.outgoing.subject, message].filter(Boolean).join(': '),
    });
  } catch (err) {
    console.warn('[outbox] could not report a failed queued send', err);
  }
}

function moveToFailed(accountId: string, id: string, err: unknown): void {
  const store = useOutboxStore.getState();
  if (store.activeAccountId !== accountId) return;
  const entry = store.entries.find((e) => e.id === id);
  const entries = store.entries.filter((e) => e.id !== id);
  const message = err instanceof Error ? err.message : String(err);
  const failed = entry
    ? [...store.failed, { ...entry, attempts: (entry.attempts ?? 0) + 1, lastError: message }]
    : store.failed;
  useOutboxStore.setState({ entries, failed });
  persist(accountId, entries);
  persistFailed(accountId, failed);
}

function recordError(accountId: string, id: string, err: unknown, incrementAttempt: boolean): void {
  const store = useOutboxStore.getState();
  if (store.activeAccountId !== accountId) return;
  const message = err instanceof Error ? err.message : String(err);
  const entries = store.entries.map((e) =>
    e.id === id
      ? { ...e, attempts: incrementAttempt ? (e.attempts ?? 0) + 1 : e.attempts, lastError: message }
      : e,
  );
  useOutboxStore.setState({ entries });
  persist(accountId, entries);
}

// ── Public entry points used by the email-store mutations ───────────────────

export interface ApplyResult {
  /** True when the op was deferred to the queue instead of running now. */
  queued: boolean;
}

// Run a batch of ops now when we're online and nothing is already queued for
// any of the affected messages; otherwise queue them for later replay. An
// optional `onlineRun` lets callers keep a richer single-round-trip online
// path (e.g. batch move) while still degrading to the idempotent primitives
// offline — which replay with the same semantics (an `archive` op re-applies
// the year/month foldering on replay).
//
// `madeIn` is the login the ops were made in (the attached one unless given):
// an action with several steps passes it to each, since the app can go to
// another account in between. They only ever run in that login and wait in
// its queue.
export async function applyOrQueueBatch(
  ops: OutboxOp[],
  onlineRun?: () => Promise<void>,
  madeIn?: string | null,
): Promise<ApplyResult> {
  if (ops.length === 0) return { queued: false };
  const store = useOutboxStore.getState();
  const login = madeIn ?? store.activeAccountId;
  // Until the auth store resumes the queue, the client may still serve the
  // account being left, or a server not yet checked: queue, replay later.
  // And only through the account whose messages these are.
  const online = useNetworkStore.getState().online
    && login === store.activeAccountId
    && clientServes(login)
    && !store.paused
    && store.resumed;
  const hasQueued = ops.some((op) =>
    store.entries.some((e) => e.op.emailId === op.emailId),
  );
  const before = login ? dropsOf(login) : 0;

  if (online && !hasQueued) {
    try {
      await (onlineRun ? onlineRun() : Promise.all(ops.map(runOp)).then(() => undefined));
      return { queued: false };
    } catch (err) {
      // A real server/validation error should bubble up exactly like before.
      // Only fall through to the queue when the failure is connectivity.
      if (!isTransientNetworkError(err)) throw err;
    }
  }

  // Nobody to queue for, or signed out while the request was out.
  if (!login || dropsOf(login) !== before) {
    console.warn('[outbox] no account to queue for; dropping', ops.length, 'op(s)');
    return { queued: true };
  }
  await enqueueFor(login, ops);
  return { queued: true };
}

export function applyOrQueue(
  op: OutboxOp,
  onlineRun?: () => Promise<void>,
  madeIn?: string | null,
): Promise<ApplyResult> {
  return applyOrQueueBatch([op], onlineRun, madeIn);
}
