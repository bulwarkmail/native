// Tags kept in an account: the shared tags of a group account, whose names
// and colours every member of a shared mailbox sees, and the tags of a login's
// own account. Both are in the metadata of the account's Inbox (namespace
// `org.bulwarkmail.tags`, src/api/bulwark-metadata.ts). Port of the webmail's
// lib/shared-tags.ts (#2716).
//
// Stored as a map by tag id, `{ "tags": { "<id>": { "label", "color", ... } } }`,
// so a change patches one tag and two devices changing different tags at the
// same time both keep theirs. Fields this version doesn't know (such as
// `addedBy` or custom hex colours) are kept. Earlier shapes (`{ "list": [...] }`
// or a bare array) are read, and converted once by the first save.
//
// A login's own tags also carry `position` (number, smaller first), a map
// `deleted` of deleted lowercase ids beside `tags`, and `made` on every tag a
// person made (absent on tags moved from a device list). Numbers in `made` and
// `deleted` are times in seconds, always above the last one seen for that id.
// No two clocks are compared: a change says what the person saw (settleChanges).
//
// Pure functions only.

import { isTagColorName } from '../theme/data-palettes';
import { MAX_METADATA_ENTRY_BYTES, MetadataTooLargeError, metadataValueBytes } from '../api/bulwark-metadata';
import type { KeywordColor, KeywordDef, KeywordVisibility } from '../stores/keywords-store';

// keywords-store's FALLBACK_KEYWORD_COLOR; not imported, that store imports this module.
const FALLBACK_KEYWORD_COLOR: KeywordColor = 'gray';

/** The metadata key (namespace `org.bulwarkmail.tags`). */
export const SHARED_TAGS_KEY = 'tags';

/** Longest name a shared tag keeps (groups). */
export const MAX_SHARED_TAG_LABEL = 30;

/** Longest name an own tag keeps (matches webmail MAX_KEYWORD_LABEL_LENGTH). */
export const MAX_KEYWORD_LABEL_LENGTH = 255;

// RFC 8621 keywords are at most 128 bytes, `$label:` included.
const MAX_KEYWORD_ID_LENGTH = 128 - '$label:'.length;

const VISIBILITIES: readonly KeywordVisibility[] = ['show', 'hide', 'unread'];

/**
 * Characters RFC 8621 keywords can't hold (and whitespace), so a tag id
 * from the server that could never be on a message is dropped.
 */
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

/** Raw server entry of a single tag, preserving unknown fields. */
export type RawSharedTag = Record<string, unknown>;

/** What the server holds, as read. */
export interface StoredSharedTags {
  /** The raw entry of each tag by id, unknown fields included. */
  entries: Record<string, RawSharedTag>;
  /** Other values of the namespace next to `tags`, kept as they are. */
  extra: Record<string, unknown>;
  /** The map shape is on the server, so changes can patch one tag. */
  patchable: boolean;
}

export const EMPTY_SHARED_TAGS: StoredSharedTags = { entries: {}, extra: {}, patchable: false };
/** A login's own tags before there are any. */
export const NO_OWN_TAGS: StoredSharedTags = { entries: {}, extra: { deleted: {} }, patchable: false };

/**
 * Reads the namespace value: the map shape, or the earlier `{ list }` and
 * bare-array shapes (converted to entries; `patchable` stays false so the
 * first save writes the map shape).
 */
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

/**
 * The app's colour for a webmail palette key. The webmail has a light and a
 * dark shade of each colour (`blue-light`, `blue-dark`) and custom `#rrggbb`
 * hex colours; the app has one shade per palette colour and shows anything
 * else as grey while keeping the stored colour untouched.
 */
export function keywordColorFromPalette(color: unknown): KeywordColor {
  if (typeof color !== 'string') return FALLBACK_KEYWORD_COLOR;
  const base = color.replace(/-(?:light|dark)$/, '');
  return isTagColorName(base) ? base : FALLBACK_KEYWORD_COLOR;
}

