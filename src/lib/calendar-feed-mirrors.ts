import {
  advertisesBulwarkMetadata,
  getBulwarkMetadata,
  patchBulwarkMetadata,
  type MetadataClient,
} from '../api/bulwark-metadata';
import { jmapClient } from '../api/jmap-client';

/**
 * Private Inbox metadata key shared with webmail (lib/calendar-feed-mirrors.ts)
 * listing calendar ids that mirror iCal feed subscriptions. Android device sync
 * reads this so feed mirrors created in webmail stay read-only on the device.
 */
export const FEED_MIRRORS_METADATA_KEY = 'calendar.feed-mirrors';

export function parseFeedMirrorIds(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray((raw as { ids?: unknown }).ids)
      ? (raw as { ids: unknown[] }).ids
      : []);
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) seen.add(item.trim());
  }
  return [...seen].sort();
}

export function mergeFeedMirrorIds(
  remote: readonly string[],
  owned: readonly string[],
  removed: readonly string[] = [],
): string[] {
  const dropped = new Set(removed.map((id) => id.trim()).filter(Boolean));
  const merged = new Set<string>();
  for (const id of remote) {
    const trimmed = id.trim();
    if (trimmed && !dropped.has(trimmed)) merged.add(trimmed);
  }
  for (const id of owned) {
    const trimmed = id.trim();
    if (trimmed && !dropped.has(trimmed)) merged.add(trimmed);
  }
  return [...merged].sort();
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export async function readRemoteFeedMirrorIds(
  accountId: string | null | undefined,
  client: MetadataClient = jmapClient,
): Promise<string[]> {
  if (!accountId || !advertisesBulwarkMetadata(accountId, client, 'private')) return [];
  try {
    const entries = await getBulwarkMetadata(accountId, client, 'private');
    if (!entries) return [];
    return parseFeedMirrorIds(entries[FEED_MIRRORS_METADATA_KEY]);
  } catch {
    return [];
  }
}

export async function publishRemoteFeedMirrorIds(
  accountId: string | null | undefined,
  owned: readonly string[],
  removed: readonly string[] = [],
  client: MetadataClient = jmapClient,
): Promise<void> {
  if (!accountId || !advertisesBulwarkMetadata(accountId, client, 'private')) return;
  try {
    const entries = await getBulwarkMetadata(accountId, client, 'private');
    if (entries === null) return;
    const remote = parseFeedMirrorIds(entries[FEED_MIRRORS_METADATA_KEY]);
    const next = mergeFeedMirrorIds(remote, owned, removed);
    if (sameIds(remote, next)) return;
    await patchBulwarkMetadata(
      accountId,
      [{ key: FEED_MIRRORS_METADATA_KEY, value: next.length > 0 ? { ids: next } : null }],
      client,
      'private',
    );
  } catch {
    // Non-fatal: local subscriptions and per-calendar read-only toggles remain intact.
  }
}
