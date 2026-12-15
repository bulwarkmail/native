import React from 'react';
import { create } from 'zustand';

import { useAccountStore } from '../stores/account-store';

export type QuickReplyBusy = 'checking' | 'sending';

interface QuickReplyState {
  drafts: Record<string, string>;
  busy: Record<string, QuickReplyBusy>;
}

const useQuickReplies = create<QuickReplyState>(() => ({ drafts: {}, busy: {} }));

export function quickReplyKey(login: string | null | undefined, jmapAccountId: string | undefined, emailId: string): string {
  return JSON.stringify([login ?? '', jmapAccountId ?? '', emailId]);
}

function loginOf(key: string): string {
  const [login] = JSON.parse(key) as [string, string, string];
  return login;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _dropped, ...rest } = record;
  return rest;
}

export function keepQuickReply(key: string, text: string): void {
  useQuickReplies.setState((s) => ({ drafts: text.length > 0 ? { ...s.drafts, [key]: text } : without(s.drafts, key) }));
}

export function readQuickReply(key: string): string {
  return useQuickReplies.getState().drafts[key] ?? '';
}

function setBusy(key: string, busy: QuickReplyBusy | null): void {
  useQuickReplies.setState((s) => ({ busy: busy ? { ...s.busy, [key]: busy } : without(s.busy, key) }));
}

export function forgetQuickReplies(keep: (login: string) => boolean = () => false): void {
  useQuickReplies.setState((s) => ({
    drafts: Object.fromEntries(Object.entries(s.drafts).filter(([key]) => keep(loginOf(key)))),
  }));
}

export function forgetQuickRepliesOf(login: string): void {
  forgetQuickReplies((other) => other !== login);
}

useAccountStore.subscribe((state, prev) => {
  if (state.accounts === prev.accounts) return;
  const logins = new Set(state.accounts.map((account) => account.id));
  forgetQuickReplies((login) => login === '' || logins.has(login));
});

export function useQuickReplyDraft(key: string) {
  const text = useQuickReplies((s) => s.drafts[key] ?? '');
  const busy = useQuickReplies((s) => s.busy[key] ?? null);
  const setText = React.useCallback((value: string) => keepQuickReply(key, value), [key]);
  const markSending = React.useCallback(() => setBusy(key, 'sending'), [key]);
  const run = React.useCallback(async (task: () => Promise<void>) => {
    if (useQuickReplies.getState().busy[key]) return;
    setBusy(key, 'checking');
    try {
      await task();
    } finally {
      setBusy(key, null);
    }
  }, [key]);
  const transfer = React.useCallback((to: (text: string) => void) => {
    const state = useQuickReplies.getState();
    if (state.busy[key]) return false;
    to(state.drafts[key] ?? '');
    return true;
  }, [key]);
  return { text, setText, busy, run, markSending, transfer };
}
