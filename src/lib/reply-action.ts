import React from 'react';

import { useAuthStore } from '../stores/auth-store';

export function openReplyWhenReady(
  prepared: Promise<unknown>,
  waitMs: number,
  stillWanted: () => boolean,
  open: () => void,
): Promise<void> {
  return Promise.race([prepared, new Promise((resolve) => setTimeout(resolve, waitMs))]).then(() => {
    if (stillWanted()) open();
  });
}

export function replyActionToHandBack<A>({ action, opened, samePage }: { action: A | undefined; opened: boolean; samePage: boolean }): A | undefined {
  return !opened && samePage ? action : undefined;
}

export interface ReplyAction {
  opened: React.RefObject<boolean>;
  handBack: () => void;
  settle: () => void;
}

export function useReplyAction<M>({ wanted, message, focused, waitMs, start }: {
  wanted: boolean;
  message: M | null;
  focused: boolean;
  waitMs: number;
  start: (message: M) => { prepared: Promise<unknown>; open: () => void };
}): ReplyAction {
  const pending = React.useRef(wanted);
  const opened = React.useRef(false);
  const handedBack = React.useRef(false);
  const mounted = React.useRef(true);
  const focusedRef = React.useRef(focused);
  focusedRef.current = focused;
  const startRef = React.useRef(start);
  startRef.current = start;
  const messageRef = React.useRef(message);
  messageRef.current = message;
  const ready = message !== null;
  React.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  React.useEffect(() => {
    const current = messageRef.current;
    if (!pending.current || current === null || !focused) return;
    pending.current = false;
    const account = useAuthStore.getState().activeAccountId;
    const stillWanted = () => mounted.current && !handedBack.current && useAuthStore.getState().activeAccountId === account;
    const { prepared, open } = startRef.current(current);
    void openReplyWhenReady(prepared, waitMs, stillWanted, () => {
      if (opened.current) return;
      if (!focusedRef.current) {
        pending.current = true;
        return;
      }
      opened.current = true;
      open();
    });
  }, [ready, focused, waitMs]);
  const handBack = React.useCallback(() => { handedBack.current = true; }, []);
  const settle = React.useCallback(() => {
    pending.current = false;
    opened.current = true;
  }, []);
  return { opened, handBack, settle };
}