/** One tag as the app shows it. */
function definitionOf(id: string, entry: Record<string, unknown>, maxLabel = MAX_SHARED_TAG_LABEL): KeywordDef {
  const label = typeof entry.label === 'string' ? entry.label.trim().slice(0, maxLabel) : '';
  const color = keywordColorFromPalette(entry.color);
  const definition: KeywordDef = { id, label: label || id, color };
  if (typeof entry.visibility === 'string' && (VISIBILITIES as readonly string[]).includes(entry.visibility)) {
    definition.visibility = entry.visibility as KeywordVisibility;
  }
  return definition;
}

/** The shared definitions, by name (a map has no order of its own). */
export function sharedDefinitions(stored: StoredSharedTags): KeywordDef[] {
  return Object.entries(stored.entries)
    .map(([id, entry]) => definitionOf(id, entry))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

/** The shared definitions in the namespace's value, by name. */
export function parseSharedTags(value: unknown): KeywordDef[] {
  return sharedDefinitions(readSharedTags(value));
}

const positionOf = (entry: Record<string, unknown>): number | undefined =>
  (typeof entry.position === 'number' && Number.isFinite(entry.position) ? entry.position : undefined);

/** A login's own definitions in the order the person gave them; tags without a position come last, by name. */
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

/** The fields of an entry a change can set. */
export type SharedTagValue = Partial<Omit<KeywordDef, 'id'>> & { position?: number };

/**
 * One change: the fields a tag gets; null deletes the tag. Other fields of
 * the entry are kept.
 */
export interface SharedTagChange {
  id: string;
  value: SharedTagValue | null;
  /**
   * Only for a tag that is there, field by field: two devices can change
   * different things of it, and a tag deleted meanwhile stays deleted.
   */
  edit?: true;
  /**
   * The number a change of a login's own tags leaves: a deleted tag's note, or
   * `made`. Left out for a tag nobody made just now: it came with a list.
   */
  at?: number;
  /** `made` of the tag that is deleted, as the person saw it; left out when it had none. */
  of?: unknown;
  /**
   * Names a waiting change of a login's own tags; later ones sort behind.
   * The part before the dot is the same for what was done in one go.
   */
  key?: string;
  /** Names the requests it went out with, as long as nobody knows whether they arrived. */
  tried?: string[];
}

/** Whether a change makes a tag, and doesn't only edit or delete one. */
export const makesTag = (change: SharedTagChange): boolean => change.value !== null && !change.edit;

/** The id under which `id` is stored, in any case, or `id` itself. */
function storedId(entries: Record<string, unknown>, id: string): string {
  const folded = id.toLowerCase();
  return Object.keys(entries).find((key) => key.toLowerCase() === folded) ?? id;
}

const secondsIn = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

const deletedMap = (stored: StoredSharedTags): Record<string, unknown> =>
  (isRecord(stored.extra.deleted) ? stored.extra.deleted : {});

/** The number that says the tag was deleted; undefined when nothing does. */
const noteOf = (stored: StoredSharedTags, id: string): number | undefined =>
  (wasTagDeleted(stored, id) ? secondsIn(deletedMap(stored)[id.toLowerCase()]) : undefined);

/** Whether the tag was deleted from the login's own tags. */
export function wasTagDeleted(stored: StoredSharedTags, id: string): boolean {
  return hasOwn(deletedMap(stored), id.toLowerCase());
}

/** The stored tags with the changes applied, nothing else touched. */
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
 * Whether a waiting change of a login's own tags still holds against what the
 * account has. The person decided about what they saw: a delete is only for
 * that very tag, and making a tag never writes over one that is there. A
 * change that never went out can't have arrived, so a tag made without a
 * connection is made, also when another one of that name was deleted
 * meanwhile. One that may have arrived has been deleted since when the note is
 * above its number: a delete always notes more than the `made` it saw.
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

/**
 * Raises the numbers of waiting changes, one after the other, so that those of
 * one id go on going up: a delete further back also names the new number of
 * the tag it is for. A tag that may have arrived keeps the number it had there.
 */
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

/**
 * Which waiting changes of a login's own tags still hold, one after the other,
 * against what the server has now. A tag that goes over a note nobody here had
 * seen gets a number above it, unless it may have arrived with the one it has.
 */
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

/** So many requests without an answer say enough: with each try more a list would only grow. */
const MAX_TRIED = 3;

/** The changes as they go out with the request `name`: from here on they may have arrived. */
export const markTried = (changes: SharedTagChange[], name: string): SharedTagChange[] =>
  changes.map((change) => ((change.tried?.length ?? 0) < MAX_TRIED ? { ...change, tried: [...(change.tried ?? []), name] } : change));

/** The changes without the requests that are known not to have arrived. */
export const unmarkTried = (changes: SharedTagChange[], refused: { has: (name: string) => boolean }): SharedTagChange[] =>
  changes.map((change) => {
    if (!change.tried?.some((name) => refused.has(name))) return change;
    const { tried, ...rest } = change;
    const others = tried.filter((name) => !refused.has(name));
    return others.length > 0 ? { ...rest, tried: others } : rest;
  });

/**
 * Changes made to the list `from`, for a list `to` that lacks some of its
 * tags: the first change to such a tag makes it there, with the name and colour
 * the person saw. A mere new place doesn't, nor does it bring back one that was
 * deleted there.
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

/**
 * A device's list with waiting changes made in it, for a login whose server
 * keeps no tags. The tags the changes don't touch are the same objects.
 */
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

/** Lets go of the oldest notes about deleted tags where they take the room the tags need. */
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

/** The members that differ, null for one that is gone. */
function changedMembers(before: Record<string, unknown>, after: Record<string, unknown>): Array<[string, unknown]> {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => before[key] !== after[key])
    .map((key) => [key, after[key] ?? null]);
}

