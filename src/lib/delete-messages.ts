import type { Email, Mailbox } from '../api/types';
import type { DeleteAction } from '../stores/settings-store';

/** The raw mailbox ids a message currently belongs to. */
export function folderIdsOf(email: Pick<Email, 'mailboxIds'>): string[] {
  return Object.keys(email.mailboxIds ?? {}).filter((id) => email.mailboxIds![id]);
}

/** Return a copy of `current` containing all truthy entries except `removeId`. */
export function mailboxesWithout(
  current: Record<string, boolean> | undefined,
  removeId: string,
): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const [id, present] of Object.entries(current ?? {})) {
    if (present && id !== removeId) next[id] = true;
  }
  return next;
}

export interface DeletePolicy {
  /** Raw ids of the account's Trash mailboxes. */
  trashIds: ReadonlySet<string>;
  /** Raw ids of the account's Junk/Spam mailboxes. */
  junkIds: ReadonlySet<string>;
  /** Raw mailbox id of the folder currently viewed, or null in cross-folder search/views. */
  viewedMailboxId?: string | null;
  /** Role currently viewed in a unified role view (e.g. 'trash' or 'junk'). */
  viewedRole?: string | null;
  deleteAction: DeleteAction;
  permanentlyDeleteJunk: boolean;
}

/**
 * Whether deleting `email` permanently destroys it rather than moving it to
 * Trash or removing it from Trash/Junk while keeping another folder copy
 * (webmail stores/email/deletes.ts #2175).
 */
export function destroysOnDelete(
  email: Pick<Email, 'mailboxIds'>,
  policy: DeletePolicy,
): boolean {
  if (policy.deleteAction === 'permanent') return true;
  const ids = folderIdsOf(email);
  if (ids.length === 0) return false;
  return ids.every((id) => policy.trashIds.has(id) || (policy.permanentlyDeleteJunk && policy.junkIds.has(id)));
}

/**
 * When viewing Trash (or Junk with `permanentlyDeleteJunk`) and a message is
 * in that viewed folder AND also filed in another folder outside Trash/Junk,
 * return the viewed Trash/Junk id to drop instead of destroying the other
 * folder's copy. Returns null in cross-folder search or non-destroying views
 * so deleting moves the message to Trash rather than leaving a copy behind.
 */
export function folderToLeaveOnDelete(
  email: Pick<Email, 'mailboxIds'>,
  policy: DeletePolicy,
): string | null {
  if (policy.deleteAction === 'permanent') return null;
  const ids = folderIdsOf(email);
  if (ids.length < 2) return null;
  const destroying = (id: string) => policy.trashIds.has(id) || (policy.permanentlyDeleteJunk && policy.junkIds.has(id));
  if (!ids.some((id) => !destroying(id))) return null;
  if (policy.viewedMailboxId) {
    if (destroying(policy.viewedMailboxId) && email.mailboxIds?.[policy.viewedMailboxId]) {
      return policy.viewedMailboxId;
    }
    return null;
  }
  if (policy.viewedRole === 'trash') {
    return ids.find((id) => policy.trashIds.has(id)) ?? null;
  }
  if ((policy.viewedRole === 'junk' || policy.viewedRole === 'spam') && policy.permanentlyDeleteJunk) {
    return ids.find((id) => policy.junkIds.has(id)) ?? null;
  }
  return null;
}

export interface DeletePartition<T extends Pick<Email, 'id' | 'mailboxIds'> = Email> {
  forever: T[];
  leave: Array<{ email: T; leaveMailboxId: string }>;
  trash: T[];
}

/**
 * Partition messages to delete by each message's own mailbox membership so
 * deleting mixed search results never depends solely on the previously browsed
 * folder (#2175).
 */
export function partitionDelete<T extends Pick<Email, 'id' | 'mailboxIds'>>(
  emails: readonly T[],
  policy: DeletePolicy,
): DeletePartition<T> {
  const forever: T[] = [];
  const leave: Array<{ email: T; leaveMailboxId: string }> = [];
  const trash: T[] = [];
  for (const email of emails) {
    if (destroysOnDelete(email, policy)) {
      forever.push(email);
      continue;
    }
    const leaveMailboxId = folderToLeaveOnDelete(email, policy);
    if (leaveMailboxId) leave.push({ email, leaveMailboxId });
    else trash.push(email);
  }
  return { forever, leave, trash };
}

/** Build a DeletePolicy from an account's scoped mailbox list. */
export function deletePolicyFor(
  mailboxes: readonly Pick<Mailbox, 'id' | 'originalId' | 'role'>[],
  opts: {
    viewedMailboxId?: string | null;
    viewedRole?: string | null;
    deleteAction: DeleteAction;
    permanentlyDeleteJunk: boolean;
  },
): DeletePolicy {
  const trashIds = new Set<string>();
  const junkIds = new Set<string>();
  for (const m of mailboxes) {
    const raw = m.originalId ?? m.id;
    if (m.role === 'trash') {
      trashIds.add(raw);
      trashIds.add(m.id);
    } else if (m.role === 'junk' || m.role === 'spam') {
      junkIds.add(raw);
      junkIds.add(m.id);
    }
  }
  return {
    trashIds,
    junkIds,
    viewedMailboxId: opts.viewedMailboxId ?? null,
    viewedRole: opts.viewedRole ?? null,
    deleteAction: opts.deleteAction,
    permanentlyDeleteJunk: opts.permanentlyDeleteJunk,
  };
}
