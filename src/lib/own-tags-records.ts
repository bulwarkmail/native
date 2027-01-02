// Pure own-tags entry helpers and record joining (disk + memory, pre-connect +
// connected). Used by keywords-state, shared-tags-store and own-tags.

import { sameTags, type KeywordDef } from './keyword-types';
import {
  applySharedTagChanges,
  makesTag,
  ownDefinitions,
  rebaseChanges,
  settleChanges,
  storedFromList,
  type RawSharedTag,
  type SharedTagChange,
  type StoredSharedTags,
} from './shared-tags';
import {
  belongsTo,
  latestKeys,
  normalizeServerUrl,
  type OwnTagsOwner,
  type OwnTagsRecord,
} from './own-tags-storage';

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

export interface RawOwnTagSnapshot {
  id: string;
  raw: RawSharedTag;
}

export const NEW_OWN_ENTRY: OwnTagsEntry = {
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

export function copyOf(entry: OwnTagsEntry | undefined): StoredSharedTags | null {
  return entry && (entry.status !== 'unsupported' || entry.unsaved) ? entry.stored : null;
}

export function isUnsent(entry: OwnTagsEntry | undefined): boolean {
  return !!entry && (entry.unsaved || entry.pending.length > 0);
}

export const wasRead = (entry: OwnTagsEntry | undefined): entry is OwnTagsEntry =>
  entry?.status === 'ready' && entry.loadedAt > 0 && entry.readFailedAt === null;

export function computeOwnTags(
  stored: StoredSharedTags | null,
  pending: SharedTagChange[],
  previousTags: KeywordDef[],
): KeywordDef[] {
  if (!stored) return [];
  const next = ownDefinitions(applySharedTagChanges(stored, pending));
  return sameTags(next, previousTags) ? previousTags : next;
}

export function printOf(entry: OwnTagsEntry): string {
  const text = JSON.stringify([entry.unsaved === true, entry.stored?.entries, entry.pending.map((change) => change.key)]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${text.length.toString(36)}-${hash.toString(36)}`;
}

const actionOf = (change: SharedTagChange) => change.key!.split('.')[0];

export function withoutNewTags(pending: SharedTagChange[]): SharedTagChange[] {
  const making = pending.filter(makesTag);
  const actions = new Set(making.map(actionOf));
  const ids = new Set(making.map((change) => change.id.toLowerCase()));
  return pending.filter((change) => !actions.has(actionOf(change)) && !ids.has(change.id.toLowerCase()));
}

/** The tags of the device list that may go into `login`'s account: not ones created for another non-metadata login. */
export function listForAccount(
  login: string,
  tags: KeywordDef[],
  moved: Record<string, true | string>,
): KeywordDef[] {
  return tags.filter((tag) => {
    const mark = moved[tag.id.toLowerCase()];
    return typeof mark !== 'string' || mark === login;
  });
}

export function combineRecordsForOwner(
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
export function joinRecordWithMemory(
  loginId: string,
  owner: OwnTagsOwner,
  mem: OwnTagsEntry,
  memDone: string[],
  memTold: string[],
  disk: OwnTagsRecord | null,
  deviceKeywords: KeywordDef[],
  chosen: boolean,
  moved: Record<string, true | string>,
): OwnTagsRecord {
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
  return {
    ...owner,
    stored: mem.stored,
    knownAt: mem.knownAt,
    ...(mem.unsaved ? { unsaved: true } : {}),
    pending: mem.pending,
    done: memDone,
    ...(mem.held ? { held: mem.held } : {}),
    told: memTold,
  };
}