/**
 * The Mailbox/set patches for the changes, and what the server holds after
 * them. On the map shape each changed tag is one patch (an edit one per
 * field) and no other tag is written; on an older shape (or none) the whole
 * namespace is written once in the map shape. Throws MetadataTooLargeError
 * when the result would take more than the 8 KB of one namespace (UTF-8
 * bytes of its JSON).
 */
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
    // A tag deleted and made again can come back in another spelling: both are written.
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

/** Between two neighbours, so that a tag moved between them is one patch. */
const POSITION_GAP = 1000;

/** The longest run of these positions that already goes up, as indexes. */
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

/** The positions that change when the tags get this order: as few as possible. */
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
      // No room left between the neighbours: everything gets a new place.
      return Object.fromEntries(order.map((id, i) => [id, (i + 1) * POSITION_GAP]).filter(([id, at]) => positions[id as string] !== at));
    }
    for (let i = 0; i < count; i++) changed[order[start + i]] = low + step * (i + 1);
    start = end;
  }
  return changed;
}

/**
 * What takes a login's own tags from `stored` to the list `after`. `now` in
 * seconds; null when nobody does this now and the tags come from a list. New
 * ids that no message can carry are left out. When `pickedColors` names an
 * edited tag id, its `color` is always written even when it matches the mapped
 * display colour of a shade (`blue-dark`) or hex colour (`#a1b2c3`).
 */
export function ownTagChanges(
  stored: StoredSharedTags,
  after: KeywordDef[],
  now: number | null,
  options?: { pickedColors?: ReadonlySet<string> },
): SharedTagChange[] {
  // Above the last number of this id, whatever the clocks say: whoever saw that one can tell the two apart.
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

/**
 * Changes that put a deleted raw tag entry back at `index` as a tag made again
 * over any deletion note, keeping every field it had (exact colour, `addedBy`,
 * visibility, unknown fields) intact. Returns `[]` if a tag with the same id
 * already exists again.
 */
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

/** A device's list as an account keeps it, not written yet. */
export function storedFromList(tags: KeywordDef[]): StoredSharedTags {
  return applySharedTagChanges(NO_OWN_TAGS, ownTagChanges(NO_OWN_TAGS, tags, null));
}

/**
 * What a message of a group account is tagged with: the shared definitions
 * first, then the member's own for ids nobody shared, so a tag on a team
 * message never loses its name just because the team didn't define it.
 * Ids compare without case, as keywords do.
 */
export function mergeSharedTags(shared: readonly KeywordDef[], personal: readonly KeywordDef[]): KeywordDef[] {
  if (shared.length === 0) return personal as KeywordDef[];
  const named = new Set(shared.map((d) => d.id.toLowerCase()));
  return [...shared, ...personal.filter((d) => !named.has(d.id.toLowerCase()))];
}
