// Background sync that fills the offline mail cache. Runs the discovery
// query (Email/query filtered by `after`) for the user's own account and
// every shared (group) account in the session, then fetches full bodies in
// batches, reporting progress to the offline-cache-store so the
// OfflineCacheBanner and the Settings screen can show live updates.

import { jmapClient } from '../api/jmap-client';
import { queryEmailsByFilter, getFullEmails, getEmailFlags } from '../api/email';
import { useOfflineCacheStore, cacheKey, otherAccountsCachedBytes } from '../stores/offline-cache-store';
import { t } from '../stores/locale-store';
import { isAccountAccessDenial, jmapErrorType } from '../api/jmap-result';
import type { Email } from '../api/types';
import { generateAccountId } from './account-utils';
import { offlineAccountBudgetMB, offlineScopeFor } from './offline-scope';

// The sync reads through the JMAP client and writes into the cache's loaded
// bucket. During an account switch the two name different accounts for a
// while (the stores switch first, then the client), so a sync goes on only
// while both are on the account it started for. When they are not, the
// progress on screen belongs to the other account and is left alone.
function onAccount(accountId: string): boolean {
  if (useOfflineCacheStore.getState().activeAccountId !== accountId) return false;
  const { username, serverUrl } = jmapClient;
  if (!username || !serverUrl) return false;
  return generateAccountId(username, serverUrl) === accountId;
}

// Approximate the on-disk size of a serialised Email so we can show "Y MB
// downloaded" without measuring AsyncStorage usage. Body values dominate; the
// envelope is small. Using JSON.stringify().length is correct in code-units
// not bytes, but it's close enough for a UI-facing estimate.
function approxSize(email: Email): number {
  try {
    return JSON.stringify(email).length;
  } catch {
    return 0;
  }
}

// Hard cap so a misconfigured "30 days" against a noisy account doesn't try
// to enumerate 100k messages. Shared accounts share the budget.
const DISCOVERY_LIMIT = 5000;
// Each Email/get request is bounded by the server's maxObjectsInGet. We
// further chunk to keep individual responses small (a 50-message response
// with full bodies + body values is already several MB).
const FETCH_CHUNK_FALLBACK = 25;

export interface RunOptions {
  days: number;
  /** Hard cap on the cache in megabytes; oldest mail is evicted to fit. */
  maxMB?: number;
}

interface SyncTarget {
  /** JMAP account override; undefined = the user's own account. */
  accountId?: string;
  ids: string[];
}

// The run under way, and the request that came in while it ran.
let running: Promise<void> | null = null;
let next: { opts: RunOptions; done: Promise<void> } | null = null;

/**
 * Fill the offline cache. A call while a sync runs stops that one at its
 * next chunk and starts afresh with the newest options once it has stopped:
 * the most recent intent wins.
 */
export function runOfflineSync(defaults: RunOptions): Promise<void> {
  if (!running) {
    running = syncOnce(defaults)
      .catch((err) => {
        console.warn('[offline-sync] sync failed:', err);
        const phase = useOfflineCacheStore.getState().sync.phase;
        if (phase === 'scanning' || phase === 'fetching') {
          useOfflineCacheStore.getState().setSyncState({
            phase: 'error',
            message: err instanceof Error ? err.message : 'Sync failed',
            finishedAt: Date.now(),
          });
        }
      })
      .finally(() => { running = null; });
    return running;
  }
  useOfflineCacheStore.getState().requestAbort();
  if (next) {
    next.opts = defaults;
    return next.done;
  }
  const queued: { opts: RunOptions; done: Promise<void> } = { opts: defaults, done: Promise.resolve() };
  queued.done = running.then(() => {
    next = null;
    return runOfflineSync(queued.opts);
  });
  next = queued;
  return queued.done;
}

