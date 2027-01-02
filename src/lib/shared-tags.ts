// Pure rules for tags kept in an account's Inbox metadata (`org.bulwarkmail.tags`):
// shared tags of group accounts and a login's own tags.
//
// Stored as a map by tag id (`{ "tags": { "<id>": { "label", "color", ... } } }`),
// so each change patches one tag and unknown fields (`addedBy`, hex colours) are
// preserved. Earlier `{ "list": [...] }` and bare-array shapes are converted on
// the first save. Own tags add `position`, a `deleted` map of lowercase ids, and
// `made` on user-created tags; numbers in `made` and `deleted` increase per id
// without comparing clocks across devices.

import { isTagColorName, nearestTagColor } from '../theme/data-palettes';
import { MAX_METADATA_ENTRY_BYTES, MetadataTooLargeError, metadataValueBytes } from '../api/bulwark-metadata';
import { FALLBACK_KEYWORD_COLOR, type KeywordColor, type KeywordDef, type KeywordVisibility } from './keyword-types';

export const SHARED_TAGS_KEY = 'tags';
export const MAX_SHARED_TAG_LABEL = 30;
export const MAX_KEYWORD_LABEL_LENGTH = 255;

// RFC 8621 keywords are at most 128 bytes, `$label:` included.
const MAX_KEYWORD_ID_LENGTH = 128 - '$label:'.length;
const VISIBILITIES: readonly KeywordVisibility[] = ['show', 'hide', 'unread'];
const BAD_ID_CHARS = /[\s(){\]%*"\\]/;

function isKeywordSafe(id: string): boolean {
  if (!id || id.length > MAX_KEYWORD_ID_LENGTH || BAD_ID_CHARS.test(id)) return false;
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

export type RawSharedTag = Record<string, unknown>;

export interface StoredSharedTags {
  entries: Record<string, RawSharedTag>;
  extra: Record<string, unknown>;
  /** True once stored in the map shape so changes can patch individual tags. */
  patchable: boolean;
}

export const EMPTY_SHARED_TAGS: StoredSharedTags = { entries: {}, extra: {}, patchable: false };
export const NO_OWN_TAGS: StoredSharedTags = { entries: {}, extra: { deleted: {} }, patchable: false };

export function readSharedTags(value: unknown): StoredSharedTags {
  if (isRecord(value) && isRecord(value.tags)) {
    const entries: Record<string, Record<string, unknown>> = {};
    for (const [id, entry] of Object.entries(value.tags)) {
      if (isKeywordSafe(id) && isRecord(entry)) entries[id] = entry;
    }
    const { tags: _tags, ...extra } = value;
    void _tags;
    return { entries, extra, patchable: true };
  }
  const items = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.list) ? value.list : [];
  const entries: Record<string, Record<string, unknown>> = {};
  const seen = new Set<string>();
  for (const item of items) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!isKeywordSafe(id) || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const { id: _id, ...rest } = item;
    void _id;
    entries[id] = rest;
  }
  return { entries, extra: {}, patchable: false };
}

