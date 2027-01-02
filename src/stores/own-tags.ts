// Own-tags actions and device-list migration (mirrors webmail stores/own-tags.ts):
// planning edits against the account or device list, raw tag Undo snapshots,
// moving the device list once into an account, and refreshing visible tags.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { MetadataTooLargeError } from '../api/bulwark-metadata';
import {
  DEFAULT_KEYWORDS,
  MOVED_STORAGE_KEY,
  STORAGE_KEY,
  sameTags,
  type KeywordDef,
} from '../lib/keyword-types';
import {
  applySharedTagChanges,
  listWithChanges,
  ownTagChanges,
  planSharedTagsSave,
  rebaseChanges,
  restoreTagChanges,
  storedFromList,
  wasTagDeleted,
  type SharedTagChange,
  type StoredSharedTags,
} from '../lib/shared-tags';
import {
  copyOf,
  listForAccount as listForAccountWithMoved,
  wasRead,
  type RawOwnTagSnapshot,
} from '../lib/own-tags-records';
import { useAccountStore } from './account-store';
import { isSessionConfirmed, syncMetadataSupport } from './own-tags-client';
import {
  activeTagsLogin,
  entryOf,
  loadOwnTagsRecordFromStorage,
  noteOwnTagsRefused,
  nowInSeconds,
  persistDeviceList,
  persistMoved,
  resolveOwnTagsFrom,
  startingTags,
  tagPolicy,
  tellNoRoom,
  useKeywordsStore,
} from './keywords-state';
import { changeOwnEntry, dropUnsentOwnTags } from './shared-tags-store';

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
  return listForAccountWithMoved(login, tags, moved);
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
