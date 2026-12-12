import { create } from 'zustand';

// A `mail/folder/<ref>` deep link arrives before the mail list is mounted or
// its folders are loaded. The reference is parked here and consumed by
// EmailListScreen, which opens the folder once it can resolve it.
interface PendingMailFolderState {
  ref: string | null;
  selecting: string | null;
  set: (ref: string | null) => void;
  consume: () => string | null;
  select: (mailboxId: string | null) => void;
}

export const usePendingMailFolder = create<PendingMailFolderState>((set, get) => ({
  ref: null,
  selecting: null,
  set: (ref) => set({ ref, selecting: null }),
  consume: () => {
    const ref = get().ref;
    if (ref !== null) set({ ref: null });
    return ref;
  },
  select: (selecting) => set({ selecting }),
}));

export function setPendingMailFolder(ref: string | null): void {
  usePendingMailFolder.getState().set(ref);
}

export function folderLinkSettled(
  state: Pick<PendingMailFolderState, 'ref' | 'selecting'>,
  currentMailboxId: string | null,
): boolean {
  return state.ref === null && (state.selecting === null || state.selecting === currentMailboxId);
}

export function folderLinkGivesWay({ mailboxCount, ref, waitingRef, messagePending }: {
  mailboxCount: number;
  ref: string | null;
  waitingRef: string;
  messagePending: boolean;
}): boolean {
  return mailboxCount === 0 && ref === waitingRef && messagePending;
}
