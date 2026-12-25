// Mirrors webmail stores/collection-defaults.ts; keeps per-viewer default
// choices for shared calendars and address books local to this device.
import type { AddressBook, Calendar } from '../api/types';
import { useSettingsStore } from '../stores/settings-store';

export type CollectionKind = 'book' | 'calendar';
type CollectionItem = Pick<AddressBook | Calendar, 'id' | 'isShared' | 'isDefault' | 'myRights'> & {
  originalId?: string;
  localAccountId?: string;
};

export function isWritableCollection(item: CollectionItem): boolean {
  const rights = item.myRights;
  if (!rights) return !item.isShared;
  if ('mayWrite' in rights && typeof rights.mayWrite === 'boolean') return rights.mayWrite;
  const r = rights as { mayWriteAll?: boolean; mayWriteOwn?: boolean };
  return !!(r.mayWriteAll || r.mayWriteOwn);
}

export function rawCollectionId(item: CollectionItem): string {
  return item.originalId ?? item.id;
}

export function collectionDefaultKey(kind: CollectionKind, loginAccountId: string | null | undefined): string {
  return `${kind}:${loginAccountId ?? ''}`;
}

export function rememberSharedDefault(
  kind: CollectionKind,
  item: CollectionItem,
  loginAccountId: string | null | undefined,
): void {
  const key = collectionDefaultKey(kind, item.localAccountId ?? loginAccountId);
  const { sharedCollectionDefaults, updateSetting } = useSettingsStore.getState();
  const next = { ...sharedCollectionDefaults };
  if (item.isShared) {
    // The store id names the account too: two accounts may use the same raw id.
    next[key] = item.id;
  } else if (next[key]) {
    delete next[key];
  } else {
    return;
  }
  updateSetting('sharedCollectionDefaults', next);
}

/** The shared collection the user made their default, while they may write to it. */
export function chosenSharedDefault<T extends CollectionItem>(
  kind: CollectionKind,
  items: readonly T[],
  loginAccountId: string | null | undefined,
  choices: Record<string, string>,
): T | undefined {
  const picked = choices[collectionDefaultKey(kind, loginAccountId)];
  if (!picked) return undefined;
  const shared = items.filter((item) => item.isShared && isWritableCollection(item));
  // Earlier choices hold the raw id alone.
  return shared.find((item) => item.id === picked) ?? shared.find((item) => rawCollectionId(item) === picked);
}

export function resolveDefaultCollection<T extends CollectionItem>(
  kind: CollectionKind,
  items: readonly T[],
  loginAccountId: string | null | undefined,
  choices: Record<string, string>,
): T | undefined {
  return chosenSharedDefault(kind, items, loginAccountId, choices)
    ?? items.find((item) => !item.isShared && item.isDefault && isWritableCollection(item))
    ?? items.find((item) => isWritableCollection(item));
}
