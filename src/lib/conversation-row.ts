import type { Email, Mailbox } from '../api/types';
import { groupByThread, rowKeyOf } from './thread-utils';

export type RowAction =
  | 'delete'
  | 'move'
  | 'archive'
  | 'spam'
  | 'notSpam'
  | 'read'
  | 'star'
  | 'tag'
  | 'pin'
  | 'removeFromFolder'
  | 'copy';

export interface RowWhere {
  /** The role of the folder the list shows (null for a view of several). */
  folderRole: string | null | undefined;
  inSent: (email: Email) => boolean;
  inDrafts: (email: Email) => boolean;
  inJunk: (email: Email) => boolean;
}

/**
 * The folder a list shows, given its scope (`effectiveFolderScope`): the open
 * one, the one picked in the filters, or none when it spans the folders.
 */
export function listFolder(
  scope: string,
  openMailboxId: string | null,
  mailboxes: readonly Mailbox[],
): Mailbox | undefined {
  if (scope === 'all') return undefined;
  const id = scope === 'current' ? openMailboxId : scope;
  return mailboxes.find((m) => m.id === id);
}

/**
 * Rule for acting on a conversation row or the whole open conversation:
 * - No action touches a draft outside Drafts.
 * - Archive and Spam leave the user's Sent copies in Sent (unless Sent itself is open).
 * - Not spam takes only what is in Junk, also of a single message: the rest stays where it is filed.
 * - Every other action on a single message acts on it as it is.
 */
export function rowMessages(members: Email[], action: RowAction, where: RowWhere): Email[] {
  if (action === 'notSpam') return members.filter(where.inJunk);
  if (members.length < 2) return members;
  return members.filter((email) => {
    const draft = email.keywords?.$draft === true || where.inDrafts(email);
    if (draft && where.folderRole !== 'drafts') return false;
    if ((action === 'archive' || action === 'spam') && where.folderRole !== 'sent' && where.inSent(email)) {
      return false;
    }
    return true;
  });
}

/**
 * The messages a selection-bar action takes: each ticked conversation goes by
 * the rule for its row, so a message with a row of its own is taken as it is
 * (webmail rowSelection).
 */
export function selectionMessages(
  selected: Email[],
  action: RowAction,
  where: RowWhere,
  disableThreading: boolean,
): Email[] {
  return [...groupByThread(selected, disableThreading).values()]
    .flatMap((members) => rowMessages(members, action, where));
}

export function sentCopiesOutsideFolder(
  members: Email[],
  where: { folderRole: string | null | undefined; inSent: (email: Email) => boolean },
): number {
  return where.folderRole === 'sent' ? 0 : members.filter(where.inSent).length;
}

/**
 * Whether every member in a set is already starred (`all`) or at least one is (`any`).
 * Used when unstarring a collapsed conversation row so mixed star state clears every member.
 */
export function starToggleTarget(members: readonly Email[]): boolean {
  if (members.length === 0) return true;
  return !members.some((e) => e.keywords?.$flagged === true);
}

export function rowKeysOf(emails: readonly Email[]): string[] {
  return emails.map(rowKeyOf);
}
