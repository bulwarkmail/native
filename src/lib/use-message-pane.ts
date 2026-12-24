import React from 'react';
import { useAuthStore } from '../stores/auth-store';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/types';
import type { Email } from '../api/types';
import { collapseThreads } from './thread-utils';

export type ThreadParams = RootStackParamList['EmailThread'];

/** What the message pane shows: the viewer's route params plus the row it came from. */
export interface PaneMessage {
  params: ThreadParams;
  rowKey: string;
  /** Position of the row in the list when it was opened. */
  index: number;
}

/**
 * The row to show once the open message has left the list (deleted, archived,
 * moved, marked spam): the one that took its place, or the new last row, as
 * Apple Mail does. With `eligible`, the nearest such row that passes it, first
 * towards the end of the list. Null when there is none or the message is
 * still there.
 */
export function rowAfterRemoval<T>(
  rows: readonly T[],
  open: Pick<PaneMessage, 'rowKey' | 'index'>,
  keyOf: (row: T) => string,
  eligible: (row: T) => boolean = () => true,
): T | null {
  if (rows.length === 0) return null;
  const start = Math.max(0, Math.min(open.index, rows.length - 1));
  let next: T | undefined;
  for (let i = start; i < rows.length && next === undefined; i++) if (eligible(rows[i])) next = rows[i];
  for (let i = start - 1; i >= 0 && next === undefined; i--) if (eligible(rows[i])) next = rows[i];
  return next !== undefined && keyOf(next) !== open.rowKey ? next : null;
}

export function pendingStillListed(
  pending: ReadonlySet<string>,
  emails: readonly Email[],
  keyOf: (email: Email) => string,
): ReadonlySet<string> {
  if (pending.size === 0) return pending;
  const listed = new Set(emails.map(keyOf));
  const kept = [...pending].filter((key) => listed.has(key));
  return kept.length === pending.size ? pending : new Set(kept);
}

export function paneRows(emails: readonly Email[], removed: ReadonlySet<string>, keyOf: (email: Email) => string, disableThreading: boolean): Email[] {
  return collapseThreads(removed.size === 0 ? [...emails] : emails.filter((email) => !removed.has(keyOf(email))), disableThreading);
}

export function paneNextAfterRemoval(
  emails: readonly Email[],
  pending: ReadonlySet<string>,
  open: Pick<PaneMessage, 'rowKey' | 'index'>,
  gone: readonly string[],
  keyOf: (email: Email) => string,
  disableThreading: boolean,
): { pending: ReadonlySet<string>; rows: Email[]; next: Email | null } {
  const leaving = new Set(gone);
  const earlier = new Set([...pendingStillListed(pending, emails, keyOf)].filter((key) => !leaving.has(key)));
  const at = paneRows(emails, earlier, keyOf, disableThreading).findIndex((row) => keyOf(row) === open.rowKey);
  const removed = new Set([...earlier, ...leaving]);
  const rows = paneRows(emails, removed, keyOf, disableThreading);
  return { pending: removed, rows, next: rowAfterRemoval(rows, { rowKey: open.rowKey, index: at >= 0 ? at : open.index }, keyOf) };
}

export interface PanePage {
  emailId: string;
  threadId?: string;
}

export function settledParams(params: ThreadParams, page: PanePage | null, actionDone: boolean): ThreadParams {
  const { action, fromPane: _fromPane, ...rest } = params;
  const moved = page !== null && page.emailId !== params.emailId;
  if (moved) {
    const { subject: _subject, ...others } = rest;
    return { ...others, emailId: page.emailId, threadId: page.threadId ?? rest.threadId };
  }
  return { ...rest, ...(action && !actionDone ? { action } : null) };
}

export type FoldOut = 'stay' | 'close' | 'park' | 'handoff';

export function foldOutStep({ isSplit, hasOpen, turnedOff, focused, ownAccount = true }: {
  isSplit: boolean;
  hasOpen: boolean;
  turnedOff: boolean;
  focused: boolean;
  ownAccount?: boolean;
}): FoldOut {
  if (isSplit || !hasOpen) return 'stay';
  if (turnedOff || !ownAccount) return 'close';
  return focused ? 'handoff' : 'park';
}

