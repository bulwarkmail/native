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
    next[key] = rawCollectionId(item);
  } else if (next[key]) {
    delete next[key];
  } else {
    return;
  }
  updateSetting('sharedCollectionDefaults', next);
}

export function resolveDefaultCollection<T extends CollectionItem>(
  kind: CollectionKind,
  items: readonly T[],
  loginAccountId: string | null | undefined,
  choices: Record<string, string>,
): T | undefined {
  const key = collectionDefaultKey(kind, loginAccountId);
  const pickedRawId = choices[key];
  if (pickedRawId) {
    const shared = items.find((item) => item.isShared && isWritableCollection(item) && rawCollectionId(item) === pickedRawId);
    if (shared) return shared;
  }
  return items.find((item) => !item.isShared && item.isDefault && isWritableCollection(item))
    ?? items.find((item) => isWritableCollection(item));
}