/** Maps webmail shades (`blue-light`, `blue-dark`) to the base colour, `#rrggbb` to the closest one and the rest to grey. */
export function keywordColorFromPalette(color: unknown): KeywordColor {
  if (typeof color !== 'string') return FALLBACK_KEYWORD_COLOR;
  if (/^#[0-9a-f]{6}$/i.test(color)) return nearestTagColor(color);
  const base = color.replace(/-(?:light|dark)$/, '');
  return isTagColorName(base) ? base : FALLBACK_KEYWORD_COLOR;
}

function definitionOf(id: string, entry: Record<string, unknown>, maxLabel = MAX_SHARED_TAG_LABEL): KeywordDef {
  const label = typeof entry.label === 'string' ? entry.label.trim().slice(0, maxLabel) : '';
  const color = keywordColorFromPalette(entry.color);
  const definition: KeywordDef = { id, label: label || id, color };
  if (typeof entry.visibility === 'string' && (VISIBILITIES as readonly string[]).includes(entry.visibility)) {
    definition.visibility = entry.visibility as KeywordVisibility;
  }
  return definition;
}

export function sharedDefinitions(stored: StoredSharedTags): KeywordDef[] {
  return Object.entries(stored.entries)
    .map(([id, entry]) => definitionOf(id, entry))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export function parseSharedTags(value: unknown): KeywordDef[] {
  return sharedDefinitions(readSharedTags(value));
}

const positionOf = (entry: Record<string, unknown>): number | undefined =>
  (typeof entry.position === 'number' && Number.isFinite(entry.position) ? entry.position : undefined);

export function ownDefinitions(stored: StoredSharedTags): KeywordDef[] {
  return Object.entries(stored.entries)
    .map(([id, entry]) => ({
      tag: definitionOf(id, entry, MAX_KEYWORD_LABEL_LENGTH),
      position: positionOf(entry) ?? Infinity,
    }))
    .sort((a, b) => (a.position === b.position ? 0 : a.position - b.position)
      || a.tag.label.localeCompare(b.tag.label) || a.tag.id.localeCompare(b.tag.id))
    .map(({ tag }) => tag);
}

export type SharedTagValue = Partial<Omit<KeywordDef, 'id'>> & { position?: number };

export interface SharedTagChange {
  id: string;
  value: SharedTagValue | null;
  /** Field-by-field edit of an existing tag; skips tags deleted meanwhile. */
  edit?: true;
  /** Timestamp number in seconds: deletion note or `made`. Omitted for moved device-list tags. */
  at?: number;
  /** `made` of the deleted tag as seen; omitted when it had none. */
  of?: unknown;
  /** Waiting-change key; prefix before `.` groups one user action. */
  key?: string;
  /** Request keys that went out with this change while its outcome is unknown. */
  tried?: string[];
}

export const makesTag = (change: SharedTagChange): boolean => change.value !== null && !change.edit;

function storedId(entries: Record<string, unknown>, id: string): string {
  const folded = id.toLowerCase();
  return Object.keys(entries).find((key) => key.toLowerCase() === folded) ?? id;
}

const secondsIn = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

const deletedMap = (stored: StoredSharedTags): Record<string, unknown> =>
  (isRecord(stored.extra.deleted) ? stored.extra.deleted : {});

const noteOf = (stored: StoredSharedTags, id: string): number | undefined =>
  (wasTagDeleted(stored, id) ? secondsIn(deletedMap(stored)[id.toLowerCase()]) : undefined);

export function wasTagDeleted(stored: StoredSharedTags, id: string): boolean {
  return hasOwn(deletedMap(stored), id.toLowerCase());
}

export function applySharedTagChanges(stored: StoredSharedTags, changes: SharedTagChange[]): StoredSharedTags {
  const entries = { ...stored.entries };
  const deleted = { ...deletedMap(stored) };
  let deletedChanged = false;
  for (const change of changes) {
    const id = storedId(entries, change.id);
    const folded = change.id.toLowerCase();
    if (change.value === null) {
      delete entries[id];
      if (change.at !== undefined) {
        deleted[folded] = Math.max(change.at, secondsIn(deleted[folded]));
        deletedChanged = true;
      }
      continue;
    }
    if (change.edit && !hasOwn(entries, id)) continue;
    const fields = Object.fromEntries(Object.entries(change.value).filter(([, value]) => value !== undefined));
    entries[id] = { ...(entries[id] ?? {}), ...fields, ...(change.at !== undefined && !change.edit ? { made: change.at } : {}) };
    if (hasOwn(deleted, folded)) {
      delete deleted[folded];
      deletedChanged = true;
    }
  }
  return { ...stored, entries, extra: deletedChanged ? { ...stored.extra, deleted } : stored.extra };
}

/**
 * Whether a waiting change still holds against the server's state. A delete
 * applies only to the tag with the `made` it saw; making a tag never overwrites
 * an existing one, and a tried make is dropped if a higher deletion note exists.
 */
function stillHolds(stored: StoredSharedTags, change: SharedTagChange): boolean {
  if (change.edit) return true;
  const entry = stored.entries[storedId(stored.entries, change.id)];
  const note = noteOf(stored, change.id);
  if (change.value === null) return entry ? entry.made === change.of : note === undefined;
  if (entry) return false;
  if (note === undefined) return true;
  return change.at !== undefined && (!change.tried || note <= change.at);
}

/** Keeps per-id numbers rising and updates `of` on later deletes; tried makes keep their number. */
function renumberer(): (change: SharedTagChange, least?: number, other?: number) => SharedTagChange {
  const renamed = new Map<string, number>();
  const last = new Map<string, number>();
  return (change, least = 0, other = change.at) => {
    if (change.at === undefined || change.edit) return change;
    const id = change.id.toLowerCase();
    const of = renamed.get(`${id} ${String(change.of)}`);
    const behind = change.tried && makesTag(change) ? 0 : (last.get(id) ?? -1) + 1;
    const at = Math.max(change.at, least, behind);
    last.set(id, Math.max(last.get(id) ?? 0, at));
    if (makesTag(change)) {
      for (const number of [change.at, other]) {
        if (number !== at) renamed.set(`${id} ${number}`, at);
      }
    }
    if (at === change.at && of === undefined) return change;
    return { ...change, at, ...(of === undefined ? {} : { of }) };
  };
}

export function settleChanges(stored: StoredSharedTags, changes: SharedTagChange[]): { left: SharedTagChange[]; gone: SharedTagChange[] } {
  const left: SharedTagChange[] = [];
  const gone: SharedTagChange[] = [];
  const renumber = renumberer();
  let state = stored;
  for (const waiting of changes) {
    const note = makesTag(waiting) && !waiting.tried ? noteOf(state, waiting.id) : undefined;
    const change = renumber(waiting, note === undefined ? 0 : note + 1);
    if (!stillHolds(state, change)) {
      gone.push(change);
      continue;
    }
    left.push(change);
    state = applySharedTagChanges(state, [change]);
  }
  return { left, gone };
}

const MAX_TRIED = 3;

export const markTried = (changes: SharedTagChange[], name: string): SharedTagChange[] =>
  changes.map((change) => ((change.tried?.length ?? 0) < MAX_TRIED ? { ...change, tried: [...(change.tried ?? []), name] } : change));

export const unmarkTried = (changes: SharedTagChange[], refused: { has: (name: string) => boolean }): SharedTagChange[] =>
  changes.map((change) => {
    if (!change.tried?.some((name) => refused.has(name))) return change;
    const { tried, ...rest } = change;
    const others = tried.filter((name) => !refused.has(name));
    return others.length > 0 ? { ...rest, tried: others } : rest;
  });

/**
 * Rebases edits made against `from` onto `to`: the first non-position edit of
 * a tag missing from `to` (and not deleted there) creates it with the fields seen.
 */
export function rebaseChanges(changes: SharedTagChange[], from: StoredSharedTags, to: StoredSharedTags): SharedTagChange[] {
  const made = new Set<string>();
  return changes.flatMap((change) => {
    const folded = change.id.toLowerCase();
    if (!change.edit || made.has(folded)) return [change];
    const seen = from.entries[storedId(from.entries, change.id)];
    if (!seen || wasTagDeleted(to, change.id) || hasOwn(to.entries, storedId(to.entries, change.id))) return [change];
    if (Object.keys(change.value ?? {}).every((field) => field === 'position')) return [];
    made.add(folded);
    const { edit: _edit, ...rest } = change;
    void _edit;
    return [{ ...rest, value: { ...seen, ...change.value } }];
  });
}

/** Applies waiting changes to a device list while preserving untouched tag object identities. */
export function listWithChanges(list: KeywordDef[], changes: SharedTagChange[]): KeywordDef[] {
  const stored = storedFromList(list);
  const { left } = settleChanges(stored, changes);
  if (left.length === 0) return list;
  const before = new Map(ownDefinitions(stored).map((tag) => [tag.id, JSON.stringify(tag)]));
  const had = new Map(list.map((tag) => [tag.id, tag]));
  const after = ownDefinitions(applySharedTagChanges(stored, left)).map((tag) => {
    const old = had.get(tag.id);
    return !old ? tag : before.get(tag.id) === JSON.stringify(tag) ? old : { ...old, ...tag };
  });
  return [...after, ...list.filter((tag) => !before.has(tag.id))];
}

const namespaceOf = (stored: StoredSharedTags) => ({ ...stored.extra, tags: stored.entries });
const fits = (stored: StoredSharedTags) => metadataValueBytes(namespaceOf(stored)) <= MAX_METADATA_ENTRY_BYTES;

/** Drops the oldest deletion notes to fit within the 8 KB metadata entry limit. */
export function withRoom(stored: StoredSharedTags): StoredSharedTags {
  let next = stored;
  while (!fits(next)) {
    const deleted = Object.entries(deletedMap(next));
    if (deleted.length === 0) throw new MetadataTooLargeError(`The tags take more than ${MAX_METADATA_ENTRY_BYTES} bytes`);
    const kept = deleted.sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, Math.floor(deleted.length / 2));
    next = { ...next, extra: { ...next.extra, deleted: Object.fromEntries(kept) } };
  }
  return next;
}

function changedMembers(before: Record<string, unknown>, after: Record<string, unknown>): Array<[string, unknown]> {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => before[key] !== after[key])
    .map((key) => [key, after[key] ?? null]);
}

