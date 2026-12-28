import type { Email, Thread } from '../api/types';
import { getThreads, patchKeywordsForEmails } from '../api/email';
import { accountScopedId, groupByThread, threadKeyOf } from './thread-utils';

/**
 * Finds threads in a row/selection action whose server thread count exceeds
 * the loaded message count in `allEmails`, grouped by the account `ownerOf`
 * names: the rows of a shared folder don't carry theirs.
 */
export function threadsNeedingExpansion(
  selectedRows: readonly Email[],
  allEmails: readonly Email[],
  serverThreadCounts: Record<string, number>,
  disableThreading: boolean,
  ownerOf: (email: Email) => string | undefined,
): Map<string | undefined, string[]> {
  const result = new Map<string | undefined, string[]>();
  if (disableThreading || selectedRows.length === 0) return result;
  const loadedByThread = groupByThread([...allEmails], false);
  const seenThreads = new Set<string>();
  for (const row of selectedRows) {
    if (!row.threadId) continue;
    const key = threadKeyOf(row, false);
    if (seenThreads.has(key)) continue;
    seenThreads.add(key);
    const loadedCount = loadedByThread.get(key)?.length ?? 0;
    const serverCount = serverThreadCounts[accountScopedId(row, row.threadId)] ?? 0;
    if (serverCount > loadedCount) {
      const accountId = ownerOf(row);
      const list = result.get(accountId);
      if (list) list.push(row.threadId);
      else result.set(accountId, [row.threadId]);
    }
  }
  return result;
}

/**
 * Returns thread member email IDs that were not in the already-patched set.
 */
export function unloadedThreadEmailIds(
  threads: readonly Thread[],
  alreadyPatchedIds: ReadonlySet<string>,
): string[] {
  const extra: string[] = [];
  const seen = new Set(alreadyPatchedIds);
  for (const thread of threads) {
    for (const id of thread.emailIds ?? []) {
      if (!seen.has(id)) {
        seen.add(id);
        extra.push(id);
      }
    }
  }
  return extra;
}

/**
 * Best-effort expansion for star/read/tag actions on collapsed conversation
 * rows whose threads span beyond the loaded list page. `stay` (lib/login-guard)
 * throws once another login is served than the one the action was made in, and
 * `ownerOf` (rowOwners) is taken when it is made: another folder may be open
 * by the time this runs.
 */
export async function patchUnloadedThreadMembers(
  selectedRows: readonly Email[],
  allEmails: readonly Email[],
  serverThreadCounts: Record<string, number>,
  disableThreading: boolean,
  alreadyPatchedKeys: readonly string[],
  patch: Record<string, boolean | null>,
  stay: () => void,
  ownerOf: (email: Email) => string | undefined,
): Promise<void> {
  stay();
  const needed = threadsNeedingExpansion(selectedRows, allEmails, serverThreadCounts, disableThreading, ownerOf);
  if (needed.size === 0) return;
  const loadedByAccount = new Map<string | undefined, Set<string>>();
  const keySet = new Set(alreadyPatchedKeys);
  for (const e of allEmails) {
    const key = accountScopedId(e, e.id);
    if (keySet.has(key) || keySet.has(e.id)) {
      const set = loadedByAccount.get(ownerOf(e)) ?? new Set<string>();
      set.add(e.id);
      loadedByAccount.set(ownerOf(e), set);
    }
  }
  await Promise.all(
    [...needed.entries()].map(async ([accountId, threadIds]) => {
      const threads = await getThreads(threadIds, accountId);
      const extraIds = unloadedThreadEmailIds(threads, loadedByAccount.get(accountId) ?? new Set());
      if (extraIds.length > 0) {
        stay();
        await patchKeywordsForEmails(extraIds, patch, accountId);
      }
    }),
  );
}
