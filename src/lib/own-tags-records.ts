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

/** Device-list tags allowed to move into `login`'s account (excludes tags created for another non-metadata login). */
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

function mergePending(changes: SharedTagChange[], done: ReadonlySet<string>): SharedTagChange[] {
  const seen = new Set<string>();
  const out: SharedTagChange[] = [];
  for (const change of changes) {
    if (!change.key || done.has(change.key) || seen.has(change.key)) continue;
    seen.add(change.key);
    out.push(change);
  }
  return out;
}

function placeNewBehind(pending: SharedTagChange[], current: StoredSharedTags): SharedTagChange[] {
  let maxPos = 0;
  for (const entry of Object.values(current.entries)) {
    if (typeof entry.position === 'number' && Number.isFinite(entry.position) && entry.position > maxPos) {
      maxPos = entry.position;
    }
  }
  return pending.map((change) => {
    if (!makesTag(change) || !change.value) return change;
    maxPos += 1000;
    return { ...change, value: { ...change.value, position: maxPos } };
  });
}

function joinTwoRecords(
  base: OwnTagsRecord,
  extra: OwnTagsRecord,
  owner: OwnTagsOwner,
  adoptStored: boolean,
): OwnTagsRecord {
  const done = new Set([...base.done, ...extra.done]);
  const stored = base.stored ?? (adoptStored ? extra.stored : null);
  const unsaved = base.stored ? base.unsaved : (adoptStored ? extra.unsaved : undefined);
  let extraPending = extra.pending;
  if (base.stored && extra.unsaved && extra.stored) {
    const current = applySharedTagChanges(base.stored, base.pending);
    extraPending = placeNewBehind(rebaseChanges(extra.pending, extra.stored, current), current);
  }
  const ordered = adoptStored
    ? [...base.pending, ...extraPending].sort((a, b) => (a.key! < b.key! ? -1 : a.key! > b.key! ? 1 : 0))
    : [...base.pending, ...extraPending];
  let pending = mergePending(ordered, done);
  let gone: SharedTagChange[] = [];
  if (stored && (base.stored || !unsaved)) {
    ({ left: pending, gone } = settleChanges(stored, pending));
  }
  return {
    server: base.server || owner.server,
    accountId: base.accountId || owner.accountId,
    stored,
    knownAt: base.knownAt,
    ...(unsaved ? { unsaved: true } : {}),
    pending,
    done: latestKeys(base.done, extra.done, gone.map((c) => c.key!)),
    ...(base.held ? { held: base.held } : {}),
    told: latestKeys(base.told, extra.told),
  };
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
  const primary = matches.find((r) => r.accountId === accountId) ?? matches[0];
  return matches
    .filter((r) => r !== primary)
    .reduce((acc, other) => joinTwoRecords(acc, other, owner, true), { ...primary, ...owner });
}

/**
 * Joins changes made in memory (before disk finished reading or before the
 * JMAP account id was known) with a record already on disk, keeping disk's
 * pending changes first and settling memory's changes behind them.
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
  const memRecord: OwnTagsRecord = {
    ...owner,
    stored: mem.stored,
    knownAt: mem.knownAt,
    ...(mem.unsaved ? { unsaved: true } : {}),
    pending: mem.pending,
    done: memDone,
    ...(mem.held ? { held: mem.held } : {}),
    told: memTold,
  };
  if (disk) return joinTwoRecords(disk, memRecord, owner, false);
  if (mem.unsaved && mem.stored && chosen) {
    const diskBase: OwnTagsRecord = {
      ...owner,
      stored: storedFromList(listForAccount(loginId, deviceKeywords, moved)),
      knownAt: mem.knownAt,
      unsaved: true,
      pending: [],
      done: [],
      ...(mem.held ? { held: mem.held } : {}),
      told: [],
    };
    return joinTwoRecords(diskBase, memRecord, owner, false);
  }
  return memRecord;
}