export function planSharedTagsSave(
  stored: StoredSharedTags,
  changes: SharedTagChange[],
): { patches: Array<{ path: string[]; value: unknown }>; result: StoredSharedTags } {
  const next = withRoom(applySharedTagChanges(stored, changes));
  if (!stored.patchable) {
    return { patches: [{ path: [], value: namespaceOf(next) }], result: { ...next, patchable: true } };
  }
  const patches: Array<{ path: string[]; value: unknown }> = [];
  const whole = new Set(changes.filter((change) => !change.edit).map((change) => change.id.toLowerCase()));
  const spellings = [...new Set([...Object.keys(stored.entries), ...Object.keys(next.entries)])];
  for (const folded of new Set(changes.map((change) => change.id.toLowerCase()))) {
    // A tag deleted and recreated in a different case writes both spellings.
    const ids = spellings.filter((id) => id.toLowerCase() === folded);
    if (ids.length === 0 && whole.has(folded)) ids.push(changes.find((change) => change.id.toLowerCase() === folded)!.id);
    for (const id of ids) {
      const before = stored.entries[id];
      const after = next.entries[id];
      if (whole.has(folded) || !before) patches.push({ path: ['tags', id], value: after ?? null });
      else if (after) {
        for (const [field, value] of changedMembers(before, after)) patches.push({ path: ['tags', id, field], value });
      }
    }
  }
  if (next.extra.deleted !== stored.extra.deleted) {
    if (isRecord(stored.extra.deleted)) {
      for (const [id, at] of changedMembers(stored.extra.deleted, deletedMap(next))) patches.push({ path: ['deleted', id], value: at });
    } else {
      patches.push({ path: ['deleted'], value: next.extra.deleted });
    }
  }
  return { patches, result: next };
}