export interface ShownList<U> {
  mailboxId: string | null;
  unified: U;
  accountId?: string | null;
}

export function leavesShownList<U>(prev: ShownList<U>, next: ShownList<U>): boolean {
  if (prev.unified !== next.unified) return true;
  if (prev.accountId && prev.accountId !== next.accountId) return true;
  return prev.mailboxId !== null && prev.mailboxId !== next.mailboxId;
}

/**
 * The message shown next to a list where there is room (`mailLayoutFor`),
 * for the Mail tab and the unified views; `MessagePane` draws it. When the
 * room gets too narrow (split-screen, a fold, a rotation) with a message
 * open, the message moves to the stack so it stays on screen. `turnedOff`: the reading pane
 * setting turned the split off (#93), from Settings, so the screen is not on
 * show, and the message is let go instead.
 */
export function useMessagePane(
  navigation: Pick<NativeStackNavigationProp<RootStackParamList>, 'navigate'>,
  isSplit: boolean,
  turnedOff: boolean,
  focused: boolean,
) {
  const [open, setOpen] = React.useState<PaneMessage | null>(null);
  // The pager in the pane can move to another message; the list follows it.
  const [activeKey, setActiveKey] = React.useState<string | null>(null);
  const openRef = React.useRef(open);
  openRef.current = open;
  const pageRef = React.useRef<PanePage | null>(null);
  const ownerRef = React.useRef<string | null>(null);
  const account = useAuthStore((s) => s.activeAccountId);
  const actionDoneRef = React.useRef(false);
  const forget = React.useCallback(() => {
    pageRef.current = null;
    actionDoneRef.current = false;
  }, []);

  const show = React.useCallback((message: PaneMessage) => {
    forget();
    ownerRef.current = useAuthStore.getState().activeAccountId;
    openRef.current = message;
    setOpen(message);
    setActiveKey(message.index >= 0 ? message.rowKey : null);
  }, [forget]);
  const close = React.useCallback(() => {
    forget();
    openRef.current = null;
    setOpen(null);
    setActiveKey(null);
  }, [forget]);
  // The viewer opened another message itself: it takes the open one's place.
  const replace = React.useCallback((params: ThreadParams) => {
    forget();
    setOpen({ params, rowKey: params.emailId, index: openRef.current?.index ?? 0 });
  }, [forget]);
  const follow = React.useCallback((page: PanePage) => {
    pageRef.current = page;
  }, []);
  const settleAction = React.useCallback(() => {
    actionDoneRef.current = true;
  }, []);
  const place = React.useCallback((index: number, rowKey: string) => {
    setOpen((current) => (current && (current.index !== index || current.rowKey !== rowKey)
      ? { ...current, index, rowKey }
      : current));
    setActiveKey(rowKey);
  }, []);

  React.useEffect(() => {
    if (!openRef.current) return;
    if (ownerRef.current === null) ownerRef.current = account;
    else if (ownerRef.current !== account) close();
  }, [account, close]);

  React.useEffect(() => {
    const current = openRef.current;
    const live = useAuthStore.getState().activeAccountId;
    const ownAccount = ownerRef.current === null || ownerRef.current === live;
    const step = foldOutStep({ isSplit, hasOpen: current !== null, turnedOff, focused, ownAccount });
    if (step === 'stay' || !current) return;
    if (step === 'close') {
      close();
      return;
    }
    const params = settledParams(current.params, pageRef.current, actionDoneRef.current);
    if (step === 'park') {
      forget();
      setOpen({ ...current, params });
      return;
    }
    navigation.navigate('EmailThread', { ...params, fromPane: true });
    close();
  }, [isSplit, turnedOff, focused, navigation, close, forget]);

  return { open, openRef, pageRef, activeKey, setActiveKey, show, close, replace, place, follow, settleAction };
}
