import { create } from 'zustand';
import type { RootStackParamList } from './types';

export type LinkedMessage = RootStackParamList['EmailThread'];

export interface PendingMailMessage {
  message: LinkedMessage;
  appAccountId: string | null;
}

interface PendingMailMessageState {
  pending: PendingMailMessage | null;
  set: (message: LinkedMessage | null, appAccountId?: string | null) => void;
  consume: (activeAccountId?: string | null) => LinkedMessage | null;
}

export const usePendingMailMessage = create<PendingMailMessageState>((set, get) => ({
  pending: null,
  set: (message, appAccountId = null) => set({ pending: message ? { message, appAccountId } : null }),
  consume: (activeAccountId = null) => {
    const pending = get().pending;
    if (pending === null) return null;
    set({ pending: null });
    if (pending.appAccountId !== null && pending.appAccountId !== activeAccountId) return null;
    return pending.message;
  },
}));

export function setPendingMailMessage(message: LinkedMessage | null, appAccountId: string | null = null): void {
  usePendingMailMessage.getState().set(message, appAccountId);
}