const POSITION_GAP = 1000;

function risingIndexes(positions: Array<number | undefined>): Set<number> {
  const length: number[] = [];
  const previous: number[] = [];
  let best = -1;
  positions.forEach((position, i) => {
    length[i] = position === undefined ? 0 : 1;
    previous[i] = -1;
    if (position === undefined) return;
    for (let j = 0; j < i; j++) {
      const earlier = positions[j];
      if (earlier !== undefined && earlier < position && length[j] + 1 > length[i]) {
        length[i] = length[j] + 1;
        previous[i] = j;
      }
    }
    if (best < 0 || length[i] > length[best]) best = i;
  });
  const kept = new Set<number>();
  for (let i = best; i >= 0; i = previous[i]) kept.add(i);
  return kept;
}

/** Computes the minimal position updates needed to realize `order`. */
export function positionsFor(order: string[], positions: Record<string, number | undefined>): Record<string, number> {
  const have = order.map((id) => positions[id]);
  const kept = risingIndexes(have);
  const changed: Record<string, number> = {};
  for (let start = 0; start < order.length;) {
    if (kept.has(start)) { start++; continue; }
    let end = start;
    while (end < order.length && !kept.has(end)) end++;
    const count = end - start;
    const high = have[end];
    const low = start > 0 ? have[start - 1]! : high !== undefined ? high - (count + 1) * POSITION_GAP : 0;
    const step = high === undefined ? POSITION_GAP : Math.floor((high - low) / (count + 1));
    if (step < 1) {
      return Object.fromEntries(order.map((id, i) => [id, (i + 1) * POSITION_GAP]).filter(([id, at]) => positions[id as string] !== at));
    }
    for (let i = 0; i < count; i++) changed[order[start + i]] = low + step * (i + 1);
    start = end;
  }
  return changed;
}

/**
 * Computes own-tag changes from `stored` to `after`. `pickedColors` forces
 * writing `color` even when it matches the base display colour of a shade or hex value.
 */
