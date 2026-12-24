import React from 'react';

import { usePendingMailMessage, type LinkedMessage, type PendingMailMessage } from '../navigation/pending-mail-message';
import { useAuthStore } from '../stores/auth-store';
import { useEmailStore } from '../stores/email-store';
import { rowAfterRemoval } from './use-message-pane';

export function linkedRowIndex<T extends { id: string; threadId?: string }>(
  rows: readonly T[],
  message: Pick<LinkedMessage, 'emailId' | 'jmapAccountId'> & { threadId?: string },
  accountOf: (row: T) => string | undefined,
  threading = false,
): number {
  const inAccount = (row: T) => accountOf(row) === message.jmapAccountId;
  const exact = rows.findIndex((row) => row.id === message.emailId && inAccount(row));
  if (exact >= 0 || !threading || !message.threadId) return exact;
  return rows.findIndex((row) => row.threadId === message.threadId && inAccount(row));
}

export function paneRowAfterRefresh<T extends { id: string; threadId?: string }>(
  rows: readonly T[],
  open: { params: { emailId: string; threadId?: string; jmapAccountId?: string } },
  page: { emailId: string; threadId?: string } | null,
  accountOf: (row: T) => string | undefined,
  keyOf: (row: T) => string,
  threading: boolean,
): { index: number; rowKey: string } | null {
  const target = page ?? { emailId: open.params.emailId, threadId: open.params.threadId };
  const index = linkedRowIndex(rows, { ...target, jmapAccountId: open.params.jmapAccountId }, accountOf, threading);
  if (index < 0) return null;
  return { index, rowKey: keyOf(rows[index]) };
}

export function linkedPaneParams(message: LinkedMessage, row: LinkedMessage): LinkedMessage {
  const same = row.emailId === message.emailId;
  const subject = message.subject ?? (same ? row.subject : undefined);
  const emailIds = message.emailIds ?? row.emailIds?.map((id) => (id === row.emailId ? message.emailId : id));
  return {
    ...row,
    emailId: message.emailId,
    threadId: message.threadId,
    subject,
    emailIds,
    action: message.action,
  };
}

export function pendingMessageAction(
  pending: PendingMailMessage | null,
  authAccountId: string | null,
  mailAccountId: string | null,
  enabled: boolean,
): 'consume' | 'drop' | 'wait' {
  if (pending === null) return 'wait';
  if (pending.appAccountId !== null && authAccountId !== pending.appAccountId) return 'drop';
  if (!enabled) return 'wait';
  if (pending.appAccountId !== null && mailAccountId !== pending.appAccountId) return 'wait';
  return 'consume';
}

export interface UnifiedRowRef {
  id: string;
  sourceAccountId: string;
  jmapAccountId: string;
  isShared?: boolean;
}

export function unifiedRowAccount(activeAccountId: string | null) {
  return (row: Pick<UnifiedRowRef, 'sourceAccountId' | 'jmapAccountId' | 'isShared'>) =>
    row.sourceAccountId !== activeAccountId ? '' : row.isShared ? row.jmapAccountId : undefined;
}

export function removeUnifiedPaneRow<T extends UnifiedRowRef>(
  rows: readonly T[],
  current: { rowKey: string; index: number; params: { emailId: string; jmapAccountId?: string } },
  activeAccountId: string | null,
  keyOf: (row: T) => string,
  removedEmailId?: string,
  activePage?: { emailId: string; rowKey: string; index: number } | null,
  alsoRemoved: readonly string[] = [],
): { rows: T[]; next: T | null } {
  const targetEmailId = removedEmailId ?? current.params.emailId;
  const targetRef = activePage && activePage.emailId === targetEmailId ? activePage : current;
  const accountOf = unifiedRowAccount(activeAccountId);
  const matches = (row: T) =>
    (targetRef.rowKey !== '' && (targetEmailId === current.params.emailId || targetRef === activePage) && keyOf(row) === targetRef.rowKey)
    || (row.id === targetEmailId && accountOf(row) === current.params.jmapAccountId);
  const others = new Set(alsoRemoved);
  const leaves = (row: T) => matches(row) || (others.has(row.id) && accountOf(row) === current.params.jmapAccountId);
  const removedIndex = rows.findIndex(matches);
  const removed = removedIndex >= 0 ? rows[removedIndex] : undefined;
  const remaining = rows.filter((row) => !leaves(row));
  const position = removedIndex >= 0 ? rows.slice(0, removedIndex).filter((row) => !leaves(row)).length : targetRef.index;
  if (position < 0) return { rows: remaining, next: null };
  const removedKey = removed ? keyOf(removed) : targetRef.rowKey;
  const sameAccount = (row: T) =>
    row.sourceAccountId === activeAccountId
    && (removed ? row.jmapAccountId === removed.jmapAccountId : accountOf(row) === current.params.jmapAccountId);
  const next = rowAfterRemoval(remaining, { rowKey: removedKey, index: position }, keyOf, sameAccount);
  return { rows: remaining, next };
}

export function useLinkedMessage(enabled: boolean, open: (message: LinkedMessage) => void): void {
  const pending = usePendingMailMessage((s) => s.pending);
  const authAccountId = useAuthStore((s) => s.activeAccountId);
  const mailAccountId = useEmailStore((s) => s.activeAccountId);
  const openRef = React.useRef(open);
  openRef.current = open;
  React.useEffect(() => {
    const livePending = usePendingMailMessage.getState().pending;
    const liveAuth = useAuthStore.getState().activeAccountId;
    const liveMail = useEmailStore.getState().activeAccountId;
    const action = pendingMessageAction(livePending, liveAuth, liveMail, enabled);
    if (action === 'wait') return;
    const message = usePendingMailMessage.getState().consume(liveAuth);
    if (action === 'consume' && message) openRef.current(message);
  }, [enabled, pending, authAccountId, mailAccountId]);
}
