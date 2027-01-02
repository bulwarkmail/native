// Reading and sending each login's own tags at its mail server (mirrors
// webmail stores/shared-tags-store.ts): per-login turns, `tried` persistence
// before requests, conflict retries, size backoff, push throttling, and
// sign-out / server-replacement cleanup.

import { jmapClient } from '../api/jmap-client';
import {
  MetadataChangedError,
  MetadataPatchError,
  MetadataRefusedError,
  MetadataTooLargeError,
  MetadataUnsupportedError,
} from '../api/bulwark-metadata';
import { DEFAULT_KEYWORDS, sameTags } from '../lib/keyword-types';
import {
  NO_OWN_TAGS,
  SHARED_TAGS_KEY,
  makesTag,
  markTried,
  planSharedTagsSave,
  readSharedTags,
  rebaseChanges,
  settleChanges,
  unmarkTried,
  type SharedTagChange,
  type StoredSharedTags,
} from '../lib/shared-tags';
import {
  belongsTo,
  forgetOwnTags,
  forgetOwnTagsForServer,
  latestKeys,
  normalizeServerUrl,
  onlyUnsent,
  updateOwnTagsAfterHydration,
} from '../lib/own-tags-storage';
import {
  NEW_OWN_ENTRY,
  combineRecordsForOwner,
  isUnsent,
  joinRecordWithMemory,
  printOf,
  withoutNewTags,
  type OwnTagsEntry,
} from '../lib/own-tags-records';
import { servedLoginOf } from '../lib/draft-login';
import { useAccountStore } from './account-store';
import { useNetworkStore } from './network-store';
import {
  ClientMovedError,
  clearOwnTagsClientForLogin,
  isSessionConfirmed,
  resolveOwnTagsClient,
  type OwnTagsClient,
} from './own-tags-client';
import {
  activeTagsLogin,
  doneKeys,
  entryOf,
  finish,
  getStoreEpoch,
  isAlive,
  joinPreConnectEntryWithDisk,
  loadOwnTagsRecordFromStorage,
  loginGen,
  newKey,
  ownerFor,
  preHydrationLogins,
  resolveOwnTagsFrom,
  setOwnEntry,
  tagPolicy,
  tellNoRoom,
  timeAfter,
  toldKeys,
  useKeywordsStore,
} from './keywords-state';

/** Own tags the server hasn't taken are tried again after this, then exponentially up to 30 min. */
export const UNSENT_RETRY_MS = 60_000;
/** Push-triggered reloads wait this long for quiet. */
export const PUSH_DEBOUNCE_MS = 5_000;
/** Pushes make a login's own tags be read at most this often: each new mail brings one. */
export const OWN_PUSH_READ_MS = 60_000;

const inflightOwn = new Map<string, Promise<void>>();
const turns = new Map<string, Promise<unknown>>();
const ownStates = new Map<string, Set<string>>();
const lastRead = new Map<string, Record<string, unknown>>();
const offers = new Map<string, { print: string; step: number }>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const retryDelays = new Map<string, number>();
const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastPushRead = new Map<string, number>();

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

const bytesRead = (loginId: string) => JSON.stringify(lastRead.get(loginId) ?? {}).length;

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
  const epoch = getStoreEpoch();

  const run = (async () => {
    await useKeywordsStore.getState().hydrate();
    if (!isAlive(loginId, gen, epoch)) return;
    if (!useNetworkStore.getState().online || !isSessionConfirmed(loginId)) return;
    let policy = tagPolicy(loginId);
    if (!policy.allowed && policy.settled) return;
    if (!policy.settled && !(options.openSide && policy.needsSession)) return;

    const { client, retryable } = await resolveOwnTagsClient(loginId, { openSide: options.openSide });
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
  const epoch = getStoreEpoch();
  await useKeywordsStore.getState().hydrate();
  if (!isAlive(loginId, gen, epoch)) return;
  if (!isUnsent(entryOf(loginId))) return;
  let policy = tagPolicy(loginId);
  if (!policy.allowed && policy.settled) return;
  if (!policy.settled && !(options?.openSide && policy.needsSession)) return;
  if (!useNetworkStore.getState().online || !isSessionConfirmed(loginId)) return;
  const { client, retryable } = await resolveOwnTagsClient(loginId, { openSide: options?.openSide });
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

export function clearMemoryForLogin(loginId: string, { bumpGen = true } = {}): void {
  if (bumpGen) loginGen.set(loginId, (loginGen.get(loginId) ?? 0) + 1);
  preHydrationLogins.delete(loginId);
  const retry = retryTimers.get(loginId);
  if (retry) clearTimeout(retry);
  const push = pushTimers.get(loginId);
  if (push) clearTimeout(push);
  for (const map of [inflightOwn, turns, ownStates, lastRead, doneKeys, toldKeys, offers, retryTimers, retryDelays, pushTimers, lastPushRead]) {
    map.delete(loginId);
  }
  clearOwnTagsClientForLogin(loginId);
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
      const joined = joinRecordWithMemory(loginId, owner, preHydrationMem, preDone, preTold, disk, DEFAULT_KEYWORDS, false, {});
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

export function resetSharedTagsStoreForTests(): void {
  for (const timer of retryTimers.values()) clearTimeout(timer);
  for (const timer of pushTimers.values()) clearTimeout(timer);
  for (const map of [inflightOwn, turns, ownStates, lastRead, offers, retryTimers, retryDelays, pushTimers, lastPushRead]) {
    map.clear();
  }
}