export function ownTagChanges(
  stored: StoredSharedTags,
  after: KeywordDef[],
  now: number | null,
  options?: { pickedColors?: ReadonlySet<string> },
): SharedTagChange[] {
  const numberAfter = (last: unknown) => (now === null ? {} : { at: Math.max(now, secondsIn(last) + 1) });
  const before = ownDefinitions(stored);
  const old = new Map(before.map((tag) => [tag.id, tag]));
  const kept = new Set(after.map((tag) => tag.id));
  const notes = { ...deletedMap(stored) };
  const changes: SharedTagChange[] = before.filter((tag) => !kept.has(tag.id)).map(({ id }) => {
    const { made } = stored.entries[id];
    const number = numberAfter(made);
    notes[id.toLowerCase()] = number.at;
    return { id, value: null, ...number, ...(made === undefined ? {} : { of: made }) };
  });

  const orderBefore = before.filter((tag) => kept.has(tag.id)).map((tag) => tag.id);
  const sameOrder = after.length === orderBefore.length && after.every((tag, i) => tag.id === orderBefore[i]);
  const positions = sameOrder ? {} : positionsFor(
    after.map((tag) => tag.id),
    Object.fromEntries(orderBefore.map((id) => [id, positionOf(stored.entries[id])])),
  );
  for (const { id, ...fields } of after) {
    const value: Record<string, unknown> = { ...(hasOwn(positions, id) ? { position: positions[id] } : {}) };
    const was = old.get(id) as Record<string, unknown> | undefined;
    if (!was && !isKeywordSafe(id)) continue;
    for (const [field, wanted] of Object.entries(fields)) {
      if (wanted === undefined) continue;
      const pickedColor = field === 'color' && !!options?.pickedColors?.has(id);
      if (pickedColor || was?.[field] !== wanted) value[field] = wanted;
    }
    if (!was) changes.push({ id, value, ...numberAfter(notes[id.toLowerCase()]) });
    else if (Object.keys(value).length > 0) changes.push({ id, value, edit: true, ...numberAfter(0) });
  }
  return changes;
}

/** Restores a deleted raw tag entry at `index` over any deletion note, keeping unknown fields intact. */
export function restoreTagChanges(
  stored: StoredSharedTags,
  id: string,
  rawEntry: RawSharedTag,
  index: number,
  now: number | null,
): SharedTagChange[] {
  if (!isKeywordSafe(id)) return [];
  if (hasOwn(stored.entries, storedId(stored.entries, id))) return [];
  const lastDeleted = deletedMap(stored)[id.toLowerCase()];
  const at = now === null ? undefined : Math.max(now, secondsIn(lastDeleted) + 1);
  const current = ownDefinitions(stored);
  const targetIndex = Math.min(Math.max(index, 0), current.length);
  const prevPos = targetIndex > 0 ? positionOf(stored.entries[current[targetIndex - 1].id]) : undefined;
  const nextPos = targetIndex < current.length ? positionOf(stored.entries[current[targetIndex].id]) : undefined;
  const origPos = positionOf(rawEntry);
  const { made: _made, ...rest } = rawEntry;
  void _made;

  if (
    origPos !== undefined
    && (prevPos === undefined || prevPos < origPos)
    && (nextPos === undefined || origPos < nextPos)
  ) {
    return [{ id, value: { ...rest, position: origPos }, ...(at === undefined ? {} : { at }) }];
  }

  const order = [
    ...current.slice(0, targetIndex).map((tag) => tag.id),
    id,
    ...current.slice(targetIndex).map((tag) => tag.id),
  ];
  const positions = positionsFor(
    order,
    Object.fromEntries(current.map((tag) => [tag.id, positionOf(stored.entries[tag.id])])),
  );
  const changes: SharedTagChange[] = [];
  const value: Record<string, unknown> = {
    ...rest,
    ...(hasOwn(positions, id) ? { position: positions[id] } : {}),
  };
  changes.push({ id, value, ...(at === undefined ? {} : { at }) });
  for (const [otherId, pos] of Object.entries(positions)) {
    if (otherId === id) continue;
    changes.push({ id: otherId, value: { position: pos }, edit: true, ...(now === null ? {} : { at: Math.max(now, 1) }) });
  }
  return changes;
}

export function storedFromList(tags: KeywordDef[]): StoredSharedTags {
  return applySharedTagChanges(NO_OWN_TAGS, ownTagChanges(NO_OWN_TAGS, tags, null));
}

export function mergeSharedTags(shared: readonly KeywordDef[], personal: readonly KeywordDef[]): KeywordDef[] {
  if (shared.length === 0) return personal as KeywordDef[];
  const named = new Set(shared.map((d) => d.id.toLowerCase()));
  return [...shared, ...personal.filter((d) => !named.has(d.id.toLowerCase()))];
}
