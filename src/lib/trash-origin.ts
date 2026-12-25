/**
 * Where a message was before it went to Trash, so "Restore" can put it back
 * there (webmail lib/trash-origin.ts, e8d8486b8). JMAP doesn't keep that, so
 * this device notes it when the app moves mail to Trash. A message deleted
 * elsewhere, or one whose folder is gone, goes back by what it is: a draft to
 * Drafts, a message the user sent to Sent, anything else to the Inbox of its
 * own account. Kept in memory and in AsyncStorage, the last 2000 messages.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Email } from '../api/types';
import { senderWarningOf } from './email-headers';

const KEY = 'bulwark.trashOrigin.v1';
const KEPT = 2000;

interface OriginMailbox {
  id: string;
  role?: string | null;
  isShared?: boolean;
  accountId?: string;
  myRights?: { mayAddItems?: boolean } | null;
}

/** The message to restore: its id, and what says whether it is a draft or one the user sent. */
type RestoredEmail = Pick<Email, 'id'> & Partial<Pick<Email, 'keywords' | 'from' | 'headers'>>;

// Insertion order is age: the oldest go first when the list is full.
let origins = new Map<string, string>();
let loaded: Promise<void> | null = null;

// Email and folder ids repeat between logins. A note of an app version that
// left the login out has only the last two parts.
const oldKeyOf = (emailId: string, trashMailboxId: string) => `${trashMailboxId}|${emailId}`;
const keyOf = (emailId: string, trashMailboxId: string, login: string | null) => `${login ?? ''}|${oldKeyOf(emailId, trashMailboxId)}`;

/** Reads what an earlier run noted; later notes of this run win. */
export function loadTrashOrigins(): Promise<void> {
  loaded ??= (async () => {
    try {
      const raw = await AsyncStorage.getItem(KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const merged = new Map<string, string>();
      for (const [key, mailboxId] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof mailboxId === 'string') merged.set(key, mailboxId);
      }
      for (const [key, mailboxId] of origins) {
        merged.delete(key);
        merged.set(key, mailboxId);
      }
      origins = merged;
    } catch {
      // Unreadable: Restore goes by what the message is.
    }
  })();
  return loaded;
}

function persist(): void {
  try {
    void AsyncStorage.setItem(KEY, JSON.stringify(Object.fromEntries(origins))).catch(() => undefined);
  } catch {
    // Storage off: Restore goes by what the message is.
  }
}

function trim(): void {
  for (const key of [...origins.keys()].slice(0, Math.max(0, origins.size - KEPT))) origins.delete(key);
}

/**
 * Notes the folder (its list id) each message left for the Trash folder
 * `trashMailboxId` of `login` (its registry id). Restore sees it at once; it
 * is saved once what earlier runs noted has been read, which a save before
 * that replaced on a cold start.
 */
export function rememberTrashOrigins(emailIds: readonly string[], fromMailboxId: string, trashMailboxId: string, login: string | null): Promise<void> {
  if (emailIds.length === 0) return Promise.resolve();
  for (const id of emailIds) {
    const key = keyOf(id, trashMailboxId, login);
    origins.delete(key);
    origins.set(key, fromMailboxId);
  }
  trim();
  return loadTrashOrigins().then(() => {
    trim();
    persist();
  });
}

/** The folder with this role in the account a message in `trash` lives in. */
function folderFor(
  role: 'inbox' | 'drafts' | 'sent',
  trash: OriginMailbox | undefined,
  mailboxes: readonly OriginMailbox[],
): OriginMailbox | undefined {
  if (trash?.isShared) return mailboxes.find((m) => m.isShared && m.role === role && m.accountId === trash.accountId);
  return mailboxes.find((m) => !m.isShared && m.role === role);
}

/** Whether the message is from one of the user's addresses, and not one that failed the sender checks. */
function isSentByUser(email: RestoredEmail, ownAddresses: readonly string[]): boolean {
  const from = email.from?.[0]?.email?.trim().toLowerCase();
  return !!from
    && ownAddresses.some((address) => address.trim().toLowerCase() === from)
    && senderWarningOf(email)?.status !== 'failed';
}

/**
 * Where Restore puts a message of the Trash folder `trashMailboxId`: the
 * folder it was in, if that still exists and takes mail, else its account's
 * Drafts, Sent or Inbox by what it is. `ownAddresses` are the user's, `login`
 * is the login the message is in.
 */
export function restoreTarget(
  email: RestoredEmail,
  trashMailboxId: string,
  mailboxes: readonly OriginMailbox[],
  ownAddresses: readonly string[],
  login: string | null,
): string | undefined {
  const trash = mailboxes.find((m) => m.id === trashMailboxId);
  const origin = origins.get(keyOf(email.id, trashMailboxId, login)) ?? origins.get(oldKeyOf(email.id, trashMailboxId));
  const mailbox = origin ? mailboxes.find((m) => m.id === origin) : undefined;
  if (mailbox && mailbox.role !== 'trash' && mailbox.myRights?.mayAddItems !== false
    && !!mailbox.isShared === !!trash?.isShared && (!trash?.isShared || mailbox.accountId === trash.accountId)) {
    return mailbox.id;
  }
  const role = email.keywords?.$draft ? 'drafts' : isSentByUser(email, ownAddresses) ? 'sent' : 'inbox';
  const folder = folderFor(role, trash, mailboxes);
  return (folder && folder.myRights?.mayAddItems !== false ? folder : folderFor('inbox', trash, mailboxes))?.id;
}

/** One place for several messages: where they all belong, or the Inbox when they differ. */
export function restoreTargetForAll(
  emails: readonly RestoredEmail[],
  trashMailboxId: string,
  mailboxes: readonly OriginMailbox[],
  ownAddresses: readonly string[],
  login: string | null,
): string | undefined {
  if (emails.length === 0) return undefined;
  const targets = new Set(emails.map((email) => restoreTarget(email, trashMailboxId, mailboxes, ownAddresses, login)));
  if (targets.size === 1) return [...targets][0];
  return folderFor('inbox', mailboxes.find((m) => m.id === trashMailboxId), mailboxes)?.id;
}

export function resetTrashOriginsForTests(): void {
  origins = new Map();
  loaded = null;
}
