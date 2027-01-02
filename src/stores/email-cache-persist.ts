// Bounds for the email-store's persisted `email-cache` row.
//
// The whole cache is one AsyncStorage row, and Android can't read back a row
// over ~2 MB (CursorWindow). A list row is roughly 0.5-1 KB, so a few hundred
// of them keep the row well under that. Before this the row held every
// window the user had paged through, in every folder and account, and rows
// seeded from the offline body cache carried their full bodies.

import type { Email, Mailbox } from '../api/types';
import type { AccountSnapshot, MailboxSnapshot } from './email-store';

/**
 * Rows kept per folder. Matches the largest "emails per page" choice, so a
 * restored window still covers a full first page and the next refresh can
 * patch it with Email/queryChanges.
 */
export const PERSISTED_ROWS_PER_FOLDER = 100;
/** Rows kept across all folders and accounts. */
export const PERSISTED_ROWS_TOTAL = 500;
/**
 * Folders kept across all accounts. With up to 50 accounts, uncapped folder
 * lists can pass ~2 MB on their own and break Android's CursorWindow read.
 * Accounts past the budget keep only their own Inbox so the account switcher's
 * unread count still works, and drop `mailboxState` so the next switch runs a
 * full Mailbox/get.
 */
export const PERSISTED_MAILBOXES_TOTAL = 2_500;

/**
 * What the email-store persists: the active account's view in the shape an
 * account switch tucks it away in (its current folder lives in
 * `mailboxSnapshots` once, not also as `emails`), plus the other accounts.
 */
export interface PersistedEmailCache extends AccountSnapshot {
  accountSnapshots: Record<string, AccountSnapshot>;
  activeAccountId: string | null;
}

// A list needs the envelope only; a row seeded from the offline body cache
// also carries the message body.
function listRow(email: Email): Email {
  const {
    bodyValues: _bodyValues,
    htmlBody: _htmlBody,
    textBody: _textBody,
    bodyStructure: _bodyStructure,
    attachments: _attachments,
    headers: _headers,
    ...row
  } = email;
  return row;
}

function ownInboxOf(mailboxes: readonly Mailbox[]): Mailbox | undefined {
  return mailboxes.find((m) => m.role === 'inbox' && !m.isShared);
}

/**
 * Caps the cache at {@link PERSISTED_ROWS_PER_FOLDER} rows per folder,
 * {@link PERSISTED_ROWS_TOTAL} rows overall, and {@link PERSISTED_MAILBOXES_TOTAL}
 * folders overall. The active account's current folder and folder list are
 * filled first, then the other accounts'. A window is cut to a prefix, which
 * keeps its queryState valid; a folder the row budget can't reach is dropped
 * and loads from the server when opened. An account whose folder list does not
 * fit keeps only its own Inbox (for switcher unread badges) and clears
 * `mailboxState` so switching to it runs a full Mailbox/get. The active
 * account's entry in `accountSnapshots` is a stale copy of the view and is
 * left out.
 */
export function boundEmailCache(cache: PersistedEmailCache): PersistedEmailCache {
  let rowBudget = PERSISTED_ROWS_TOTAL;
  let mailboxBudget = PERSISTED_MAILBOXES_TOTAL;

  const boundMailboxes = (
    account: AccountSnapshot,
    isActive: boolean,
  ): Pick<AccountSnapshot, 'mailboxes' | 'mailboxState' | 'currentMailboxId'> => {
    const list = account.mailboxes ?? [];
    if (list.length <= mailboxBudget) {
      mailboxBudget -= list.length;
      return { mailboxes: list, mailboxState: account.mailboxState, currentMailboxId: account.currentMailboxId };
    }
    const inbox = ownInboxOf(list);
    const kept: Mailbox[] = [];
    if (isActive && mailboxBudget > 0) {
      const add = (m: Mailbox | undefined) => {
        if (m && !kept.includes(m) && kept.length < mailboxBudget) kept.push(m);
      };
      add(inbox);
      if (account.currentMailboxId) add(list.find((m) => m.id === account.currentMailboxId));
      for (const m of list) {
        if (kept.length >= mailboxBudget) break;
        add(m);
      }
      mailboxBudget = 0;
    } else if (inbox) {
      kept.push(inbox);
      if (mailboxBudget > 0) mailboxBudget = Math.max(0, mailboxBudget - 1);
    }
    const hasCurrent = account.currentMailboxId !== null && kept.some((m) => m.id === account.currentMailboxId);
    const currentMailboxId = hasCurrent ? account.currentMailboxId : (inbox?.id ?? kept[0]?.id ?? null);
    return { mailboxes: kept, mailboxState: undefined, currentMailboxId };
  };

  const bound = (account: AccountSnapshot, isActive: boolean): AccountSnapshot => {
    const boxes = boundMailboxes(account, isActive);
    const ids = Object.keys(account.mailboxSnapshots);
    const current = boxes.currentMailboxId;
    if (current && ids.includes(current)) {
      ids.splice(ids.indexOf(current), 1);
      ids.unshift(current);
    }
    const mailboxSnapshots: Record<string, MailboxSnapshot> = {};
    for (const id of ids) {
      const snap = account.mailboxSnapshots[id];
      const rows = Math.min(snap.emails.length, PERSISTED_ROWS_PER_FOLDER, rowBudget);
      if (rows === 0 && snap.emails.length > 0) continue;
      rowBudget -= rows;
      mailboxSnapshots[id] = { ...snap, emails: snap.emails.slice(0, rows).map(listRow) };
    }
    return { ...account, ...boxes, mailboxSnapshots };
  };

  const { accountSnapshots, activeAccountId, ...active } = cache;
  const view = bound(active, true);
  const others: Record<string, AccountSnapshot> = {};
  for (const [id, account] of Object.entries(accountSnapshots)) {
    if (id !== activeAccountId) others[id] = bound(account, false);
  }
  return { ...view, accountSnapshots: others, activeAccountId };
}