async function syncOnce(defaults: RunOptions): Promise<void> {
  const cache = useOfflineCacheStore.getState();
  if (!cache.hydrated) await cache.hydrate();
  const account = useOfflineCacheStore.getState().activeAccountId;
  if (!account || !onAccount(account)) return;
  // The account's own window and total, under the organisation's caps;
  // `defaults` are the device-wide settings (lib/offline-scope).
  if (!cache.choicesHydrated) await cache.hydrateChoices();
  const offlineDefaults = { enabled: true, days: defaults.days, maxMB: defaults.maxMB ?? 0 };
  const scope = offlineScopeFor(account, offlineDefaults);
  if (!scope.enabled) return;
  const otherBytes = await otherAccountsCachedBytes(account);
  if (!onAccount(account)) return;
  const maxMB = offlineAccountBudgetMB(scope.maxMB, otherBytes);
  cache.resetSync();
  if (maxMB <= 0) {
    cache.setSyncState({
      phase: 'error',
      message: t(
        'offlineStorage.storage_full_text',
        'Bulwark has stopped saving mail here. Keep less mail or clear this account to make room.',
      ),
      finishedAt: Date.now(),
    });
    return;
  }
  const opts: RunOptions = { days: scope.days, maxMB };

  const startedAt = Date.now();
  cache.setSyncState({ phase: 'scanning', startedAt });

  const since = new Date(startedAt - opts.days * 24 * 60 * 60 * 1000).toISOString();

  // Own mail first, then each shared/group account. A shared account that
  // cannot be reached is skipped rather than failing the whole sync; the
  // own-account discovery failing is fatal as before.
  const targets: SyncTarget[] = [];
  try {
    targets.push({ accountId: undefined, ids: await queryEmailsByFilter({ after: since }, DISCOVERY_LIMIT) });
  } catch (err) {
    if (!onAccount(account)) return;
    cache.setSyncState({
      phase: 'error',
      message: err instanceof Error ? err.message : 'Discovery query failed',
      finishedAt: Date.now(),
    });
    return;
  }
  let budget = Math.max(0, DISCOVERY_LIMIT - targets[0].ids.length);
  // Shared accounts not asked, or that couldn't answer: their copies stay.
  const unanswered = new Set<string>();
  for (const acc of jmapClient.getSharedMailAccounts()) {
    if (budget <= 0) {
      unanswered.add(acc.id);
      continue;
    }
    try {
      const ids = await queryEmailsByFilter({ after: since }, budget, acc.id);
      targets.push({ accountId: acc.id, ids });
      budget -= ids.length;
    } catch (err) {
      console.warn('[offline-sync] shared account discovery failed:', acc.id, err);
      // One that refuses access is no longer shared.
      if (!isAccountAccessDenial(jmapErrorType(err))) unanswered.add(acc.id);
    }
  }
  // The ids found name messages of whichever account the client served.
  if (!onAccount(account)) return;

  // Drop entries from the cache that fell out of the lookback window — the
  // user expects the cache to track "the last X days", not grow forever.
  const keepSet = new Set<string>();
  for (const tgt of targets) for (const id of tgt.ids) keepSet.add(cacheKey(id, tgt.accountId));
  const staleByAccount = new Map<string | undefined, string[]>();
  for (const entry of Object.values(useOfflineCacheStore.getState().index.entries)) {
    const key = cacheKey(entry.id, entry.jmapAccountId);
    if (keepSet.has(key) || (entry.jmapAccountId && unanswered.has(entry.jmapAccountId))) continue;
    const list = staleByAccount.get(entry.jmapAccountId);
    if (list) list.push(entry.id); else staleByAccount.set(entry.jmapAccountId, [entry.id]);
  }
  for (const [accountId, ids] of staleByAccount) {
    if (!onAccount(account)) return;
    if (ids.length > 0) await cache.remove(ids, accountId);
  }
  if (!onAccount(account)) return;

  const total = targets.reduce((n, tgt) => n + tgt.ids.length, 0);
  cache.setSyncState({ phase: 'fetching', total, completed: 0, fetched: 0, bytes: 0 });

  // Skip already-cached ids — bodies on disk are immutable per messageId.
  const work = targets.map((tgt) => ({
    accountId: tgt.accountId,
    ids: tgt.ids.filter((id) => !cache.has(id, tgt.accountId)),
  }));
  const toFetchCount = work.reduce((n, tgt) => n + tgt.ids.length, 0);
  const skipped = total - toFetchCount;
  cache.setSyncState({ completed: skipped });

  // A cached body never changes, but its keywords and folders do: bring the
  // copies already held up to date with what other clients did meanwhile.
  for (const tgt of targets) {
    if (!onAccount(account)) return;
    const held = tgt.ids.filter((id) => cache.has(id, tgt.accountId));
    if (held.length === 0) continue;
    let flags: Awaited<ReturnType<typeof getEmailFlags>>;
    try {
      flags = await getEmailFlags(held, tgt.accountId);
    } catch (err) {
      console.warn('[offline-sync] flag refresh failed:', err);
      continue;
    }
    for (const f of flags.list) {
      if (!onAccount(account)) return;
      await cache.patch(f.id, { allKeywords: f.keywords ?? {}, mailboxIds: f.mailboxIds ?? {} }, tgt.accountId);
    }
  }
  if (!onAccount(account)) return;

  if (toFetchCount === 0) {
    if (opts.maxMB) {
      await cache.evictToFit(opts.maxMB * 1024 * 1024);
      if (!onAccount(account)) return;
    }
    cache.setSyncState({
      phase: 'done',
      finishedAt: Date.now(),
    });
    return;
  }

  const chunkSize = Math.min(
    FETCH_CHUNK_FALLBACK,
    Math.max(1, jmapClient.getMaxObjectsInGet()),
  );

  let fetched = 0;
  let bytes = 0;
  let completed = skipped;

  for (const tgt of work) {
    for (let i = 0; i < tgt.ids.length; i += chunkSize) {
      if (!onAccount(account)) return;
      if (useOfflineCacheStore.getState().consumeAbort()) {
        cache.setSyncState({
          phase: 'cancelled',
          finishedAt: Date.now(),
        });
        return;
      }

      const chunk = tgt.ids.slice(i, i + chunkSize);
      let emails: Email[];
      try {
        emails = await getFullEmails(chunk, tgt.accountId);
      } catch (err) {
        if (!onAccount(account)) return;
        cache.setSyncState({
          phase: 'error',
          message: err instanceof Error ? err.message : 'Fetch failed',
          finishedAt: Date.now(),
        });
        return;
      }
      // Read through a client that may have moved on to another account.
      if (!onAccount(account)) return;

      for (const email of emails) {
        if (!onAccount(account)) return;
        const size = approxSize(email);
        const stored = await cache.put(email, size, tgt.accountId, account);
        if (!stored) {
          if (opts.maxMB) {
            await cache.evictToFit(opts.maxMB * 1024 * 1024);
          }
          if (!onAccount(account)) return;
          cache.setSyncState({
            phase: 'error',
            message: t(
              'offlineStorage.storage_full_text',
              'Bulwark has stopped saving mail here. Keep less mail or clear this account to make room.',
            ),
            finishedAt: Date.now(),
          });
          return;
        }
        fetched += 1;
        bytes += size;
        completed += 1;
      }
      if (!onAccount(account)) return;

      // Some chunked ids may have been deleted server-side between query and
      // fetch — they don't come back. Account for that in the completed count
      // so the progress bar still finishes at 100%.
      completed += chunk.length - emails.length;

      cache.setSyncState({ completed, fetched, bytes });

      // Over the size cap the oldest mail goes. When that is mail just
      // fetched, the rest of this account's ids are older still and would
      // only be downloaded to be thrown away, on every sync.
      if (opts.maxMB) {
        await cache.evictToFit(opts.maxMB * 1024 * 1024);
        if (!onAccount(account)) return;
        if (emails.some((email) => !cache.has(email.id, tgt.accountId))) {
          completed += tgt.ids.length - (i + chunk.length);
          break;
        }
      }
    }
  }

  // Trim the cache back under its size cap, shedding the oldest mail. Done
  // after fetching so we never evict something we're about to keep.
  if (!onAccount(account)) return;
  if (opts.maxMB) {
    await cache.evictToFit(opts.maxMB * 1024 * 1024);
    if (!onAccount(account)) return;
  }

  cache.setSyncState({
    phase: 'done',
    completed: total,
    fetched,
    bytes,
    finishedAt: Date.now(),
  });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
