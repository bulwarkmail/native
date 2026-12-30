import { AppState } from 'react-native';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createPersistStorage, memoizeSlice } from './persist-storage';
import { boundEmailCache, type PersistedEmailCache } from './email-cache-persist';
import type { Email, Mailbox, StateChange, Thread } from '../api/types';
import { jmapClient } from '../api/jmap-client';
import {
  getMailboxes as fetchMailboxes,
  getMailboxesWithState,
  getSharedMailboxes,
  getMailboxesByIds,
  getMailboxChanges,
  queryEmailPage,
  queryEmailPagesAcrossAccounts,
  getEmailListDelta,
  getEmails as fetchEmails,
  getEmailsWithState,
  getEmailChanges,
  getThreads,
  getFullEmail,
  importEmailBlob,
  getSearchSnippets,
  patchKeywordsForEmails,
  patchKeywordsPerEmail,
  moveEmail,
  moveEmails as apiMoveEmails,
  archiveEmails as apiArchiveEmails,
  deleteEmail as apiDeleteEmail,
  deleteEmails as apiDeleteEmails,
  restoreEmailMailboxes,
  searchEmails as apiSearchEmails,
  markAsSpam as apiMarkAsSpam,
  undoSpam as apiUndoSpam,
  destroyEmails as apiDestroyEmails,
  createMailbox,
  unprefixMailboxId,
  type EmailChangesResult,
} from '../api/email';
import { CAPABILITIES } from '../api/types';
import { applyOwnWritesToList, ownEmailWritesBetween, whenOwnWritesSettled } from '../api/own-writes';
import { provideLoadedMailboxes } from '../lib/mailbox-source';
import { useNetworkStore } from './network-store';
import { JMAPMethodError, failedIdsOf } from '../api/jmap-result';
import { isTransientNetworkError } from '../lib/network-error';
import { LoginMovedError, stayInLogin } from '../lib/login-guard';
import {
  mailboxesForSiblingOf, sharedAccountOf, mailboxesOfAccount, findJunkMailbox, findArchiveMailbox, findTrashMailbox, ownMailboxes,
} from '../lib/mailbox-tree';
import { dayEnd, dayStart } from '../lib/calendar-day';
import { sizeFilterBytes, textConditions } from '../lib/search-utils';
import { filterHasSnippetTerms, withSearchSnippets, type SnippetBatch } from '../lib/search-snippet';
import { collapseThreads, rowKeyOf } from '../lib/thread-utils';
import { compareEmails, levelKeyword, orderForMailbox, sanitizeSortLevels, type SortLevel } from '../lib/message-list-order';
import { buildListSort, markKeywordSortUnsupported } from '../lib/keyword-sort-polarity';
import { generateAccountId } from '../lib/account-utils';
import { applyKeywordPatch, revertKeywordPatch, type KeywordPatch } from '../lib/keyword-patch';
import { rememberTrashOrigins } from '../lib/trash-origin';
import {
  deletePolicyFor,
  destroysOnDelete as messageDestroysOnDelete,
  folderIdsOf,
  mailboxesWithout,
  partitionDelete,
} from '../lib/delete-messages';
import { t } from './locale-store';
import { useSettingsStore } from './settings-store';
import { useOfflineCacheStore } from './offline-cache-store';
import { useOutboxStore, applyOrQueue, applyOrQueueBatch, type OutboxOp } from './outbox-store';
import { useTagCountsStore } from './tag-counts-store';
import { patchDetail, peekDetail } from '../lib/email-detail-cache';

// ── Refresh coalescing ─────────────────────────────────────────────────
// Push events, mount effects and post-action follow-ups all call
// fetchMailboxes()/refreshEmails(); overlapping runs only multiply requests
// (and trip maxConcurrentRequests / 429 on Stalwart). Share the in-flight run
// per key and queue at most one re-run, like the webmail's `coalesceRefresh`
// (#780).
const inflightRefresh = new Map<string, Promise<void>>();
const queuedRefresh = new Set<string>();
// Tracks whether a folder's base view is currently paging from the offline
// cache and whether more cached rows may remain. Keyed by account+folder so
// in-place row mutations (mark read, star, delete) do not lose paging state.
const localFolderPages = new Map<string, boolean>();
const localFolderKey = (accountId: string | null, mailboxId: string) => `${accountId ?? ''}\0${mailboxId}`;

function coalesceRefresh(key: string, run: () => Promise<void>): Promise<void> {
  const current = inflightRefresh.get(key);
  if (current) {
    queuedRefresh.add(key);
    return current;
  }
  const p = (async () => {
    try {
      await run();
    } finally {
      inflightRefresh.delete(key);
      if (queuedRefresh.delete(key)) void coalesceRefresh(key, run);
    }
  })();
  inflightRefresh.set(key, p);
  return p;
}

// Accounts that already got their one automatic mailbox re-fetch after an
// empty/failed first load (Stalwart provisions folders lazily at first login,
// #217). Keyed by the registry account id.
const provisionRetried = new Set<string>();

// Keep the offline body cache consistent with an optimistic/queued mutation so
// re-opening a message while offline shows the change. Fire-and-forget.
function patchCache(
  id: string,
  changes: { keywords?: KeywordPatch; mailboxIds?: Record<string, boolean> },
  accountId?: string,
): void {
  void useOfflineCacheStore.getState().patch(id, changes, accountId);
}
function dropFromCache(ids: string[], accountId?: string): void {
  void useOfflineCacheStore.getState().remove(ids, accountId);
}
// Compute an email's full mailboxIds map after removing one mailbox and adding
// another — the idempotent target the outbox replays for a move/trash.
function mailboxesAfterMove(
  current: Record<string, boolean> | undefined,
  fromMailboxId: string | null,
  toMailboxId: string,
): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const [id, present] of Object.entries(current ?? {})) {
    if (present && id !== fromMailboxId) next[id] = true;
  }
  next[toMailboxId] = true;
  return next;
}

// Whether a message is known to be in a folder; one without a folder list
// counts, as the caller names the folder it saw it in.
function isInFolder(email: Email | undefined, mailboxId: string): boolean {
  return !email || folderIdsOf(email).length === 0 || !!email.mailboxIds[mailboxId];
}
// The folders a message is in once moved: out of `fromId`, or out of all of
// them when it isn't in that one, so it never stays where it was found.
function moveTarget(email: Email | undefined, fromId: string, toId: string): Record<string, boolean> {
  return isInFolder(email, fromId) ? mailboxesAfterMove(email?.mailboxIds, fromId, toId) : { [toId]: true };
}

// Where a folder actually lives. The user's own folders keep their raw JMAP id
// and get no account override, so every existing call path stays exactly as it
// was; a shared (Stalwart group account) folder resolves to its owning account
// plus the unprefixed id the server knows it by.
interface MailboxRef {
  /** JMAP account override — undefined for the user's own folders. */
  accountId?: string;
  /** Id to send to the server, with any `<accountId>:` prefix stripped. */
  id: string;
}

function refFor(mailboxes: Mailbox[], mailboxId: string): MailboxRef {
  const mailbox = mailboxes.find((m) => m.id === mailboxId);
  // A shared folder that is gone from the list (the share was withdrawn) still
  // names its account: read as an own folder, its ids would name own mail.
  const gone = mailbox ? undefined : sharedAccountOf(mailboxId);
  if (gone) return { accountId: gone, id: mailboxId.slice(gone.length + 1) };
  if (!mailbox?.isShared) return { id: mailboxId };
  return { accountId: mailbox.accountId, id: mailbox.originalId ?? mailboxId };
}

function rawMailboxId(mailboxes: Mailbox[], mailboxId: string): string {
  return refFor(mailboxes, mailboxId).id;
}

// The folder (list id) the rows on screen come from: one picked in the search
// filter, else the open folder.
function listedMailboxId(state: EmailState): string | null {
  const scope = effectiveFolderScope(state.searchQuery, state.filters, openRoleOf(state));
  return scope === 'current' || scope === 'all' ? state.currentMailboxId : scope;
}

// The JMAP account behind the folder currently listed. Undefined for the
// user's own folders, which keeps every own-mail call on the default path.
function currentAccountId(state: EmailState): string | undefined {
  const mailboxId = listedMailboxId(state);
  return mailboxId ? refFor(state.mailboxes, mailboxId).accountId : undefined;
}

/**
 * What stays on screen while the list of `next` loads, when the rows of
 * `state` would. A folder's rows don't carry their JMAP account, it is read
 * from the folder listed: once that is another account's, the same ids name
 * other messages there, and an action on such a row would hit those.
 */
function withoutRowsOfOthers(state: EmailState, next: Partial<EmailState>): Partial<EmailState> {
  if (currentAccountId(state) === currentAccountId({ ...state, ...next })) return {};
  const emails = state.emails.filter((e) => !!e.jmapAccountId);
  return emails.length === state.emails.length ? {} : { emails, totalEmails: emails.length, queryState: undefined };
}

/**
 * A message acted on from the viewer: the copy the viewer holds and the JMAP
 * account it lives in (undefined = the user's own). The loaded list only
 * holds the open folder's account and ids are only unique per account, so a
 * row with the same id is another message unless the accounts match (B3).
 */
export interface ViewedEmail {
  email: Email;
  accountId?: string;
}

/** Report phishing: also set `keywords` ($phishing), mark read, and say so in the undo bar. */
export interface MarkSpamOptions {
  keywords?: string[];
  markRead?: boolean;
  label?: string;
}

// The message an action works on, and whether the loaded list holds it: the
// list's row, but for the viewer only when the list is the message's account;
// otherwise the viewer's copy, and the list is left alone.
function actionTarget(
  state: EmailState,
  emailId: string,
  viewed?: ViewedEmail,
): { email: Email | undefined; listed: boolean } {
  // A row is the viewer's message only in the message's account: a folder's
  // rows are in the folder's, a row of a list spanning accounts in its own
  // (#1082).
  // The list names its row by `rowKeyOf`, unique across accounts.
  const row = viewed
    ? state.emails.find((e) => e.id === emailId && rowAccountId(state, e) === viewed.accountId)
    : state.emails.find((e) => rowKeyOf(e) === emailId);
  return { email: row ?? viewed?.email, listed: !viewed || !!row };
}

// actionTarget for the selection actions: the viewer only acts on its one message.
function actionTargets(
  state: EmailState,
  emailIds: string[],
  viewed?: ViewedEmail,
): { targets: Email[]; listed: boolean } {
  if (!viewed) return { targets: rowsByKey(state, emailIds), listed: true };
  const { email, listed } = actionTarget(state, viewed.email.id, viewed);
  return { targets: email ? [email] : [], listed };
}

// Where an action looks up Junk, Inbox or Archive: the viewed message's
// account, otherwise the listed folder's.
function actionMailboxes(state: EmailState, viewed?: ViewedEmail): Mailbox[] {
  return viewed
    ? mailboxesOfAccount(state.mailboxes, viewed.accountId)
    : mailboxesForSiblingOf(state.mailboxes, listedMailboxId(state));
}

// Refuse a viewer action aimed at folders outside the message's account:
// the same id there is another message.
function assertViewedAccount(viewed: ViewedEmail | undefined, ...refs: MailboxRef[]): void {
  if (viewed && refs.some((ref) => ref.accountId !== viewed.accountId)) {
    throw new Error(t('email_list.move_same_account', 'Messages can only be moved within the same account'));
  }
}

// Strip the shared-folder id prefix off a whole list. Server-side folder
// matching (archive year/month auto-foldering) compares ids and parent links
// against what Mailbox/set returns, which is always unprefixed.
function toRawMailboxes(mailboxes: Mailbox[]): Mailbox[] {
  return mailboxes.map((m) => (m.isShared
    ? {
      ...m,
      id: m.originalId ?? m.id,
      parentId: m.parentId ? unprefixMailboxId(m.parentId, m.accountId) : m.parentId,
    }
    : m));
}

// Record (or forget, when the server said cannotCalculateChanges) one
// folder list's Email state without disturbing the others'.
function withEmailState(
  states: Record<string, string>,
  mailboxId: string,
  value: string | undefined,
): Record<string, string> {
  if (value === undefined) {
    const { [mailboxId]: _drop, ...rest } = states;
    return rest;
  }
  return { ...states, [mailboxId]: value };
}

// True only when the JMAP client is actually serving the email-store's active
// account. During an account switch there's a window between
// setActiveAccount() (which swaps the email-store view immediately) and
// jmapClient.loadAccount() resolving, when the client is still on the
// *previous* account. Without this guard, any fetchMailboxes/refreshEmails
// fired in that window (e.g. by an EmailListScreen useEffect reacting to
// the empty new-account view) would return the previous account's data and
// stamp it into the new account's snapshot.
function jmapClientServesActiveAccount(activeAccountId: string | null): boolean {
  if (!activeAccountId) return false;
  if (!jmapClient.isConnected) return false;
  const username = jmapClient.username;
  const serverUrl = jmapClient.serverUrl;
  if (!username || !serverUrl) return false;
  return generateAccountId(username, serverUrl) === activeAccountId;
}

/** Folder scope of a search/filter: every folder, the open one, or a store mailbox id. */
export type SearchFolderScope = 'all' | 'current' | (string & {});

export interface EmailFilters {
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  dateAfter?: string;  // YYYY-MM-DD
  dateBefore?: string; // YYYY-MM-DD
  hasAttachment?: boolean; // undefined = unset, true = with, false = without
  isStarred?: boolean;
  isUnread?: boolean;
  /**
   * Message size bounds in KB, as typed (RFC 8621 §4.4.1 minSize / maxSize);
   * a value that is not a positive number counts as unset.
   */
  minSizeKb?: string;
  maxSizeKb?: string;
  /**
   * Folder scope. Unset means "all folders" while a text query is active
   * (#788) and "the open folder" otherwise; explicit values come from the
   * folder chip in the filter panel.
   */
  folder?: SearchFolderScope;
  /** Tag view (#175): messages carrying this JMAP keyword, across all folders. */
  keyword?: string;
}

/**
 * The `folder` value of the "All folders except Spam and Trash" scope when
 * it is picked explicitly (from inside Spam or Trash, where it is not the
 * default). It spans the folders like "All folders".
 */
export const SCOPE_EXCEPT_TRASH_JUNK = 'all-except-trash-junk';

/**
 * The folder scope a query runs in, resolving the unset default. A search
 * from inside Spam or Trash looks there; anywhere else it spans every
 * folder (and leaves Spam and Trash out, see `searchSkipsTrashAndJunk`),
 * unless "Search in" is set to the open folder (#1485).
 * Webmail 763732fdc, 3904af2cb, e4338ac47.
 */
export function effectiveFolderScope(
  searchQuery: string,
  filters: EmailFilters,
  openRole?: string | null,
  defaultScope: 'all' | 'folder' = useSettingsStore.getState().searchDefaultScope,
): SearchFolderScope {
  if (filters.keyword) return 'all';
  if (filters.folder === SCOPE_EXCEPT_TRASH_JUNK) return 'all';
  if (filters.folder) return filters.folder;
  if (!searchQuery.trim()) return 'current';
  if (defaultScope === 'folder') return 'current';
  return isTrashOrJunkRole(openRole) ? 'current' : 'all';
}

/** Trash, or Junk under either role name servers use. */
export function isTrashOrJunkRole(role: string | null | undefined): boolean {
  return role === 'trash' || role === 'junk' || role === 'spam';
}

/**
 * Whether a search across folders leaves every account's Trash and Junk
 * out: the default scope does, "All folders" picked explicitly doesn't.
 */
export function searchSkipsTrashAndJunk(
  searchQuery: string,
  filters: EmailFilters,
  openRole?: string | null,
): boolean {
  if (filters.folder === SCOPE_EXCEPT_TRASH_JUNK) return true;
  if (filters.folder) return false;
  // A tag view leaves Trash and Junk out, as Gmail's label views do: a
  // deleted message keeps its keywords and stayed listed under the tag
  // (webmail #1156). It is still in the Trash folder itself.
  if (filters.keyword) return true;
  return effectiveFolderScope(searchQuery, filters, openRole) === 'all';
}

// The role of the folder on screen.
function openRoleOf(state: Partial<Pick<EmailState, 'mailboxes' | 'currentMailboxId'>>): string | undefined {
  if (!state.currentMailboxId || !state.mailboxes) return undefined;
  return state.mailboxes.find((m) => m.id === state.currentMailboxId)?.role ?? undefined;
}

/**
 * The undo bar's label after a read, star or tag change from the list (webmail
 * lib/email-action-toast.ts, ee17c0dba). Null for other keywords, which get
 * no Undo.
 */
export function keywordUndoLabel(token: string, on: boolean, count: number): string | null {
  if (token === '$seen') {
    return on
      ? t('notifications.emails_marked_read', '{count, plural, one {# email marked as read} other {# emails marked as read}}', { count })
      : t('notifications.emails_marked_unread', '{count, plural, one {# email marked as unread} other {# emails marked as unread}}', { count });
  }
  if (token === '$flagged') {
    return on ? t('notifications.email_starred', 'Email starred') : t('notifications.email_unstarred', 'Email unstarred');
  }
  if (token.startsWith('$label:')) {
    return on
      ? t('notifications.email_tagged', 'Email tagged')
      : t('notifications.tag_removed_count', '{count, plural, one {Tag removed from # email} other {Tag removed from # emails}}', { count });
  }
  return null;
}

// Snapshot of an action that can still be reversed via the undo snackbar.
// We store the full email object so undo can re-insert it into the visible list
// optimistically without waiting for a refetch.
export interface UndoEntry {
  /** `keywords`: a read, star or tag change; undo puts back only `keywordPatch`'s keywords. */
  kind: 'archive' | 'delete' | 'move' | 'spam' | 'keywords';
  /** Human-readable label shown in the snackbar (e.g. "Email archived"). */
  label: string;
  /** Time the entry was created - the snackbar uses this to drive its timer. */
  createdAt: number;
  /**
   * The open tag sheet the changes came from: each further change made in it
   * joins this entry, and closing it shows the bar afresh (releaseUndoGroup).
   */
  undoGroup?: string;
  /** JMAP account the messages live under; unset for the user's own mail. */
  accountId?: string;
  /**
   * Keywords the action also changed (spam / not spam flip
   * `$junk`/`$notjunk`). Undo puts just these back to each item's
   * `originalKeywords`.
   */
  keywordPatch?: KeywordPatch;
  /**
   * Each item is one email's pre-action mailboxIds, used to restore it.
   * `originalKeywords` is set when the action also changed keywords
   * (spam / not spam flip `$junk`/`$notjunk`) so undo puts them back too.
   */
  items: Array<{
    email: Email;
    originalMailboxIds: Record<string, boolean>;
    originalKeywords?: Record<string, boolean>;
    markedRead?: boolean;
    /**
     * The item's own JMAP account when one action covered several accounts
     * (a list that spans accounts); `accountId` above applies otherwise.
     */
    accountId?: string;
    /** The viewer's message, not a row of the list: undo leaves the list alone. */
    unlisted?: boolean;
  }>;
}

/** Options of setKeywordForEmails. */
export interface KeywordChangeOptions {
  /**
   * The tag sheet the change is made in. Gives a viewer change an Undo too,
   * and gathers every change made before the sheet closes into one Undo.
   */
  undoGroup?: string;
}

/**
 * Adds a change made in the same tag sheet to its Undo: each message keeps
 * the value a keyword had before the sheet first changed it.
 */
function joinKeywordUndo(
  entry: UndoEntry,
  items: UndoEntry['items'],
  patch: KeywordPatch,
): Pick<UndoEntry, 'keywordPatch' | 'items'> {
  const before = entry.keywordPatch ?? {};
  const itemKey = (it: UndoEntry['items'][number]) => `${it.accountId ?? ''}|${rowKeyOf(it.email)}`;
  const earlier = new Map(entry.items.map((it) => [itemKey(it), it]));
  const joined = items.map((it) => {
    const prev = earlier.get(itemKey(it));
    if (!prev) return it;
    earlier.delete(itemKey(it));
    const originalKeywords = { ...it.originalKeywords };
    for (const keyword of Object.keys(before)) {
      if (prev.originalKeywords?.[keyword]) originalKeywords[keyword] = true;
      else delete originalKeywords[keyword];
    }
    return { ...it, originalKeywords };
  });
  return { keywordPatch: { ...before, ...patch }, items: [...earlier.values(), ...joined] };
}

// Cached emails for one mailbox (the base view: no search query, no filters).
// `queryState` is the JMAP queryState for the matching Email/query, used to
// drive Email/queryChanges on the next refresh.
export interface MailboxSnapshot {
  emails: Email[];
  total: number;
  queryState?: string;
}

// Everything we cache for one account so switching accounts can restore the
// previous view instantly instead of going through a network round-trip.
export interface AccountSnapshot {
  mailboxes: Mailbox[];
  mailboxState?: string;       // JMAP Mailbox state (drives Mailbox/changes)
  // JMAP Email state each folder's base-view list was last synced at, keyed
  // by store mailbox id (drives Email/changes). Per list, not per account:
  // refreshing one folder must not move another folder's baseline past
  // changes that folder's cached list has not seen yet.
  emailStates: Record<string, string>;
  currentMailboxId: string | null;
  mailboxSnapshots: Record<string, MailboxSnapshot>;
}

export interface EmailState {
  // ── Per-account persisted caches ──────────────────────────────
  // accountSnapshots is the source of truth for accounts the user is *not*
  // currently viewing. The active account's data lives in the top-level
  // fields below (`mailboxes`, `mailboxSnapshots`, `mailboxState`, `emailStates`,
  // `currentMailboxId`, `emails`, `totalEmails`, `queryState`) so consumers
  // keep reading the same shape they always have.
  accountSnapshots: Record<string, AccountSnapshot>;
  activeAccountId: string | null;

  // ── Active view (the currently-shown account/mailbox) ─────────
  mailboxes: Mailbox[];
  mailboxState?: string;
  emailStates: Record<string, string>;
  currentMailboxId: string | null;
  mailboxSnapshots: Record<string, MailboxSnapshot>;
  emails: Email[];
  totalEmails: number;
  queryState?: string;          // queryState for the currently-shown mailbox

  // ── UI state (not persisted, not per-account) ─────────────────
  loading: boolean;
  error: string | null;
  searchQuery: string;
  filters: EmailFilters;
  pendingUndo: UndoEntry | null;
  lastRestored: { keys: string[]; at: number } | null;
  /**
   * Rows (by `rowKeyOf`) the user just read/unstarred/untagged while an
   * Unread/Starred/tag view was open. They stay in the list until the view
   * is re-opened even though the server query no longer matches them
   * (webmail 1.9.0 `retainedInViewIds`).
   */
  retainedIds: string[];
  /**
   * Conversation sizes (Thread/get `emailIds.length`) for the loaded rows'
   * threads, keyed by thread id: a thread's other messages may live in other
   * folders. Cleared when the folder or account changes.
   */
  threadCounts: Record<string, number>;
  /**
   * Accounts an "All folders" list or a tag view could not reach, by JMAP
   * account id → the error. The other accounts' messages still show.
   */
  accountErrors: Record<string, string>;

  // ── Actions ────────────────────────────────────────────────────
  setActiveAccount: (accountId: string | null) => void;
  removeAccount: (accountId: string) => void;
  /**
   * Forget what was read from an account's server - folders, lists, JMAP
   * states and query states - whether the account is on screen or tucked
   * away. It stays signed in and selected; the next fetch starts over. For a
   * server that may no longer be the one these came from (lib/server-change).
   */
  forgetServerState: (accountId: string) => void;
  clearAllAccounts: () => void;
  fetchMailboxes: () => Promise<void>;
  /**
   * Load the folder list unless it is loaded or already loading: for
   * mount-time callers, which would otherwise queue a second sync behind the
   * one sign-in started.
   */
  ensureMailboxes: () => Promise<void>;
  selectMailbox: (mailboxId: string) => Promise<void>;
  loadMoreEmails: () => Promise<void>;
  refreshEmails: () => Promise<void>;
  importEmails: (
    files: { uri: string; name: string; mimeType?: string }[],
    mailboxId: string,
  ) => Promise<{ imported: number; failed: number }>;
  handleStateChange: (change: StateChange) => Promise<void>;
  markRead: (emailId: string, accountId?: string) => Promise<void>;
  markUnread: (emailId: string) => Promise<void>;
  toggleStar: (emailId: string, starred: boolean) => Promise<void>;
  togglePin: (emailId: string, pinned: boolean) => Promise<void>;
  moveToMailbox: (emailId: string, fromMailboxId: string, toMailboxId: string, viewed?: ViewedEmail) => Promise<void>;
  archiveEmail: (emailId: string, viewed?: ViewedEmail) => Promise<void>;
  deleteEmail: (emailId: string, trashMailboxId: string, currentMailboxId: string, viewed?: ViewedEmail) => Promise<void>;
  /**
   * File messages into the current account's Junk and flip `$junk`/`$notjunk`
   * (#850); honours the "trash-and-read" delete action by also marking read.
   * Works for one id or a selection; offers undo. With `viewed`, the viewer's
   * message goes to its own account's Junk (#695).
   */
  markSpam: (emailIds: string[], viewed?: ViewedEmail, opts?: MarkSpamOptions) => Promise<void>;
  /** Inverse of markSpam: back to Inbox with `$notjunk`. */
  unmarkSpam: (emailIds: string[], viewed?: ViewedEmail) => Promise<void>;
  // ── Batch (multi-select) actions ──────────────────────────────
  archiveEmailsBatch: (emailIds: string[]) => Promise<void>;
  moveEmailsToMailbox: (emailIds: string[], toMailboxId: string) => Promise<void>;
  deleteEmailsBatch: (emailIds: string[], trashMailboxId: string, currentMailboxId: string) => Promise<void>;
  /**
   * Set or clear one keyword (tag, `$seen`, `$flagged`) on a selection in one
   * `Email/set`. With `viewed`, on the viewer's message in its own account;
   * the list row follows only when the list holds that account.
   */
  setKeywordForEmails: (
    emailIds: string[], token: string, on: boolean, viewed?: ViewedEmail, options?: KeywordChangeOptions,
  ) => Promise<void>;
  /**
   * A tag sheet closed: its changes' Undo shows for the bar's full time from
   * now, as it sat under the sheet so far.
   */
  releaseUndoGroup: (undoGroup: string) => void;
  undoLast: () => Promise<void>;
  clearUndo: () => void;
  searchEmails: (query: string) => Promise<Email[]>;
  setSearchQuery: (query: string) => void;
  setFilters: (filters: EmailFilters) => void;
  setSortAscending: (ascending: boolean) => void;
  /**
   * Drop every cached queryState/snapshot window (they were built under the
   * previous order) and re-query. Call after any change to the list order.
   */
  invalidateListOrder: () => void;
  clearSearchAndFilters: () => void;
  reset: () => void;
}

function buildJmapFilter(
  searchQuery: string,
  filters: EmailFilters,
): Record<string, unknown> | undefined {
  const conditions: Record<string, unknown>[] = [];

  // Sent as typed: quoted phrases and `word*` prefixes become conditions of
  // their own, the other words one condition (see splitSearchText). The field
  // filters follow the same rules on the server.
  const trimmed = searchQuery.trim();
  if (trimmed) conditions.push(...textConditions(trimmed));

  if (filters.keyword) conditions.push({ hasKeyword: filters.keyword });
  if (filters.from) conditions.push(...textConditions(filters.from, 'from'));
  if (filters.to) conditions.push(...textConditions(filters.to, 'to'));
  if (filters.subject) conditions.push(...textConditions(filters.subject, 'subject'));
  if (filters.body) conditions.push(...textConditions(filters.body, 'body'));

  if (filters.dateAfter) {
    const start = dayStart(filters.dateAfter);
    if (start) conditions.push({ after: start.toISOString() });
  }
  if (filters.dateBefore) {
    const end = dayEnd(filters.dateBefore);
    if (end) conditions.push({ before: end.toISOString() });
  }

  if (filters.hasAttachment === true) conditions.push({ hasAttachment: true });
  else if (filters.hasAttachment === false) conditions.push({ hasAttachment: false });

  if (filters.isUnread === true) conditions.push({ notKeyword: '$seen' });
  else if (filters.isUnread === false) conditions.push({ hasKeyword: '$seen' });

  if (filters.isStarred === true) conditions.push({ hasKeyword: '$flagged' });
  else if (filters.isStarred === false) conditions.push({ notKeyword: '$flagged' });

  // minSize is inclusive, maxSize exclusive (RFC 8621 §4.4.1).
  const minSize = sizeFilterBytes(filters.minSizeKb);
  if (minSize !== null) conditions.push({ minSize });
  const maxSize = sizeFilterBytes(filters.maxSizeKb);
  if (maxSize !== null) conditions.push({ maxSize });

  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return { operator: 'AND', conditions };
}

// The raw mailbox id an Email/query is scoped to: the open folder, an
// explicitly picked folder, or undefined for "all folders" (#788).
function queryScope(state: EmailState, current: MailboxRef): { mailboxId: string | undefined; accountId?: string } {
  const scope = effectiveFolderScope(state.searchQuery, state.filters, openRoleOf(state));
  if (scope === 'current') return { mailboxId: current.id, accountId: current.accountId };
  if (scope === 'all') return { mailboxId: undefined, accountId: current.accountId };
  const ref = refFor(state.mailboxes, scope);
  return { mailboxId: ref.id, accountId: ref.accountId };
}

// Filter keys that don't narrow the query on their own: a folder scope of
// "current" is the default and must not count as an active filter.
function activeFilterKeys(filters: EmailFilters): string[] {
  return Object.keys(filters).filter((k) => {
    const v = (filters as Record<string, unknown>)[k];
    if (v === undefined || v === '') return false;
    if (k === 'folder' && v === 'current') return false;
    // A size still being typed ("0", "-") narrows nothing (webmail isFilterEmpty).
    if ((k === 'minSizeKb' || k === 'maxSizeKb') && sizeFilterBytes(v as string) === null) return false;
    return true;
  });
}

// True when the user has no search/filters active. Only in this case do we
// touch the per-mailbox snapshot cache or use Email/queryChanges — once a
// filter is in play, the queryState belongs to a different query and the
// cached list no longer represents what's on screen.
function isBaseView(searchQuery: string, filters: EmailFilters): boolean {
  return !searchQuery.trim() && activeFilterKeys(filters).length === 0;
}

// The Email/query sort for the folder on screen: the configured order presets
// / levels (#718, Inbox-only or every folder) with the server's keyword
// comparator polarity applied, `$pinned` first, and RN's oldest-first toggle
// on the trailing date comparator.
type EmailSort = Array<{ property: string; isAscending: boolean; keyword?: string }>;
function orderFor(state: EmailState): SortLevel[] {
  const { messageListOrder, messageListOrderScope } = useSettingsStore.getState();
  const role = state.currentMailboxId
    ? state.mailboxes.find((m) => m.id === state.currentMailboxId)?.role
    : undefined;
  return orderForMailbox(sanitizeSortLevels(messageListOrder), messageListOrderScope, role);
}
function resolveSort(state: EmailState, accountId: string | undefined): Promise<EmailSort> {
  return buildListSort(accountId ?? jmapClient.accountId, orderFor(state), {
    pinnedFirst: true,
    dateAscending: useSettingsStore.getState().mailSortAscending,
  });
}
// A stable fingerprint of everything that influences the sort, so a response
// built under a previous order is dropped instead of overwriting the view.
function orderFingerprint(): string {
  const s = useSettingsStore.getState();
  return JSON.stringify([s.mailSortAscending, s.messageListOrderScope, s.messageListOrder]);
}
function isUnsupportedSort(err: unknown): boolean {
  return err instanceof JMAPMethodError && err.type === 'unsupportedSort';
}

// ── Lists that span accounts ───────────────────────────────────────────
// "All folders" covers every folder of the user's own account AND of the
// shared (group) accounts whose folders are in the sidebar (#1082, webmail
// `searchAcrossAccounts`), and so does a tag view: the same tag keyword sits
// on messages in all of them (#1038, webmail `fetchTagEmails`). Each account
// is asked for its own page, the pages are merged under the list order and
// every row is stamped with its JMAP account (`Email.jmapAccountId`), so
// opening and acting on a row reach the account it lives in. A search scoped
// to one folder stays in its account.

/** Whether the list on screen spans the own and the shared accounts. */
export function spansAccounts(
  state: Pick<EmailState, 'searchQuery' | 'filters'> & Partial<Pick<EmailState, 'mailboxes' | 'currentMailboxId'>>,
): boolean {
  return effectiveFolderScope(state.searchQuery, state.filters, openRoleOf(state)) === 'all';
}

// The raw JMAP ids of one account's Trash and Junk (undefined = the user's own).
export function trashAndJunkIds(mailboxes: Mailbox[], accountId: string | undefined): string[] {
  return accountMailboxes(mailboxes, accountId)
    .filter((m) => isTrashOrJunkRole(m.role))
    .map((m) => m.originalId ?? m.id);
}

// `filter` AND `extra`, flattened into an existing top-level AND.
function andFilter(
  filter: Record<string, unknown> | undefined,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  if (!filter || Object.keys(filter).length === 0) return extra;
  if (filter.operator === 'AND' && Array.isArray(filter.conditions)) {
    return { operator: 'AND', conditions: [...(filter.conditions as unknown[]), extra] };
  }
  return { operator: 'AND', conditions: [filter, extra] };
}

/**
 * The JMAP accounts a list spanning accounts covers, and a tag badge counts:
 * the user's own (undefined) and every shared account with folders in the
 * sidebar. The sidebar asks while it renders, also on a cold start before
 * the session is up: the client's throwing `accountId` crashed the app then,
 * whenever the persisted folders held a shared or group one.
 */
export function spannedAccounts(mailboxes: Mailbox[]): Array<string | undefined> {
  const own = jmapClient.connectedAccountId;
  const out: Array<string | undefined> = [undefined];
  for (const m of mailboxes) {
    if (m.isShared && m.accountId && m.accountId !== own && !out.includes(m.accountId)) {
      out.push(m.accountId);
    }
  }
  return out;
}

// The JMAP account a list row lives under (undefined = the user's own): its
// stamp in a list that spans accounts, else the folder on screen. Asked at
// render as well (the viewer's pages), before the session may be up.
function rowAccountId(state: EmailState, email: Email | undefined): string | undefined {
  if (email?.jmapAccountId) {
    return email.jmapAccountId === jmapClient.connectedAccountId ? undefined : email.jmapAccountId;
  }
  return currentAccountId(state);
}

// The folders of one JMAP account (undefined = the user's own).
function accountMailboxes(mailboxes: Mailbox[], accountId: string | undefined): Mailbox[] {
  return accountId
    ? mailboxes.filter((m) => m.isShared && m.accountId === accountId)
    : ownMailboxes(mailboxes);
}

// Rows grouped by the account they live in, in first-seen order.
function groupByAccount(state: EmailState, emails: Email[]): Array<{ accountId?: string; emails: Email[] }> {
  const groups = new Map<string, { accountId?: string; emails: Email[] }>();
  for (const e of emails) {
    const accountId = rowAccountId(state, e);
    const group = groups.get(accountId ?? '');
    if (group) group.emails.push(e);
    else groups.set(accountId ?? '', { accountId, emails: [e] });
  }
  return [...groups.values()];
}

// The loaded rows the list names by `rowKeyOf`: unique across the accounts
// of a list spanning accounts, and the bare id for a folder's rows.
function rowsByKey(state: EmailState, keys: string[]): Email[] {
  const wanted = new Set(keys);
  return state.emails.filter((e) => wanted.has(rowKeyOf(e)));
}

// The JMAP id inside a row key (ids never contain ':', RFC 8620 §1.2).
function idOfRowKey(key: string): string {
  return key.slice(key.lastIndexOf(':') + 1);
}

// A key naming a row of a list spanning accounts that is no longer loaded:
// its account can't be told any more, so there is nothing to act on.
function isGoneSpanningRow(key: string, row: Email | undefined): boolean {
  return !row && idOfRowKey(key) !== key;
}

// The rows among `keys` that come from a list spanning accounts.
function spanningRows(state: EmailState, keys: string[]): Email[] {
  return rowsByKey(state, keys).filter((e) => !!e.jmapAccountId);
}

// Client-side mirror of the list sort, for merging the accounts' pages.
function listComparator(state: EmailState): (a: Email, b: Email) => number {
  const order = orderFor(state);
  const oldestFirst = useSettingsStore.getState().mailSortAscending
    && !order.some((l) => l.criterion === 'receivedAt');
  const levels: SortLevel[] = oldestFirst ? [...order, { criterion: 'receivedAt', direction: 'asc' }] : order;
  return compareEmails(levels, { pinnedFirst: true });
}

/**
 * Highlights the rows of a search page once their SearchSnippet/get lands
 * (webmail highlightWhenSnippetsArrive, 2d67442a2). The page is listed
 * first and the excerpts follow in a request of their own, one call per
 * account of the page: chained onto the query they held the whole page back
 * while the server excerpted every hit. They are applied only while the same
 * search is still on screen in the same account; matching ids would not do,
 * since a folder opened meanwhile can hold the same messages and must not
 * show search excerpts. Rows of a list spanning accounts are stamped with
 * their account and get that account's snippets only; the rows of one folder
 * are asked in `accountId` (undefined = the user's own).
 */
function highlightSearchHits(
  view: Pick<EmailState, 'searchQuery' | 'filters'>,
  filter: Record<string, unknown> | undefined,
  rows: Email[],
  accountId: string | undefined,
): void {
  if (!filter || rows.length === 0 || !filterHasSnippetTerms(filter)) return;
  const { activeAccountId, currentMailboxId, searchQuery, filters } = useEmailStore.getState();
  // The page was asked for another search than the one now on screen.
  if (searchQuery !== view.searchQuery || filters !== view.filters) return;
  const groups = new Map<string, { accountId?: string; stamp?: string; emailIds: string[] }>();
  for (const e of rows) {
    const key = e.jmapAccountId ?? '';
    let group = groups.get(key);
    if (!group) {
      group = { accountId: e.jmapAccountId ?? accountId, stamp: e.jmapAccountId, emailIds: [] };
      groups.set(key, group);
    }
    group.emailIds.push(e.id);
  }
  const list = [...groups.values()];
  void getSearchSnippets(filter, list).then((results) => {
    const state = useEmailStore.getState();
    if (
      state.activeAccountId !== activeAccountId || state.currentMailboxId !== currentMailboxId ||
      state.searchQuery !== searchQuery || state.filters !== filters ||
      !jmapClientServesActiveAccount(activeAccountId)
    ) return;
    const batches: SnippetBatch[] = [];
    list.forEach((group, i) => {
      const found = results[i];
      if (found) batches.push({ accountId: group.stamp, list: found });
    });
    const emails = withSearchSnippets(state.emails, batches);
    if (emails !== state.emails) useEmailStore.setState({ emails });
  }).catch(() => { /* the rows keep their plain subject and preview */ });
}

/**
 * The total that drives load-more. RFC 8620 makes Email/query's `total`
 * optional and some servers leave it out (#1364); the API layer reads a
 * missing one as 0, which stopped the list after its first page. A total
 * below the rows already loaded is one the server didn't give: then a full
 * page says there may be more (one more than loaded keeps load-more asking)
 * and a short page that the end is reached. `rowsLoaded` counts this page.
 */
export function pagingTotal(serverTotal: number, rowsLoaded: number, pageLength: number, limit: number): number {
  if (serverTotal > 0 && serverTotal >= rowsLoaded) return serverTotal;
  // One Email/get caps a page below `emailsPerPage` on some servers.
  const maxGet = typeof jmapClient.getMaxObjectsInGet === 'function' ? jmapClient.getMaxObjectsInGet() : limit;
  const fullPage = pageLength > 0 && pageLength >= Math.min(limit, maxGet);
  return fullPage ? rowsLoaded + 1 : rowsLoaded;
}

interface SpanningPage {
  /** Stamped rows of every account that answered, merged under the list order. */
  list: Email[];
  /** Sum of the answering accounts' totals. */
  total: number;
  /** Their conversations, ids scoped like `accountScopedId`. */
  threads: Thread[];
  /** JMAP account id → error, for the accounts that did not answer. */
  errors: Record<string, string>;
}

// One page from every account the list spans, each account starting at its
// own position (`loaded[stamp]`: its rows already on screen), so "load more"
// never skips one account's messages because another had more. An account
// refusing the keyword sort is retried once without it; a failing account
// lands in `errors`. Throws only when no account answered.
async function fetchSpanningPage(
  state: EmailState,
  loaded: Record<string, number>,
  filter: Record<string, unknown> | undefined,
  limit: number,
): Promise<SpanningPage> {
  const primary = jmapClient.accountId;
  const threads = !useSettingsStore.getState().disableThreading;
  const skipTrashAndJunk = searchSkipsTrashAndJunk(state.searchQuery, state.filters, openRoleOf(state));
  const run = async (accounts: Array<string | undefined>) => {
    const targets = await Promise.all(accounts.map(async (accountId) => {
      // Each account leaves its own Trash and Junk out, so each gets its own
      // filter; they still share requests (one request per account went
      // past the servers' maxConcurrentRequests with a few shared accounts).
      const ids = skipTrashAndJunk ? trashAndJunkIds(state.mailboxes, accountId) : [];
      return {
        accountId,
        position: loaded[accountId ?? primary] ?? 0,
        sort: await resolveSort(state, accountId),
        filter: ids.length > 0 ? andFilter(filter, { inMailboxOtherThan: ids }) : filter,
      };
    }));
    return queryEmailPagesAcrossAccounts(targets, { limit, filter, threads });
  };
  let pages = await run(spannedAccounts(state.mailboxes));
  const refused = pages.filter((p) => !p.ok && isUnsupportedSort(p.error));
  if (refused.length > 0) {
    for (const p of refused) markKeywordSortUnsupported(p.accountId ?? primary);
    const retried = await run(refused.map((p) => p.accountId));
    pages = pages.map((p) => retried.find((r) => r.accountId === p.accountId) ?? p);
  }

  const page: SpanningPage = { list: [], total: 0, threads: [], errors: {} };
  let firstError: Error | undefined;
  for (const p of pages) {
    const stamp = p.accountId ?? primary;
    if (!p.ok) {
      page.errors[stamp] = p.error.message;
      if (!firstError) firstError = p.error;
      continue;
    }
    page.total += pagingTotal(p.total, (loaded[stamp] ?? 0) + p.list.length, p.list.length, limit);
    for (const e of p.list) page.list.push({ ...e, jmapAccountId: stamp });
    for (const th of p.threads) page.threads.push({ ...th, id: `${stamp}:${th.id}` });
  }
  if (firstError && Object.keys(page.errors).length === pages.length) throw firstError;
  page.list.sort(listComparator(state));
  return page;
}

// Whether deleting a row of a list that spans accounts destroys it instead of
// moving it to its account's Trash: the rule `deleteEmail` applies per row from
// its own mailbox membership (never the folder on screen).
function destroysOnDelete(state: EmailState, email: Email): boolean {
  const settings = useSettingsStore.getState();
  const mailboxes = accountMailboxes(state.mailboxes, rowAccountId(state, email));
  return messageDestroysOnDelete(email, deletePolicyFor(mailboxes, {
    viewedMailboxId: null,
    deleteAction: settings.deleteAction,
    permanentlyDeleteJunk: settings.permanentlyDeleteJunk,
  }));
}

/**
 * For rows of a list that spans accounts: whether deleting them destroys any
 * outright, so the caller asks first. Null when none of them comes from such
 * a list; the folder on screen decides for those.
 */
export function deleteDestroysAcrossAccounts(emailIds: string[]): boolean | null {
  const state = useEmailStore.getState();
  const rows = spanningRows(state, emailIds);
  if (rows.length === 0) return null;
  return rows.some((e) => destroysOnDelete(state, e));
}

/**
 * Exact number of messages among `emailIds` that deleting would permanently
 * destroy (as opposed to moving to Trash or removing only from the viewed
 * Trash/Junk folder while keeping another folder copy).
 */
export function permanentDeleteCount(emailIds: string[], viewedMailboxId?: string | null): number {
  const state = useEmailStore.getState();
  const spanning = spanningRows(state, emailIds);
  if (spanning.length > 0) {
    return spanning.filter((e) => destroysOnDelete(state, e)).length;
  }
  const settings = useSettingsStore.getState();
  const scoped = mailboxesForSiblingOf(state.mailboxes, listedMailboxId(state));
  const trash = findTrashMailbox(scoped);
  const trashRawId = trash ? rawMailboxId(state.mailboxes, trash.id) : null;
  const viewedRawId = viewedMailboxId ? rawMailboxId(state.mailboxes, viewedMailboxId) : null;
  const policy = deletePolicyFor(scoped, {
    viewedMailboxId: viewedRawId,
    deleteAction: settings.deleteAction,
    permanentlyDeleteJunk: settings.permanentlyDeleteJunk,
  });
  const rows = rowsByKey(state, emailIds);
  if (rows.length === 0) {
    return settings.deleteAction === 'permanent' || (!!viewedRawId && viewedRawId === trashRawId)
      ? emailIds.length
      : 0;
  }
  let count = 0;
  for (const row of rows) {
    if (folderIdsOf(row).length === 0) {
      if (settings.deleteAction === 'permanent' || (!!viewedRawId && viewedRawId === trashRawId)) count += 1;
    } else if (messageDestroysOnDelete(row, policy)) {
      count += 1;
    }
  }
  return count;
}

/** The JMAP account a row of the list on screen lives under; undefined = the user's own. */
export function accountIdOfRow(email: Email): string | undefined {
  return rowAccountId(useEmailStore.getState(), email);
}

/**
 * The JMAP account behind the rows of one folder, undefined for the user's
 * own: the folder a search filter picked, else the open one.
 */
export function listedAccountId(state: EmailState = useEmailStore.getState()): string | undefined {
  return currentAccountId(state);
}

/** accountIdOfRow for the list as it is now, also once another one is open. */
export function rowOwners(): (email: Email) => string | undefined {
  const state = useEmailStore.getState();
  return (email) => rowAccountId(state, email);
}

/**
 * The loaded rows that live in one JMAP account (undefined = the user's own):
 * the open folder's rows when it is that account's, that account's rows of a
 * list spanning accounts. Ids are unique among them.
 */
export function listRowsOfAccount(accountId: string | undefined): Email[] {
  const state = useEmailStore.getState();
  return state.emails.filter((e) => rowAccountId(state, e) === accountId);
}

/**
 * Viewer route params for a row of a list that spans accounts: its own
 * account (undefined = the user's), whatever folder is open, and the rows of
 * that account to page over. Empty for the rows of a single folder.
 */
export function viewerParamsForRow(email: Email): { jmapAccountId?: string; emailIds?: string[] } {
  if (!email.jmapAccountId) return {};
  const state = useEmailStore.getState();
  const rows = state.emails.filter((e) => e.jmapAccountId === email.jmapAccountId);
  return {
    jmapAccountId: rowAccountId(state, email),
    emailIds: collapseThreads(rows, useSettingsStore.getState().disableThreading).map((e) => e.id),
  };
}

// Splice rows the user just read/unstarred back into a freshly re-queried
// Unread/Starred view at their previous position (webmail `mergeRetainedRows`).
function mergeRetainedRows(previous: Email[], fresh: Email[], retainedIds: string[]): Email[] {
  if (retainedIds.length === 0) return fresh;
  const freshKeys = new Set(fresh.map(rowKeyOf));
  const retained = new Set(retainedIds);
  const out = [...fresh];
  previous.forEach((e, index) => {
    if (!retained.has(rowKeyOf(e)) || freshKeys.has(rowKeyOf(e))) return;
    out.splice(Math.min(index, out.length), 0, e);
  });
  return out;
}

// View fields to apply when returning from a search/filter to the base view:
// the cached base-view snapshot, shown immediately so the list doesn't keep
// displaying search results while the refresh is in flight (issue #10).
function restoredBaseView(state: EmailState): Partial<EmailState> {
  const snap = state.currentMailboxId
    ? state.mailboxSnapshots[state.currentMailboxId]
    : undefined;
  if (!snap) return {};
  return { emails: snap.emails, totalEmails: snap.total, queryState: snap.queryState };
}

function snapshotFromActive(state: EmailState): AccountSnapshot {
  // Persist the currently-visible mailbox into its snapshot before tucking
  // the whole account away.
  let mailboxSnapshots = state.mailboxSnapshots;
  if (state.currentMailboxId && isBaseView(state.searchQuery, state.filters)) {
    mailboxSnapshots = {
      ...mailboxSnapshots,
      [state.currentMailboxId]: {
        emails: state.emails,
        total: state.totalEmails,
        queryState: state.queryState,
      },
    };
  }
  return {
    mailboxes: state.mailboxes,
    mailboxState: state.mailboxState,
    emailStates: state.emailStates,
    currentMailboxId: state.currentMailboxId,
    mailboxSnapshots,
  };
}

/**
 * A cold start opens the Inbox, not the folder the app was last left in
 * (webmail 64b39c504); its cached rows still show at once. Snapshots of the
 * other accounts keep their folder for an account switch.
 */
export function coldStartView(snap: AccountSnapshot): AccountSnapshot {
  const inbox = snap.mailboxes?.find((m) => m.role === 'inbox' && !m.isShared);
  return { ...snap, currentMailboxId: inbox?.id ?? null };
}

function viewFromSnapshot(snap: AccountSnapshot | null): {
  mailboxes: Mailbox[];
  mailboxState?: string;
  emailStates: Record<string, string>;
  currentMailboxId: string | null;
  mailboxSnapshots: Record<string, MailboxSnapshot>;
  emails: Email[];
  totalEmails: number;
  queryState?: string;
} {
  if (!snap) {
    return {
      mailboxes: [],
      mailboxState: undefined,
      emailStates: {},
      currentMailboxId: null,
      mailboxSnapshots: {},
      emails: [],
      totalEmails: 0,
      queryState: undefined,
    };
  }
  const mailboxSnap = snap.currentMailboxId
    ? snap.mailboxSnapshots[snap.currentMailboxId]
    : undefined;
  return {
    mailboxes: snap.mailboxes,
    mailboxState: snap.mailboxState,
    emailStates: snap.emailStates ?? {},
    currentMailboxId: snap.currentMailboxId,
    mailboxSnapshots: snap.mailboxSnapshots,
    emails: mailboxSnap?.emails ?? [],
    totalEmails: mailboxSnap?.total ?? 0,
    queryState: mailboxSnap?.queryState,
  };
}

// Merge a fresh batch of emails into an existing list keyed by id. New entries
// replace stale ones (keywords/mailboxIds may have changed); destroyed ids are
// dropped. Order is preserved according to the supplied id order — pass the
// authoritative id list from Email/query when re-syncing.
function applyEmailDiff(
  current: Email[],
  orderedIds: string[],
  fetched: Email[],
  destroyed: Set<string>,
): Email[] {
  const byId = new Map<string, Email>();
  for (const e of current) byId.set(e.id, e);
  for (const e of fetched) byId.set(e.id, e);
  const out: Email[] = [];
  for (const id of orderedIds) {
    if (destroyed.has(id)) continue;
    const e = byId.get(id);
    if (e) out.push(e);
  }
  return out;
}

// Collects what the accounts of one write refuse: an account that refuses (a
// read-only share) doesn't keep the others from being tried. A lost connection
// is thrown, as it queues the whole write.
function collectRefusals() {
  const refused = new Set<string>();
  const keyOf = (accountId: string | undefined, id: string) => `${accountId ?? ''}:${id}`;
  const refusals = {
    first: null as unknown,
    has: (accountId: string | undefined, id: string) => refused.has(keyOf(accountId, id)),
    run: async (accountId: string | undefined, ids: string[], write: () => Promise<void>) => {
      try {
        await write();
      } catch (err) {
        if (isTransientNetworkError(err)) throw err;
        refusals.first ??= err;
        for (const id of failedIdsOf(err) ?? ids) refused.add(keyOf(accountId, id));
      }
    },
  };
  return refusals;
}

// Counts the folder taps, so one that had to wait knows a later one came.
let folderPick = 0;

let undoReachedServer: Promise<void> = Promise.resolve();

/**
 * Whether the view still shows the login `state` was read in. The app can go
 * to another account while an action's request is out: the rows and folders on
 * screen are then another login's, where the same ids name other mail.
 */
function sameLogin(state: Pick<EmailState, 'activeAccountId'>): boolean {
  return useEmailStore.getState().activeAccountId === state.activeAccountId;
}

/** The current state, looking at the folder and search `view` was read in. */
function inViewOf(view: EmailState): EmailState {
  const { currentMailboxId, searchQuery, filters } = view;
  return { ...useEmailStore.getState(), currentMailboxId, searchQuery, filters };
}

/**
 * What an action works on: the view it was made in, once every undo still out
 * reached the server. Another folder may be open by then, and in another
 * JMAP account the same ids name other messages, so the action keeps the
 * folder and rows it was tapped on.
 */
async function afterUndo(): Promise<EmailState> {
  const tapped = useEmailStore.getState();
  await undoReachedServer;
  if (!sameLogin(tapped)) throw new LoginMovedError();
  const now = useEmailStore.getState();
  const sameView = now.currentMailboxId === tapped.currentMailboxId
    && now.searchQuery === tapped.searchQuery
    && now.filters === tapped.filters;
  return sameView ? now : { ...inViewOf(tapped), emails: tapped.emails };
}

/**
 * The rows on screen without `gone`, which were read in `state`. Compared
 * with their JMAP account: a folder of another account may have been opened
 * while the request was out, and a row there can have the same id.
 */
function rowsWithout(state: EmailState, gone: Email[]): Email[] {
  const now = useEmailStore.getState();
  const keyIn = (view: EmailState, e: Email) => `${rowAccountId(view, e) ?? ''}:${e.id}`;
  const keys = new Set(gone.map((e) => keyIn(state, e)));
  return now.emails.filter((e) => !keys.has(keyIn(now, e)));
}

export const useEmailStore = create<EmailState>()(
  persist(
    (set, get) => ({
  accountSnapshots: {},
  activeAccountId: null,

  mailboxes: [],
  mailboxState: undefined,
  emailStates: {},
  currentMailboxId: null,
  mailboxSnapshots: {},
  emails: [],
  totalEmails: 0,
  queryState: undefined,

  loading: false,
  error: null,
  searchQuery: '',
  filters: {},
  pendingUndo: null,
  lastRestored: null,
  retainedIds: [],
  threadCounts: {},
  accountErrors: {},

  // Swap which account's data is currently visible. The previous account's
  // view is tucked into accountSnapshots so a return-trip can restore it
  // without a network call; the new account's view is pulled from its
  // snapshot (or empty defaults if we've never seen it). Callers (auth-store)
  // run the network refresh afterwards.
  setActiveAccount: (accountId) => {
    const state = get();

    // Point the offline body cache at the same account so the viewer's
    // cache-first open and selectMailbox's seed read from the right bucket,
    // and load the account's outbox. Also when the view already shows the
    // account: a cold start restores it from the persisted view, and neither
    // store is attached yet. Both ignore a repeat. Fire-and-forget: the
    // cache returns empty until hydration completes, which is the correct
    // degraded behaviour. The auth store replays the outbox once the
    // account's session is up and its server was checked.
    void useOfflineCacheStore.getState().setAccount(accountId);
    void useOutboxStore.getState().setAccount(accountId);

    if (state.activeAccountId === accountId) return;
    clearTimeout(listRetry);
    listRetry = undefined;

    const nextSnapshots = { ...state.accountSnapshots };
    if (state.activeAccountId) {
      nextSnapshots[state.activeAccountId] = snapshotFromActive(state);
    }
    const incoming = accountId ? nextSnapshots[accountId] ?? null : null;
    const view = viewFromSnapshot(incoming);

    set({
      accountSnapshots: nextSnapshots,
      activeAccountId: accountId,
      ...view,
      // UI state is reset on switch — search/filters and pending undo belong
      // to the previous account's intent.
      searchQuery: '',
      filters: {},
      pendingUndo: null,
      retainedIds: [],
      threadCounts: {},
      error: null,
      loading: false,
    });
  },

  removeAccount: (accountId) => {
    const state = get();
    const { [accountId]: _drop, ...rest } = state.accountSnapshots;
    if (state.activeAccountId === accountId) {
      set({
        accountSnapshots: rest,
        activeAccountId: null,
        mailboxes: [],
        mailboxState: undefined,
        emailStates: {},
        currentMailboxId: null,
        mailboxSnapshots: {},
        emails: [],
        totalEmails: 0,
        queryState: undefined,
        searchQuery: '',
        filters: {},
        pendingUndo: null,
      });
      void useOfflineCacheStore.getState().setAccount(null);
      void useOutboxStore.getState().setAccount(null);
    } else {
      set({ accountSnapshots: rest });
    }
  },

  forgetServerState: (accountId) => {
    const state = get();
    const { [accountId]: _drop, ...rest } = state.accountSnapshots;
    if (state.activeAccountId !== accountId) {
      set({ accountSnapshots: rest });
      return;
    }
    set({
      accountSnapshots: rest,
      mailboxes: [],
      mailboxState: undefined,
      emailStates: {},
      // Folder ids may name other folders now; the list opens the Inbox.
      currentMailboxId: null,
      mailboxSnapshots: {},
      emails: [],
      totalEmails: 0,
      queryState: undefined,
      pendingUndo: null,
      retainedIds: [],
      threadCounts: {},
      accountErrors: {},
      error: null,
    });
  },

  clearAllAccounts: () => {
    set({
      accountSnapshots: {},
      activeAccountId: null,
      mailboxes: [],
      mailboxState: undefined,
      emailStates: {},
      currentMailboxId: null,
      mailboxSnapshots: {},
      emails: [],
      totalEmails: 0,
      queryState: undefined,
      searchQuery: '',
      filters: {},
      pendingUndo: null,
      error: null,
      loading: false,
    });
    void useOfflineCacheStore.getState().setAccount(null);
    void useOutboxStore.getState().setAccount(null);
  },

  fetchMailboxes: () => {
    // Skip silently when there's no live session, or when jmapClient is
    // mid-transition to a different account (see jmapClientServesActiveAccount).
    // Screens fire this from mount-time useEffects, and on cold start
    // App.tsx renders MainTabs before restoreSession() finishes; without
    // this guard the underlying API call would either throw "Not
    // authenticated - call connect() first" or — worse, during an account
    // switch — return the *previous* account's mailboxes and stamp them
    // into the new account's snapshot.
    const activeAccountId = get().activeAccountId;
    if (!jmapClientServesActiveAccount(activeAccountId)) return Promise.resolve();
    return syncMailboxes(activeAccountId!, { own: true, shared: true });
  },

  ensureMailboxes: () => {
    const { mailboxes, activeAccountId } = get();
    if (ownMailboxes(mailboxes).length > 0 || !activeAccountId) return Promise.resolve();
    const running = mailboxSyncsRunning(activeAccountId);
    return running ?? get().fetchMailboxes();
  },

  selectMailbox: async (mailboxId) => {
    const mine = ++folderPick;
    const state = get();
    const baseView = isBaseView(state.searchQuery, state.filters);

    // "Clear search when switching folders": drop the query and filters and
    // browse the folder, instead of re-running the search there.
    const clearSearch = !baseView && useSettingsStore.getState().clearSearchOnFolderChange;
    const browse = baseView || clearSearch;

    const incoming = state.mailboxSnapshots[mailboxId];
    // Swap to the new mailbox's cached view immediately. If there's no
    // snapshot, fall through to the offline cache as a second-best seed;
    // if that's also empty we render the empty-state, not a spinner over
    // a blank list — better than the previous flash to "Loading…".
    // With a search/filter active the search is kept and re-run in the new
    // folder (#553), so the current results stay on screen until it lands.
    // Not when the folder is another account's: see withoutRowsOfOthers.
    const kept = { ...state, ...(browse ? {} : withoutRowsOfOthers(state, { currentMailboxId: mailboxId })) };
    let seededEmails: Email[] = browse ? incoming?.emails ?? [] : kept.emails;
    let seededTotal = browse ? incoming?.total ?? 0 : kept.totalEmails;
    const seededQueryState = browse ? incoming?.queryState : undefined;

    if (browse && seededEmails.length === 0) {
      const cacheStore = useOfflineCacheStore.getState();
      if (!cacheStore.hydrated) await cacheStore.hydrate();
      if (cacheStore.totalCount() > 0) {
        try {
          const limit = useSettingsStore.getState().emailsPerPage;
          const pageLimit = Math.max(limit, 50);
          const ascending = useSettingsStore.getState().mailSortAscending;
          // Cached messages carry raw JMAP mailboxIds, so look up by the
          // unprefixed id rather than the sidebar's shared-folder key. Ask
          // for one extra entry so scroll paging knows if more cached mail
          // exists beyond the initial seed.
          const page = await cacheStore.getEmailsInMailbox(
            rawMailboxId(state.mailboxes, mailboxId),
            pageLimit + 1,
            refFor(state.mailboxes, mailboxId).accountId,
            undefined,
            ascending,
          );
          seededEmails = page.slice(0, pageLimit);
          seededTotal = seededEmails.length;
          if (seededEmails.length > 0) {
            localFolderPages.set(localFolderKey(state.activeAccountId, mailboxId), page.length > pageLimit);
          }
        } catch (err) {
          console.warn('[email-store] cache seed failed:', err);
        }
      }
      // Searching the device cache takes a while: another folder tapped or
      // another account opened meanwhile stays open.
      if (mine !== folderPick || !sameLogin(state)) return;
    }

    // Tuck the previously-visible mailbox into its snapshot so a return-trip
    // can restore it without a network call. Only do this for the base view —
    // a filter or search makes the visible list unrepresentative of the
    // cached "no-filter" snapshot.
    const left = get();
    let mailboxSnapshots = left.mailboxSnapshots;
    if (left.currentMailboxId && left.currentMailboxId !== mailboxId && isBaseView(left.searchQuery, left.filters)) {
      mailboxSnapshots = {
        ...mailboxSnapshots,
        [left.currentMailboxId]: {
          emails: left.emails,
          total: left.totalEmails,
          queryState: left.queryState,
        },
      };
    }

    // This list load owns `loading` now: a page of the old folder that
    // lands meanwhile must not clear it, also while the load below waits
    // behind a refresh that is still running.
    loadMoreOwner = null;
    set({
      ...(clearSearch ? { searchQuery: '', filters: {} } : {}),
      currentMailboxId: mailboxId,
      emails: seededEmails,
      totalEmails: seededTotal,
      queryState: seededQueryState,
      mailboxSnapshots,
      loading: true,
      error: null,
      pendingUndo: null,
      retainedIds: [],
      threadCounts: {},
    });

    // Stop here if there's no live session OR jmapClient is mid-transition
    // to a different account. The cached seed already gave the user
    // something to look at, and the refetch driven by restoreSession() /
    // switchAccount will run the network half once the client catches up.
    if (!jmapClientServesActiveAccount(get().activeAccountId)) {
      set({ loading: false });
      return;
    }

    await get().refreshEmails();
  },

  loadMoreEmails: async () => {
    const state = get();
    const { currentMailboxId, emails, totalEmails, loading, searchQuery, filters, activeAccountId } = state;
    // Rows kept on screen after they stopped matching the query (read in the
    // Unread view, unstarred in Starred, untagged in a tag view) are no longer
    // part of the server's result; counting them would skip as many messages.
    const retained = new Set(state.retainedIds);
    const position = emails.filter((e) => !retained.has(rowKeyOf(e))).length;
    if (!currentMailboxId || loading) return;
    const folderKey = localFolderKey(activeAccountId, currentMailboxId);
    const base = isBaseView(searchQuery, filters) && !spansAccounts(state);
    const offline = !useNetworkStore.getState().online || !jmapClientServesActiveAccount(activeAccountId);
    const local = base && (offline || localFolderPages.get(folderKey) === true);
    if (local
      ? localFolderPages.get(folderKey) === false
      : position >= totalEmails || !jmapClientServesActiveAccount(activeAccountId)) return;

    const mine = Symbol('load-more');
    loadMoreOwner = mine;
    set({ loading: true });
    // The answer belongs to another list now (account, folder, search or
    // filters changed, or a refresh cut the list back meanwhile): drop it, and
    // give `loading` back unless a list load took it over (webmail fa7c58ca0,
    // c1d4edb80).
    const stale = () => {
      const now = get();
      return now.activeAccountId !== activeAccountId || now.currentMailboxId !== currentMailboxId
        || now.searchQuery !== searchQuery || now.filters !== filters
        // A refresh answered first and left fewer rows than this page starts
        // after: added now, the page would leave a gap before it.
        || (loadMoreOwner !== mine
          && now.emails.filter((e) => !now.retainedIds.includes(rowKeyOf(e))).length < position);
    };
    const release = () => {
      if (loadMoreOwner !== mine) return;
      loadMoreOwner = null;
      set({ loading: false });
    };
    const readLocal = async (fallback = false): Promise<boolean> => {
      try {
        const cache = useOfflineCacheStore.getState();
        if (!cache.hydrated) await cache.hydrate();
        if (stale() || useOfflineCacheStore.getState().activeAccountId !== activeAccountId) {
          release();
          return true;
        }
        const ref = refFor(state.mailboxes, currentMailboxId);
        const n = useSettingsStore.getState().emailsPerPage;
        const ascending = useSettingsStore.getState().mailSortAscending;
        const page = await cache.getEmailsInMailbox(
          ref.id,
          n + 1,
          ref.accountId,
          new Set(emails.map((e) => e.id)),
          ascending,
        );
        if (stale() || loadMoreOwner !== mine || get().emails !== emails) {
          release();
          return true;
        }
        if (fallback && page.length === 0) return false;
        const rows = page.length ? [...emails, ...page.slice(0, n)].sort(listComparator(state)) : emails;
        localFolderPages.set(folderKey, page.length > n);
        const total = Math.max(get().totalEmails, rows.length);
        loadMoreOwner = null;
        set({
          emails: rows,
          totalEmails: total,
          queryState: undefined,
          mailboxSnapshots: {
            ...get().mailboxSnapshots,
            [currentMailboxId]: {
              emails: rows,
              total,
              queryState: undefined,
            },
          },
          loading: false,
          error: null,
        });
        return true;
      } catch (cacheErr) {
        console.warn('[email-store] local loadMore failed:', cacheErr);
        if (fallback) return false;
        if (stale()) { release(); return true; }
        loadMoreOwner = null;
        set({ loading: false, error: cacheErr instanceof Error ? cacheErr.message : 'Failed to load more' });
        return true;
      }
    };
    try {
      if (local) {
        await readLocal();
        return;
      }
      const scope = queryScope(state, refFor(state.mailboxes, currentMailboxId));
      const filter = buildJmapFilter(searchQuery, filters);
      const limit = useSettingsStore.getState().emailsPerPage;
      if (spansAccounts(state)) {
        // Each account continues from its own rows on screen (#1082).
        const loaded: Record<string, number> = {};
        for (const e of emails) {
          if (e.jmapAccountId && !retained.has(rowKeyOf(e))) loaded[e.jmapAccountId] = (loaded[e.jmapAccountId] ?? 0) + 1;
        }
        const page = await fetchSpanningPage(state, loaded, filter, limit);
        const now = get();
        if (stale()) return release();
        loadMoreOwner = null;
        const shown = new Set(now.emails.map(rowKeyOf));
        const added = page.list.filter((e) => !shown.has(rowKeyOf(e)));
        set({
          emails: [...now.emails, ...added].sort(listComparator(now)),
          // An account that failed this time keeps counting what it showed,
          // so load-more doesn't keep asking for it.
          totalEmails: page.total + Object.keys(page.errors).reduce((n, id) => n + (loaded[id] ?? 0), 0),
          threadCounts: withThreadCounts(now.threadCounts, page.threads),
          accountErrors: page.errors,
          loading: false,
        });
        highlightSearchHits({ searchQuery, filters }, filter, added, undefined);
        return;
      }
      const { list, total: serverTotal, ids, threads } = await queryEmailPage(scope.mailboxId, {
        position,
        limit,
        sort: await resolveSort(state, scope.accountId),
        filter,
        accountId: scope.accountId,
        threads: !useSettingsStore.getState().disableThreading,
      });
      if (stale()) return release();
      loadMoreOwner = null;
      const total = pagingTotal(serverTotal, position + ids.length, ids.length, limit);
      // A message that arrived between pages shifts positions and would come
      // back a second time — drop ids we already show (duplicate keys).
      const existingIds = new Set(get().emails.map((e) => e.id));
      const newEmails = list.filter((e) => !existingIds.has(e.id));
      const merged = [...get().emails, ...newEmails];
      // The server's current count: a read in the Unread view has shrunk it
      // since the list was loaded, and a stale total keeps load-more asking
      // for a page that isn't there.
      const updates: Partial<EmailState> = {
        emails: merged,
        totalEmails: total,
        threadCounts: withThreadCounts(get().threadCounts, threads),
        loading: false,
      };
      if (isBaseView(searchQuery, filters)) {
        localFolderPages.delete(folderKey);
        updates.mailboxSnapshots = {
          ...get().mailboxSnapshots,
          [currentMailboxId]: {
            emails: merged,
            total,
            queryState: get().queryState,
          },
        };
      }
      set(updates);
      highlightSearchHits({ searchQuery, filters }, filter, newEmails, scope.accountId);
    } catch (err) {
      if (stale()) return release();
      if (base && !local && isTransientNetworkError(err) && await readLocal(true)) return;
      if (stale()) return release();
      loadMoreOwner = null;
      set({ loading: false, error: err instanceof Error ? err.message : 'Failed to load more' });
    }
  },

  importEmails: async (files, mailboxId) => {
    // The folder names one of this login's: once another is open the rest
    // isn't imported, and counts as failed.
    const { activeAccountId, mailboxes } = get();
    const stay = stayInLogin(jmapClient, activeAccountId);
    // Loaded lazily so the store module stays free of expo-file-system at
    // import time (that native dep can't load in the test/SSR environment).
    const { uploadBytes } = await import('../api/blob');
    const { expandImportableEml } = await import('../lib/eml-import');
    // Both the blob upload and the import have to target the folder's owning
    // account, or the import references a blob the server can't see.
    const ref = refFor(mailboxes, mailboxId);
    const keywords = importKeywords(mailboxes.find((m) => m.id === mailboxId)?.role);
    let imported = 0;
    let failed = 0;
    for (const file of files) {
      try {
        // A .eml expands to one message; a .zip to one per .eml it contains.
        const emls = await expandImportableEml(file.uri, file.name, file.mimeType);
        if (emls.length === 0) failed += 1;
        for (const eml of emls) {
          try {
            stay();
            const { blobId } = await uploadBytes(eml.bytes, 'message/rfc822', ref.accountId);
            stay();
            await importEmailBlob(blobId, ref.id, keywords, ref.accountId);
            imported += 1;
          } catch {
            failed += 1;
          }
        }
      } catch {
        failed += 1;
      }
    }
    // Surface freshly imported messages if we imported into the open mailbox.
    if (imported > 0 && get().currentMailboxId === mailboxId) {
      await get().refreshEmails();
    }
    return { imported, failed };
  },

  refreshEmails: () => {
    const { currentMailboxId, activeAccountId } = get();
    if (!currentMailboxId) return Promise.resolve();
    if (!jmapClientServesActiveAccount(activeAccountId)) return Promise.resolve();
    return coalesceRefresh(`${activeAccountId}:emails`, refreshEmailsImpl);
  },

  handleStateChange: async (change) => {
    if (!jmapClient.currentSession) return;
    // Drop changes that arrived for a different account than the one we're
    // currently showing (e.g. push notifications received during/just after
    // an account switch).
    if (!jmapClientServesActiveAccount(get().activeAccountId)) return;
    // Push/EventSource state changes cover every account in the session, so a
    // shared (group account) mailbox reports under its own account id. Fold
    // them all in: any account's Mailbox change refreshes the folder list, but
    // only the account behind the open folder needs its message list re-read.
    const primaryId = jmapClient.accountId;
    const state = get();
    const currentAccountId =
      state.currentMailboxId
        ? refFor(state.mailboxes, state.currentMailboxId).accountId ?? primaryId
        : primaryId;
    const known = new Set([primaryId, ...jmapClient.getSharedMailAccounts().map((a) => a.id)]);
    // An "All folders" list or a tag view shows every account's mail
    // (#1082, #1038).
    const spanning = spansAccounts(state);

    let ownMailboxChanged = false;
    let sharedMailboxChanged = false;
    let emailChanged = false;
    let tagCountsChanged = false;
    for (const [accountId, accountChanges] of Object.entries(change.changed ?? {})) {
      if (!known.has(accountId) || !accountChanges) continue;
      if ('Mailbox' in accountChanges) {
        // Only the part of the folder list that changed is re-read, and not
        // at all for a state we already hold (a duplicate notification).
        if (accountId !== primaryId) sharedMailboxChanged = true;
        else if (accountChanges.Mailbox !== get().mailboxState) ownMailboxChanged = true;
      }
      // The sidebar tag badges count every account (PF6, #1038).
      if ('Email' in accountChanges) tagCountsChanged = true;
      if (accountId !== currentAccountId && !spanning) continue;
      if ('Email' in accountChanges || 'EmailDelivery' in accountChanges) emailChanged = true;
    }
    if (tagCountsChanged) useTagCountsStore.getState().invalidate();
    if (!ownMailboxChanged && !sharedMailboxChanged && !emailChanged) return;

    if (ownMailboxChanged || sharedMailboxChanged) {
      const activeAccountId = get().activeAccountId;
      if (activeAccountId) {
        await syncMailboxes(activeAccountId, { own: ownMailboxChanged, shared: sharedMailboxChanged });
      }
    }
    if (emailChanged && get().currentMailboxId) {
      // The echo of our own writes: the list already shows them.
      const pushed = change.changed[currentAccountId];
      if (pushed?.Email && !pushed.EmailDelivery && (await absorbOwnEmailWrites(pushed.Email, pushed.Mailbox))) {
        return;
      }
      await get().refreshEmails();
    }
  },

  setSearchQuery: (query) => {
    const state = get();
    if (state.searchQuery === query) return;
    const backToBase =
      !isBaseView(state.searchQuery, state.filters) && isBaseView(query, state.filters);
    set({
      searchQuery: query,
      retainedIds: [],
      ...withoutRowsOfOthers(state, { searchQuery: query }),
      ...(backToBase ? restoredBaseView(state) : {}),
    });
    void get().refreshEmails();
  },

  setFilters: (filters) => {
    const state = get();
    const backToBase =
      !isBaseView(state.searchQuery, state.filters) && isBaseView(state.searchQuery, filters);
    set({
      filters,
      retainedIds: [],
      ...withoutRowsOfOthers(state, { filters }),
      ...(backToBase ? restoredBaseView(state) : {}),
    });
    void get().refreshEmails();
  },

  setSortAscending: (ascending) => {
    const settings = useSettingsStore.getState();
    if (settings.mailSortAscending === ascending) return;
    settings.updateSetting('mailSortAscending', ascending);
    get().invalidateListOrder();
  },

  invalidateListOrder: () => {
    // Every cached queryState and snapshot window was built under the old
    // order — drop them all (active view and tucked-away accounts) so the
    // next refresh does a full re-query instead of running
    // Email/queryChanges against a differently-sorted query.
    const accountSnapshots: Record<string, AccountSnapshot> = {};
    for (const [id, acc] of Object.entries(get().accountSnapshots)) {
      accountSnapshots[id] = { ...acc, mailboxSnapshots: {} };
    }
    set({ queryState: undefined, mailboxSnapshots: {}, accountSnapshots });
    void get().refreshEmails();
  },

  clearSearchAndFilters: () => {
    const state = get();
    if (!state.searchQuery && activeFilterKeys(state.filters).length === 0) return;
    set({
      searchQuery: '',
      filters: {},
      retainedIds: [],
      ...withoutRowsOfOthers(state, { searchQuery: '', filters: {} }),
      ...restoredBaseView(state),
    });
    void get().refreshEmails();
  },

  markRead: async (emailId, accountId) => {
    const state = get();
    // The list names its row by `rowKeyOf`; the viewer by id and account, as
    // ids repeat across the accounts of a list spanning accounts (#1082).
    const email = state.emails.find((e) => rowKeyOf(e) === emailId)
      ?? state.emails.find((e) => e.id === emailId && rowAccountId(state, e) === accountId);
    if (isGoneSpanningRow(emailId, email)) return;
    const id = email?.id ?? emailId;
    const key = email ? rowKeyOf(email) : emailId;
    // Only `$seen` goes to the server: the message may not be in the list at
    // all, and a whole keyword map would erase its stars and tags.
    const patch = { $seen: true };
    // A group/shared message opened from the unified inbox lives under another
    // JMAP account and isn't in the active list/cache or the (account-scoped)
    // offline queue — mark it read directly against its owning account.
    if (accountId && !email) {
      await patchKeywordsForEmails([id], patch, accountId);
      return;
    }
    const owner = accountId ?? rowAccountId(state, email);
    await applyOrQueue({ kind: 'keywords', emailId: id, accountId: owner, patch });
    if (!sameLogin(state)) return;
    set({
      emails: get().emails.map((e) =>
        rowKeyOf(e) === key ? { ...e, keywords: applyKeywordPatch(e.keywords, patch) } : e,
      ),
      ...(state.filters.isUnread === true ? { retainedIds: retain(get().retainedIds, [key]) } : {}),
    });
    patchCache(id, { keywords: patch }, owner);
  },

  markUnread: async (emailId) => {
    const state = get();
    const email = state.emails.find((e) => rowKeyOf(e) === emailId);
    if (!email) return;
    const patch = { $seen: null };
    await applyOrQueue({
      kind: 'keywords',
      emailId: email.id,
      accountId: rowAccountId(state, email),
      patch,
    });
    if (!sameLogin(state)) return;
    set({
      emails: get().emails.map((e) =>
        rowKeyOf(e) === emailId ? { ...e, keywords: applyKeywordPatch(e.keywords, patch) } : e,
      ),
      ...(state.filters.isUnread === false ? { retainedIds: retain(get().retainedIds, [emailId]) } : {}),
    });
    patchCache(email.id, { keywords: patch }, rowAccountId(state, email));
  },

  toggleStar: async (emailId, starred) => {
    const state = get();
    const email = state.emails.find((e) => rowKeyOf(e) === emailId);
    if (!email) return;
    const patch = { $flagged: starred ? true : null };
    await applyOrQueue({
      kind: 'keywords',
      emailId: email.id,
      accountId: rowAccountId(state, email),
      patch,
    });
    if (!sameLogin(state)) return;
    set({
      emails: get().emails.map((e) =>
        rowKeyOf(e) === emailId ? { ...e, keywords: applyKeywordPatch(e.keywords, patch) } : e,
      ),
      ...(state.filters.isStarred !== undefined && state.filters.isStarred !== starred
        ? { retainedIds: retain(get().retainedIds, [emailId]) }
        : {}),
    });
    patchCache(email.id, { keywords: patch }, rowAccountId(state, email));
  },

  togglePin: async (emailId, pinned) => {
    const state = get();
    const email = state.emails.find((e) => rowKeyOf(e) === emailId);
    if (!email) return;
    // `$pinned` is what the webmail reads and writes; a pin set as
    // `$important` was invisible to it (and vice versa).
    const patch = { $pinned: pinned ? true : null };
    await applyOrQueue({
      kind: 'keywords',
      emailId: email.id,
      accountId: rowAccountId(state, email),
      patch,
    });
    if (!sameLogin(state)) return;
    set({
      emails: get().emails.map((e) =>
        rowKeyOf(e) === emailId ? { ...e, keywords: applyKeywordPatch(e.keywords, patch) } : e,
      ),
    });
    patchCache(email.id, { keywords: patch }, rowAccountId(state, email));
  },

  markSpam: async (emailIds, viewed, opts) => {
    const state = await afterUndo();
    // A list spanning accounts files each row in its own account (#1082);
    // the viewer names its message's account itself.
    const spanning = viewed ? [] : spanningRows(state, emailIds);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'spam', spanning);
    const { targets, listed } = actionTargets(state, emailIds, viewed);
    if (targets.length === 0) return;
    const scoped = actionMailboxes(state, viewed);
    const junkMailbox = findJunkMailbox(scoped);
    if (!junkMailbox) {
      set({ error: t('email_list.no_junk_folder', 'Could not find a Spam/Junk folder on the server.') });
      return;
    }
    const junk = refFor(state.mailboxes, junkMailbox.id);
    const markRead = opts?.markRead || useSettingsStore.getState().deleteAction === 'trash-and-read';
    const extraKeywords = opts?.keywords ?? [];
    const junkTarget = { [junk.id]: true };
    const keywordPatch: KeywordPatch = {
      $junk: true, $notjunk: null, ...(markRead ? { $seen: true } : {}),
      ...Object.fromEntries(extraKeywords.map((k) => [k, true])),
    };
    const items = targets.map((e) => ({
      email: e,
      originalMailboxIds: { ...e.mailboxIds },
      originalKeywords: { ...e.keywords },
    }));

    await applyOrQueueBatch(
      targets.flatMap((e): OutboxOp[] => [
        { kind: 'mailboxes', emailId: e.id, accountId: junk.accountId, mailboxIds: junkTarget },
        { kind: 'keywords', emailId: e.id, accountId: junk.accountId, patch: keywordPatch },
      ]),
      () => apiMarkAsSpam(targets.map((e) => e.id), junk.id, junk.accountId, { markRead, ...(extraKeywords.length ? { keywords: extraKeywords } : {}) }),
    );
    if (!sameLogin(state)) return;

    set({
      emails: rowsWithout(state, listed ? targets : []),
      pendingUndo: {
        kind: 'spam',
        label: opts?.label ?? (targets.length === 1
          ? t('email_list.marked_as_spam', 'Marked as spam')
          : t('email_list.marked_as_spam_count', `${targets.length} emails marked as spam`, { count: targets.length })),
        createdAt: Date.now(),
        accountId: junk.accountId,
        keywordPatch,
        items,
      },
    });
    for (const e of targets) patchCache(e.id, { mailboxIds: junkTarget, keywords: keywordPatch }, junk.accountId);
  },

  unmarkSpam: async (emailIds, viewed) => {
    const state = await afterUndo();
    // A list spanning accounts files each row in its own account (#1082);
    // the viewer names its message's account itself.
    const spanning = viewed ? [] : spanningRows(state, emailIds);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'notSpam', spanning);
    const { targets, listed } = actionTargets(state, emailIds, viewed);
    if (targets.length === 0) return;
    const scoped = actionMailboxes(state, viewed);
    const inboxMailbox = scoped.find((m) => m.role === 'inbox');
    if (!inboxMailbox) return;
    const inbox = refFor(state.mailboxes, inboxMailbox.id);
    const inboxTarget = { [inbox.id]: true };
    const keywordPatch: KeywordPatch = { $junk: null, $notjunk: true };
    const items = targets.map((e) => ({
      email: e,
      originalMailboxIds: { ...e.mailboxIds },
      originalKeywords: { ...e.keywords },
    }));

    await applyOrQueueBatch(
      targets.flatMap((e): OutboxOp[] => [
        { kind: 'mailboxes', emailId: e.id, accountId: inbox.accountId, mailboxIds: inboxTarget },
        { kind: 'keywords', emailId: e.id, accountId: inbox.accountId, patch: keywordPatch },
      ]),
      () => apiUndoSpam(targets.map((e) => e.id), inbox.id, inbox.accountId),
    );
    if (!sameLogin(state)) return;

    set({
      emails: rowsWithout(state, listed ? targets : []),
      pendingUndo: {
        kind: 'spam',
        label: targets.length === 1
          ? t('email_list.marked_not_spam', 'Marked as not spam')
          : t('email_list.marked_not_spam_count', `${targets.length} emails marked as not spam`, { count: targets.length }),
        createdAt: Date.now(),
        accountId: inbox.accountId,
        keywordPatch,
        items,
      },
    });
    for (const e of targets) patchCache(e.id, { mailboxIds: inboxTarget, keywords: keywordPatch }, inbox.accountId);
  },

  moveToMailbox: async (emailId, fromMailboxId, toMailboxId, viewed) => {
    const state = await afterUndo();
    // A list spanning accounts files each row in its own account (#1082);
    // the viewer names its message's account itself.
    const spanning = viewed ? [] : spanningRows(state, [emailId]);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'move', spanning, toMailboxId);
    const { email, listed } = actionTarget(state, emailId, viewed);
    if (isGoneSpanningRow(emailId, email)) return;
    // A hit found in a folder picked in the search filter is in that folder,
    // not in the open one.
    const fromListed = !viewed && fromMailboxId === state.currentMailboxId ? listedMailboxId(state) : null;
    const from = refFor(state.mailboxes, fromListed ?? fromMailboxId);
    const to = refFor(state.mailboxes, toMailboxId);
    assertViewedAccount(viewed, from, to);
    // A single Email/set is scoped to one account: a move between the user's
    // own folders and a shared account's (or between two shared accounts) is
    // a copy-then-delete across accounts (webmail 1.7.2), online only.
    if (from.accountId !== to.accountId) {
      if (!email) return;
      try {
        await crossAccountMove([email], from, to, state.activeAccountId);
      } catch (err) {
        if (!sameLogin(state)) throw err;
        set({ error: err instanceof Error ? err.message : t('notifications.move_failed', 'Move failed') });
        return;
      }
      if (!sameLogin(state)) return;
      if (listed && email) set({ emails: rowsWithout(state, [email]) });
      dropFromCache([emailId], from.accountId);
      return;
    }
    const original = email ? { ...email.mailboxIds } : null;
    const target = moveTarget(email, from.id, to.id);

    await applyOrQueue(
      { kind: 'mailboxes', emailId, accountId: from.accountId, mailboxIds: target },
      () => (isInFolder(email, from.id)
        ? moveEmail(emailId, from.id, to.id, from.accountId)
        : restoreEmailMailboxes([{ id: emailId, mailboxIds: target }], from.accountId)),
    );
    if (!sameLogin(state)) return;
    if (listed && email) set({ emails: rowsWithout(state, [email]) });
    patchCache(emailId, { mailboxIds: target }, from.accountId);

    if (email && original) {
      const targetName = mailboxPath(get().mailboxes, toMailboxId);
      set({
        pendingUndo: {
          kind: 'move',
          label: targetName
            ? t('notifications.moved_to_mailbox', `Email moved to ${targetName}`, { mailbox: targetName })
            : t('notifications.email_moved', 'Email moved'),
          createdAt: Date.now(),
          accountId: from.accountId,
          items: [{ email, originalMailboxIds: original }],
        },
      });
    }
  },

  archiveEmail: async (emailId, viewed) => {
    const state = await afterUndo();
    // A list spanning accounts files each row in its own account (#1082);
    // the viewer names its message's account itself.
    const spanning = viewed ? [] : spanningRows(state, [emailId]);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'archive', spanning);
    // The viewer's copy stands in for a message the list doesn't hold
    // (unified inbox, notification, deep link).
    const { email, listed } = actionTarget(state, emailId, viewed);
    if (!email) return;

    // Archive into the *same account's* Archive folder — a shared mailbox's
    // messages can't be filed into the user's own.
    const archiveMailbox = await ensureArchiveMailbox(() => actionMailboxes(inViewOf(state), viewed));
    if (!sameLogin(state)) throw new LoginMovedError();
    if (!archiveMailbox) return;
    const scoped = actionMailboxes(inViewOf(state), viewed);
    const archive = refFor(get().mailboxes, archiveMailbox.id);
    if (email.mailboxIds?.[archive.id]) return;

    const mode = useSettingsStore.getState().archiveMode;
    const original = { ...email.mailboxIds };

    // Online keeps the rich year/month auto-foldering. Offline degrades to the
    // archive root (we can't create folders without a connection); the queued
    // op replays as a plain move into Archive.
    const { queued } = await applyOrQueue(
      {
        kind: 'archive',
        emailId,
        accountId: archive.accountId,
        archiveMailboxId: archive.id,
        mode,
        receivedAt: email.receivedAt,
      },
      () => apiArchiveEmails(
        [{ id: email.id, receivedAt: email.receivedAt }],
        archive.id,
        mode,
        toRawMailboxes(scoped),
        archive.accountId,
      ),
    );
    if (!sameLogin(state)) return;

    set({
      ...(listed ? { emails: rowsWithout(state, [email]) } : {}),
      pendingUndo: {
        kind: 'archive',
        label: t('notifications.email_archived', 'Email archived'),
        createdAt: Date.now(),
        accountId: archive.accountId,
        items: [{ email, originalMailboxIds: original }],
      },
    });
    patchCache(emailId, { mailboxIds: { [archive.id]: true } }, archive.accountId);

    // Auto-sort modes may have created new year/month folders - refresh the
    // mailbox list so the sidebar picks them up on the next render. Skip when
    // the action was only queued (no folders were created offline).
    if (mode !== 'single' && !queued) {
      void get().fetchMailboxes();
    }
  },

  deleteEmail: async (emailId, trashMailboxId, currentMailboxId, viewed) => {
    const state = await afterUndo();
    // A list spanning accounts files each row in its own account (#1082);
    // the viewer names its message's account itself.
    const spanning = viewed ? [] : spanningRows(state, [emailId]);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'delete', spanning);
    const { email, listed } = actionTarget(state, emailId, viewed);
    if (isGoneSpanningRow(emailId, email)) return;
    // The folder picked in the search filter can be another account's.
    if (!viewed && email && currentAccountId(state) !== refFor(state.mailboxes, currentMailboxId).accountId) {
      return fileAcrossAccounts(state, 'delete', [email]);
    }
    const original = email ? { ...email.mailboxIds } : null;
    const settings = useSettingsStore.getState();
    const trash = refFor(state.mailboxes, trashMailboxId);
    const source = refFor(state.mailboxes, currentMailboxId);
    assertViewedAccount(viewed, trash, source);
    const scoped = mailboxesForSiblingOf(state.mailboxes, currentMailboxId);
    const viewingFolder = !!viewed || effectiveFolderScope(state.searchQuery, state.filters, openRoleOf(state)) === 'current';
    const policy = deletePolicyFor(scoped, {
      viewedMailboxId: viewingFolder ? source.id : null,
      deleteAction: settings.deleteAction,
      permanentlyDeleteJunk: settings.permanentlyDeleteJunk,
    });
    const hasFolders = !!email && folderIdsOf(email).length > 0;
    const plan = hasFolders ? partitionDelete([email!], policy) : null;
    const destroy = plan
      ? plan.forever.length > 0
      : currentMailboxId === trashMailboxId || settings.deleteAction === 'permanent';
    const leaveMailboxId = plan?.leave[0]?.leaveMailboxId ?? null;
    let markedRead = false;

    if (destroy) {
      // Use the trash mailbox as the "current" so apiDeleteEmail takes the
      // destroy branch even when the source folder isn't trash.
      await applyOrQueue(
        { kind: 'destroy', emailId, accountId: trash.accountId },
        () => apiDeleteEmail(emailId, trash.id, trash.id, trash.accountId),
      );
      if (!sameLogin(state)) return;
      dropFromCache([emailId], trash.accountId);
    } else if (leaveMailboxId && email) {
      const target = mailboxesWithout(email.mailboxIds, leaveMailboxId);
      await applyOrQueue(
        { kind: 'mailboxes', emailId, accountId: source.accountId, mailboxIds: target },
        () => restoreEmailMailboxes([{ id: emailId, mailboxIds: target }], source.accountId),
      );
      if (!sameLogin(state)) return;
      patchCache(emailId, { mailboxIds: target }, source.accountId);
    } else {
      const moveFromSource = source.id !== trash.id && (!hasFolders || !!email?.mailboxIds?.[source.id]);
      const target = moveFromSource
        ? mailboxesAfterMove(email?.mailboxIds, source.id, trash.id)
        : { [trash.id]: true };
      await applyOrQueue(
        { kind: 'mailboxes', emailId, accountId: source.accountId, mailboxIds: target },
        () => moveFromSource
          ? apiDeleteEmail(emailId, trash.id, source.id, source.accountId)
          : restoreEmailMailboxes([{ id: emailId, mailboxIds: target }], source.accountId),
      );
      // So Restore can put it back where it was (lib/trash-origin.ts).
      rememberTrashOrigins([emailId], currentMailboxId, trashMailboxId, state.activeAccountId);
      // "Move to Trash and mark as read" (#323): when the user picked that
      // delete action, also clear unread state for messages moved to trash.
      if (settings.deleteAction === 'trash-and-read' && email && !email.keywords?.$seen) {
        const patch = { $seen: true };
        // The message is in Trash already: a refused read flag leaves it
        // unread there, it doesn't make the delete fail.
        markedRead = true;
        try {
          await applyOrQueue({
            kind: 'keywords',
            emailId,
            accountId: source.accountId,
            patch,
          }, undefined, state.activeAccountId);
        } catch (err) {
          console.warn('[email-store] delete: marking read failed', err);
          markedRead = false;
        }
        if (!sameLogin(state)) return;
        patchCache(emailId, { mailboxIds: target, ...(markedRead ? { keywords: patch } : {}) }, source.accountId);
      } else {
        if (!sameLogin(state)) return;
        patchCache(emailId, { mailboxIds: target }, source.accountId);
      }
    }
    if (listed && email) set({ emails: rowsWithout(state, [email]) });

    // Permanent destroy can't be undone - skip the snackbar so we don't
    // promise an undo we can't deliver.
    if (email && original && !destroy) {
      set({
        pendingUndo: {
          kind: 'delete',
          label: leaveMailboxId
            ? t('email_list.removed_from_folder', 'Removed from folder')
            : t('email_list.moved_to_trash', 'Email moved to Trash'),
          createdAt: Date.now(),
          accountId: source.accountId,
          items: [{ email, originalMailboxIds: original, markedRead }],
        },
      });
    }
  },

  // ── Batch actions ─────────────────────────────────────────────
  // Each produces a single combined UndoEntry (UndoEntry.items is an array),
  // so a multi-select archive/move/delete is reversed with one snackbar tap.

  archiveEmailsBatch: async (emailIds) => {
    const state = await afterUndo();
    // A list spanning accounts files each row in its own account (#1082).
    const spanning = spanningRows(state, emailIds);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'archive', spanning);
    const archiveMailbox = await ensureArchiveMailbox(() => actionMailboxes(inViewOf(state)));
    if (!sameLogin(state)) throw new LoginMovedError();
    if (!archiveMailbox) return;
    const scoped = actionMailboxes(inViewOf(state));
    const archive = refFor(get().mailboxes, archiveMailbox.id);
    const targets = rowsByKey(state, emailIds).filter((e) => !e.mailboxIds?.[archive.id]);
    if (targets.length === 0) return;

    const mode = useSettingsStore.getState().archiveMode;
    const items = targets.map((e) => ({ email: e, originalMailboxIds: { ...e.mailboxIds } }));
    const archiveTarget = { [archive.id]: true };

    const { queued } = await applyOrQueueBatch(
      targets.map((e): OutboxOp => ({
        kind: 'archive',
        emailId: e.id,
        accountId: archive.accountId,
        archiveMailboxId: archive.id,
        mode,
        receivedAt: e.receivedAt,
      })),
      () => apiArchiveEmails(
        targets.map((e) => ({ id: e.id, receivedAt: e.receivedAt })),
        archive.id,
        mode,
        toRawMailboxes(scoped),
        archive.accountId,
      ),
    );
    if (!sameLogin(state)) return;

    set({
      emails: rowsWithout(state, targets),
      pendingUndo: {
        kind: 'archive',
        label: targets.length === 1
          ? t('notifications.email_archived', 'Email archived')
          : t('email_list.emails_archived_count', `${targets.length} emails archived`, { count: targets.length }),
        createdAt: Date.now(),
        accountId: archive.accountId,
        items,
      },
    });
    for (const e of targets) patchCache(e.id, { mailboxIds: archiveTarget }, archive.accountId);

    if (mode !== 'single' && !queued) void get().fetchMailboxes();
  },

  moveEmailsToMailbox: async (emailIds, toMailboxId) => {
    const state = await afterUndo();
    const { mailboxes } = state;
    const listedId = listedMailboxId(state);
    // A list spanning accounts files each row in its own account (#1082).
    const spanning = spanningRows(state, emailIds);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'move', spanning, toMailboxId);
    if (!listedId || toMailboxId === listedId) return;
    const source = refFor(mailboxes, listedId);
    const to = refFor(mailboxes, toMailboxId);
    const targets = rowsByKey(state, emailIds);
    if (targets.length === 0) return;
    // See moveToMailbox: one Email/set can't span two accounts — copy+delete.
    if (source.accountId !== to.accountId) {
      try {
        await crossAccountMove(targets, source, to, state.activeAccountId);
      } catch (err) {
        if (!sameLogin(state)) throw err;
        set({ error: err instanceof Error ? err.message : t('notifications.move_failed', 'Move failed') });
        return;
      }
      if (!sameLogin(state)) return;
      set({ emails: rowsWithout(state, targets) });
      dropFromCache(targets.map((e) => e.id), source.accountId);
      return;
    }

    const items = targets.map((e) => ({ email: e, originalMailboxIds: { ...e.mailboxIds } }));

    await applyOrQueueBatch(
      targets.map((e): OutboxOp => ({
        kind: 'mailboxes',
        emailId: e.id,
        accountId: source.accountId,
        mailboxIds: moveTarget(e, source.id, to.id),
      })),
      async () => {
        const stay = stayInLogin(jmapClient);
        const here = targets.filter((e) => isInFolder(e, source.id));
        const elsewhere = targets.filter((e) => !isInFolder(e, source.id));
        if (here.length > 0) await apiMoveEmails(here.map((e) => e.id), source.id, to.id, source.accountId);
        if (elsewhere.length === 0) return;
        stay();
        await restoreEmailMailboxes(elsewhere.map((e) => ({ id: e.id, mailboxIds: { [to.id]: true } })), source.accountId);
      },
    );
    if (!sameLogin(state)) return;

    for (const e of targets) {
      patchCache(e.id, { mailboxIds: moveTarget(e, source.id, to.id) }, source.accountId);
    }
    const targetName = mailboxPath(mailboxes, toMailboxId);
    set({
      emails: rowsWithout(state, targets),
      pendingUndo: {
        kind: 'move',
        label: targetName
          ? (targets.length === 1
            ? t('notifications.moved_to_mailbox', `Email moved to ${targetName}`, { mailbox: targetName })
            : t('email_list.emails_moved_to', `${targets.length} emails moved to ${targetName}`, { count: targets.length, mailbox: targetName }))
          : (targets.length === 1
            ? t('notifications.email_moved', 'Email moved')
            : t('notifications.emails_moved', `${targets.length} emails moved`, { count: targets.length })),
        createdAt: Date.now(),
        accountId: source.accountId,
        items,
      },
    });
  },

  deleteEmailsBatch: async (emailIds, trashMailboxId, currentMailboxId) => {
    const state = await afterUndo();
    const { mailboxes } = state;
    // A list spanning accounts files each row in its own account (#1082).
    const spanning = spanningRows(state, emailIds);
    if (spanning.length > 0) return fileAcrossAccounts(state, 'delete', spanning);
    const settings = useSettingsStore.getState();
    const trash = refFor(mailboxes, trashMailboxId);
    const source = refFor(mailboxes, currentMailboxId);
    const scoped = mailboxesForSiblingOf(mailboxes, currentMailboxId);
    const viewingFolder = effectiveFolderScope(state.searchQuery, state.filters, openRoleOf(state)) === 'current';
    const policy = deletePolicyFor(scoped, {
      viewedMailboxId: viewingFolder ? source.id : null,
      deleteAction: settings.deleteAction,
      permanentlyDeleteJunk: settings.permanentlyDeleteJunk,
    });
    const targets = rowsByKey(state, emailIds);
    if (targets.length === 0) return;
    // The folder picked in the search filter can be another account's.
    if (currentAccountId(state) !== source.accountId) return fileAcrossAccounts(state, 'delete', targets);

    // Partition by each message's own mailbox membership (#2175) so mixed
    // search results never depend solely on the previously browsed folder.
    const toDestroy: Email[] = [];
    const toLeave: Array<{ email: Email; leaveMailboxId: string; target: Record<string, boolean> }> = [];
    const toTrash: Email[] = [];
    const toMoveFromSource: Email[] = [];
    const toSetTrash: Email[] = [];
    for (const e of targets) {
      const hasFolders = folderIdsOf(e).length > 0;
      if (!hasFolders) {
        if (currentMailboxId === trashMailboxId || settings.deleteAction === 'permanent') {
          toDestroy.push(e);
        } else {
          toTrash.push(e);
          if (source.id !== trash.id) toMoveFromSource.push(e);
          else toSetTrash.push(e);
        }
        continue;
      }
      const plan = partitionDelete([e], policy);
      if (plan.forever.length > 0) {
        toDestroy.push(e);
      } else if (plan.leave.length > 0) {
        const { leaveMailboxId } = plan.leave[0];
        toLeave.push({ email: e, leaveMailboxId, target: mailboxesWithout(e.mailboxIds, leaveMailboxId) });
      } else {
        toTrash.push(e);
        if (source.id !== trash.id && e.mailboxIds?.[source.id]) toMoveFromSource.push(e);
        else toSetTrash.push(e);
      }
    }

    const trashTargetFor = (e: Email): Record<string, boolean> => (
      source.id !== trash.id && (folderIdsOf(e).length === 0 || !!e.mailboxIds?.[source.id])
        ? mailboxesAfterMove(e.mailboxIds, source.id, trash.id)
        : { [trash.id]: true }
    );

    // "Move to Trash and mark as read" (#323): also clear unread state for the
    // moved-to-trash messages when that delete action is selected.
    const toMarkRead =
      settings.deleteAction === 'trash-and-read'
        ? toTrash.filter((e) => !e.keywords?.$seen)
        : [];
    const markReadIds = new Set(toMarkRead.map((e) => e.id));
    const markReadPatch = { $seen: true };

    const ops: OutboxOp[] = [
      ...toDestroy.map((e): OutboxOp => ({
        kind: 'destroy',
        emailId: e.id,
        accountId: trash.accountId,
      })),
      ...toLeave.map(({ email: e, target }): OutboxOp => ({
        kind: 'mailboxes',
        emailId: e.id,
        accountId: source.accountId,
        mailboxIds: target,
      })),
      ...toTrash.map((e): OutboxOp => ({
        kind: 'mailboxes',
        emailId: e.id,
        accountId: source.accountId,
        mailboxIds: trashTargetFor(e),
      })),
      ...toMarkRead.map((e): OutboxOp => ({
        kind: 'keywords',
        emailId: e.id,
        accountId: source.accountId,
        patch: markReadPatch,
      })),
    ];
    // The server refuses messages one by one and applies the rest. The
    // refused ones keep their rows, the others are reconciled as done, and
    // the refusal is still reported (webmail ac99c68ef): before, one refused
    // message kept every row of the selection, the deleted ones included.
    let refusal: unknown = null;
    const kept = new Set<string>();
    let stay: () => void = () => undefined;
    const step = async (run: () => Promise<void>) => {
      try {
        stay();
        await run();
      } catch (err) {
        const failed = failedIdsOf(err);
        if (!failed) throw err;
        refusal ??= err;
        for (const id of failed) kept.add(id);
      }
    };
    // Moved to Trash but left unread: the row has still left the folder, and
    // the delete did what was asked, so a refused read flag is no failure.
    const leftUnread = new Set<string>();
    await applyOrQueueBatch(ops, async () => {
      stay = stayInLogin(jmapClient);
      if (toDestroy.length > 0) {
        await step(() => apiDeleteEmails(toDestroy.map((e) => e.id), trash.id, trash.id, trash.accountId));
      }
      if (toLeave.length > 0) {
        await step(() => restoreEmailMailboxes(toLeave.map(({ email: e, target }) => ({ id: e.id, mailboxIds: target })), source.accountId));
      }
      if (toMoveFromSource.length > 0) {
        await step(() => apiMoveEmails(toMoveFromSource.map((e) => e.id), source.id, trash.id, source.accountId));
      }
      if (toSetTrash.length > 0) {
        await step(() => restoreEmailMailboxes(toSetTrash.map((e) => ({ id: e.id, mailboxIds: { [trash.id]: true } })), source.accountId));
      }
      const markRead = [...markReadIds].filter((id) => !kept.has(id));
      if (markRead.length > 0) {
        try {
          stay();
          await patchKeywordsForEmails(markRead, markReadPatch, source.accountId);
        } catch (err) {
          // A lost connection queues the whole batch instead.
          if (isTransientNetworkError(err)) throw err;
          console.warn('[email-store] delete: marking read failed', err);
          for (const id of failedIdsOf(err) ?? markRead) leftUnread.add(id);
        }
      }
    });
    const destroyed = toDestroy.filter((e) => !kept.has(e.id));
    const left = toLeave.filter(({ email: e }) => !kept.has(e.id));
    const trashed = toTrash.filter((e) => !kept.has(e.id));
    // So Restore can put them back where they were (lib/trash-origin.ts).
    rememberTrashOrigins(trashed.map((e) => e.id), currentMailboxId, trashMailboxId, state.activeAccountId);

    if (!sameLogin(state)) {
      if (refusal) throw refusal;
      return;
    }

    if (destroyed.length > 0) dropFromCache(destroyed.map((e) => e.id), trash.accountId);
    for (const { email: e, target } of left) {
      patchCache(e.id, { mailboxIds: target }, source.accountId);
    }
    for (const e of trashed) {
      patchCache(e.id, {
        mailboxIds: trashTargetFor(e),
        ...(markReadIds.has(e.id) && !leftUnread.has(e.id) ? { keywords: markReadPatch } : {}),
      }, source.accountId);
    }

    set({ emails: rowsWithout(state, [...destroyed, ...left.map((item) => item.email), ...trashed]) });

    // Only the moved-to-trash and removed-from-folder items are recoverable;
    // destroyed ones are gone.
    const recoverable = [...trashed, ...left.map((item) => item.email)];
    if (recoverable.length > 0) {
      set({
        pendingUndo: {
          kind: 'delete',
          label: trashed.length === 0
            ? (left.length === 1
              ? t('email_list.removed_from_folder', 'Removed from folder')
              : t('email_list.removed_from_folder_count', `${left.length} emails removed from folder`, { count: left.length }))
            : (recoverable.length === 1
              ? t('email_list.moved_to_trash', 'Email moved to Trash')
              : t('email_list.moved_to_trash_count', `${recoverable.length} emails moved to Trash`, { count: recoverable.length })),
          createdAt: Date.now(),
          accountId: source.accountId,
          items: recoverable.map((e) => ({
            email: e, originalMailboxIds: { ...e.mailboxIds },
            markedRead: markReadIds.has(e.id) && !leftUnread.has(e.id),
          })),
        },
      });
    }
    if (refusal) throw refusal;
  },

  setKeywordForEmails: async (emailIds, token, on, viewed, options) => {
    const state = get();
    const { targets, listed } = actionTargets(state, emailIds, viewed);
    if (targets.length === 0) return;
    const undoGroup = options?.undoGroup;
    // The list's changes get an Undo; the viewer's only from its tag sheet.
    const offersUndo = (!viewed || !!undoGroup) && keywordUndoLabel(token, on, targets.length) !== null;
    // While this change is on its way the bar must not still offer the
    // previous one's Undo: tapping it right after a star undid the tag set
    // before, and the star stayed.
    const before = get().pendingUndo;
    if (offersUndo && before && !(undoGroup && before.undoGroup === undoGroup)) set({ pendingUndo: null });
    // One Email/set per account the selection spans (#1082); the viewer's
    // message goes to the account it names.
    const groups = viewed ? [{ accountId: viewed.accountId, emails: targets }] : groupByAccount(state, targets);
    const patch = { [token]: on ? true : null };
    // Messages the server refused, as `${account}:${id}`: they keep their
    // keywords here, and the first refusal is thrown once the rest is shown.
    const refused = new Set<string>();
    const refusedKey = (accountId: string | undefined, id: string) => `${accountId ?? ''}:${id}`;
    let refusal: unknown = null;
    await applyOrQueueBatch(
      groups.flatMap(({ accountId, emails }) => emails.map((e): OutboxOp => ({
        kind: 'keywords',
        emailId: e.id,
        accountId,
        patch,
      }))),
      async () => {
        // Every account the selection spans gets its write: one that refuses
        // (a read-only share) leaves the others done.
        const stay = stayInLogin(jmapClient);
        for (const { accountId, emails } of groups) {
          const ids = emails.map((e) => e.id);
          try {
            stay();
            await patchKeywordsForEmails(ids, patch, accountId);
          } catch (err) {
            // A lost connection queues the whole batch instead.
            if (isTransientNetworkError(err)) throw err;
            refusal ??= err;
            for (const id of failedIdsOf(err) ?? ids) refused.add(refusedKey(accountId, id));
          }
        }
      },
    );
    if (!sameLogin(state)) {
      if (refusal) throw refusal;
      return;
    }
    const written = groups.map(({ accountId, emails }) => ({
      accountId,
      emails: emails.filter((e) => !refused.has(refusedKey(accountId, e.id))),
    }));
    const touched = new Set(listed ? written.flatMap(({ emails }) => emails.map(rowKeyOf)) : []);
    set({
      emails: get().emails.map((e) =>
        touched.has(rowKeyOf(e)) ? { ...e, keywords: applyKeywordPatch(e.keywords, patch) } : e,
      ),
      // Reading inside Unread, unstarring inside Starred or untagging inside
      // that tag's view keeps the rows until it's re-opened.
      ...(listed && leavesView(state.filters, token, on)
        ? { retainedIds: retain(get().retainedIds, [...touched]) }
        : {}),
    });
    for (const { accountId, emails } of written) {
      for (const e of emails) patchCache(e.id, { keywords: patch }, accountId);
    }
    // Undo for a read, star or tag change from the list, or a tag change in
    // the viewer's tag sheet (webmail lib/email-action-toast.ts
    // setSelectionTagWithUndo): each message gets back the keyword it had.
    // The reader's own star and read toggles get no bar.
    const changed = written.flatMap(({ accountId, emails }) => emails.map((email) => ({ email, accountId })));
    const label = offersUndo && changed.length > 0 ? keywordUndoLabel(token, on, changed.length) : null;
    if (label) {
      const items: UndoEntry['items'] = changed.map(({ email, accountId }) => ({
        email,
        originalMailboxIds: { ...email.mailboxIds },
        originalKeywords: { ...email.keywords },
        accountId,
        ...(listed ? {} : { unlisted: true }),
      }));
      const current = get().pendingUndo;
      const joined = undoGroup && current?.kind === 'keywords' && current.undoGroup === undoGroup
        ? joinKeywordUndo(current, items, patch)
        : { keywordPatch: patch, items };
      set({
        pendingUndo: {
          kind: 'keywords',
          label,
          createdAt: Date.now(),
          ...(undoGroup ? { undoGroup } : {}),
          ...joined,
        },
      });
    }
    if (refusal) throw refusal;
  },

  releaseUndoGroup: (undoGroup) => {
    const entry = get().pendingUndo;
    if (!entry || entry.undoGroup !== undoGroup) return;
    const { undoGroup: _done, ...rest } = entry;
    set({ pendingUndo: { ...rest, createdAt: Date.now() } });
  },

  undoLast: async () => {
    const state = get();
    const entry = state.pendingUndo;
    if (!entry) return;
    set({ pendingUndo: null });

    // A read, star or tag change: only those keywords go back; the messages
    // stay in whatever folder they are in now.
    if (entry.kind === 'keywords') {
      const keywordPatch = entry.keywordPatch ?? {};
      const undo = entry.items.map((it) => ({
        id: it.email.id,
        key: rowKeyOf(it.email),
        accountId: it.accountId ?? entry.accountId,
        listed: !it.unlisted,
        patch: revertKeywordPatch(keywordPatch, it.originalKeywords),
      }));
      const accounts = new Set(undo.map((u) => u.accountId));
      const refusals = collectRefusals();
      try {
        await applyOrQueueBatch(
          undo.map((u): OutboxOp => ({ kind: 'keywords', emailId: u.id, accountId: u.accountId, patch: u.patch })),
          async () => {
            const stay = stayInLogin(jmapClient);
            for (const account of accounts) {
              stay();
              const updates = undo.filter((u) => u.accountId === account).map(({ id, patch }) => ({ id, patch }));
              await refusals.run(account, updates.map((u) => u.id), () => patchKeywordsPerEmail(updates, account));
            }
          },
        );
      } catch (err) {
        set({ error: err instanceof Error ? err.message : t('email_list.undo_failed', 'Undo failed') });
        return;
      }
      if (refusals.first) {
        set({ error: refusals.first instanceof Error ? refusals.first.message : t('email_list.undo_failed', 'Undo failed') });
      }
      if (!sameLogin(state)) return;
      const undone = undo.filter((u) => !refusals.has(u.accountId, u.id));
      const byKey = new Map(undone.filter((u) => u.listed).map((u) => [u.key, u.patch]));
      set({
        emails: get().emails.map((e) => {
          const patch = byKey.get(rowKeyOf(e));
          return patch ? { ...e, keywords: applyKeywordPatch(e.keywords, patch) } : e;
        }),
      });
      for (const u of undone) {
        patchCache(u.id, { keywords: u.patch }, u.accountId);
        // The open viewer reads the message from the detail cache.
        const held = peekDetail(u.id, u.accountId);
        if (held) patchDetail(u.id, u.accountId, { keywords: applyKeywordPatch(held.keywords, u.patch) });
      }
      return;
    }

    const { emails, mailboxes } = state;
    const listedId = listedMailboxId(state);
    const shown = new Set(emails.map(rowKeyOf));
    const back = (it: UndoEntry['items'][number]) => ({
      ...it.email,
      mailboxIds: it.originalMailboxIds,
      ...(it.originalKeywords ? { keywords: it.originalKeywords } : {}),
    });
    const spanned = entry.items.filter((it) => it.email.jmapAccountId);
    let restored: Email[] = [];
    if (spanned.length > 0) {
      if (spansAccounts(get())) restored = spanned.filter((it) => !shown.has(rowKeyOf(it.email))).map(back);
    } else if (listedId && entry.accountId === currentAccountId(state)) {
      const currentRawId = rawMailboxId(mailboxes, listedId);
      restored = entry.items
        .filter((it) => it.originalMailboxIds[currentRawId] && !shown.has(rowKeyOf(it.email)))
        .map(back);
    }
    const restoredKeys = new Set(restored.map(rowKeyOf));
    if (restored.length > 0) {
      set({
        emails: [...restored, ...emails].sort(listComparator(get())),
        lastRestored: { keys: [...restoredKeys], at: Date.now() },
      });
    }

    // An action on a list spanning accounts is undone in each item's account.
    const accountOf = (it: UndoEntry['items'][number]) => it.accountId ?? entry.accountId;
    const byAccount = new Map<string, { accountId?: string; items: UndoEntry['items'] }>();
    for (const it of entry.items) {
      const accountId = accountOf(it);
      const group = byAccount.get(accountId ?? '');
      if (group) group.items.push(it);
      else byAccount.set(accountId ?? '', { accountId, items: [it] });
    }
    let reached!: () => void;
    // Chained: an undo started while another is still out must not let a
    // following action overtake the first one.
    const thisUndo = new Promise<void>((resolve) => { reached = resolve; });
    undoReachedServer = Promise.all([undoReachedServer, thisUndo]).then(() => undefined);
    const moves = collectRefusals();
    const keywords = collectRefusals();
    try {
      await applyOrQueueBatch(
        entry.items.map((it): OutboxOp => ({
          kind: 'mailboxes',
          emailId: it.email.id,
          accountId: accountOf(it),
          mailboxIds: it.originalMailboxIds,
        })),
        async () => {
          const stay = stayInLogin(jmapClient);
          for (const { accountId, items } of byAccount.values()) {
            stay();
            await moves.run(accountId, items.map((it) => it.email.id), () => restoreEmailMailboxes(
              items.map((it) => ({ id: it.email.id, mailboxIds: it.originalMailboxIds })),
              accountId,
            ));
          }
        },
      );
      // Restore the spam flags or just the read flag set on the way to Trash.
      const keywordPatch = entry.keywordPatch;
      const backAgain = entry.items.filter((it) => !moves.has(accountOf(it), it.email.id));
      const keywordUndo = keywordPatch
        ? backAgain.map((it) => ({
          id: it.email.id,
          accountId: accountOf(it),
          patch: revertKeywordPatch(keywordPatch, it.originalKeywords),
        }))
        : backAgain.filter((it) => it.markedRead).map((it) => ({
          id: it.email.id, accountId: accountOf(it), patch: { $seen: null } as KeywordPatch,
        }));
      if (keywordUndo.length > 0) {
        await applyOrQueueBatch(
          keywordUndo.map((u): OutboxOp => ({
            kind: 'keywords',
            emailId: u.id,
            accountId: u.accountId,
            patch: u.patch,
          })),
          async () => {
            const stay = stayInLogin(jmapClient);
            for (const { accountId } of byAccount.values()) {
              const updates = keywordUndo.filter((u) => u.accountId === accountId).map(({ id, patch }) => ({ id, patch }));
              if (updates.length === 0) continue;
              stay();
              await keywords.run(accountId, updates.map((u) => u.id), () => patchKeywordsPerEmail(updates, accountId));
            }
          },
          state.activeAccountId,
        );
      }
      const refusal = moves.first ?? keywords.first;
      if (refusal) set({ error: refusal instanceof Error ? refusal.message : t('email_list.undo_failed', 'Undo failed') });
      if (!sameLogin(state)) return;
      const notBack = new Set(
        entry.items.filter((it) => !backAgain.includes(it)).map((it) => rowKeyOf(it.email)).filter((key) => restoredKeys.has(key)),
      );
      if (notBack.size > 0) set({ emails: get().emails.filter((e) => !notBack.has(rowKeyOf(e))) });
      const undoById = new Map(
        keywordUndo.filter((u) => !keywords.has(u.accountId, u.id)).map((u) => [`${u.accountId ?? ''}:${u.id}`, u.patch]),
      );
      for (const it of backAgain) {
        const patch = undoById.get(`${accountOf(it) ?? ''}:${it.email.id}`);
        patchCache(it.email.id, {
          mailboxIds: it.originalMailboxIds,
          ...(patch ? { keywords: patch } : {}),
        }, accountOf(it));
      }
    } catch (err) {
      set({
        ...(sameLogin(state) ? { emails: get().emails.filter((e) => !restoredKeys.has(rowKeyOf(e))) } : {}),
        error: err instanceof Error ? err.message : t('email_list.undo_failed', 'Undo failed'),
      });
    } finally {
      reached();
    }

  },

  clearUndo: () => set({ pendingUndo: null }),

  searchEmails: async (query) => {
    // Search the account whose folder is open, so a shared mailbox searches
    // its own messages rather than the user's.
    const owner = currentAccountId(get());
    const ids = await apiSearchEmails(query, undefined, 30, owner);
    if (ids.length === 0) return [];
    return fetchEmails(ids, owner);
  },

  reset: () => {
    clearTimeout(listRetry);
    listRetry = undefined;
    provisionRetried.clear();
    localFolderPages.clear();
    set({
      mailboxes: [],
      mailboxState: undefined,
      emailStates: {},
      currentMailboxId: null,
      mailboxSnapshots: {},
      emails: [],
      totalEmails: 0,
      queryState: undefined,
      loading: false,
      error: null,
      searchQuery: '',
      filters: {},
      retainedIds: [],
      threadCounts: {},
      accountErrors: {},
      lastRestored: null,
    });
  },
    }),
    {
      // Persist the per-account caches and the active view so the UI can
      // render instantly on re-open / account switch, before the JMAP
      // session has finished restoring. auth-store triggers a background
      // refresh once the session is ready.
      name: 'email-cache',
      storage: createPersistStorage(),
      version: 2,
      // v0 → v1: drop every cached queryState. Pre-v1 builds could persist a
      // search-result list next to the base view's queryState, and the
      // incremental sync path would then "confirm" those search results as
      // the whole mailbox and bake them into the snapshot (issue #10).
      // Without a queryState the next refresh does a full re-query, which
      // rebuilds any poisoned window from the server.
      //
      // v1 → v2: the single `emailState` became `emailStates`, keyed per JMAP
      // account so shared (group account) folders track their own. The old
      // token is dropped; the next refresh re-primes it from Email/get.
      migrate: (persisted, version) => {
        const s = persisted as Pick<
          EmailState,
          'accountSnapshots' | 'mailboxSnapshots' | 'queryState'
        > & Record<string, unknown>;

        const dropEmailState = (input: Record<string, unknown>): Record<string, unknown> => {
          const { emailState: _drop, ...rest } = input;
          return { ...rest, emailStates: {} };
        };

        if (version >= 2) return persisted as EmailState;
        if (version >= 1) {
          const accountSnapshots: Record<string, AccountSnapshot> = {};
          for (const [id, acc] of Object.entries(s.accountSnapshots ?? {})) {
            accountSnapshots[id] = dropEmailState(
              acc as unknown as Record<string, unknown>,
            ) as unknown as AccountSnapshot;
          }
          return { ...dropEmailState(s), accountSnapshots } as unknown as EmailState;
        }

        const stripQueryStates = (
          snaps: Record<string, MailboxSnapshot> | undefined,
        ): Record<string, MailboxSnapshot> =>
          Object.fromEntries(
            Object.entries(snaps ?? {}).map(([id, snap]) => [
              id,
              { ...snap, queryState: undefined },
            ]),
          );
        const accountSnapshots: Record<string, AccountSnapshot> = {};
        for (const [id, acc] of Object.entries(s.accountSnapshots ?? {})) {
          accountSnapshots[id] = dropEmailState({
            ...acc,
            mailboxSnapshots: stripQueryStates(acc.mailboxSnapshots),
          }) as unknown as AccountSnapshot;
        }
        return {
          ...dropEmailState(s),
          accountSnapshots,
          mailboxSnapshots: stripQueryStates(s.mailboxSnapshots),
          queryState: undefined,
        } as unknown as EmailState;
      },
      // The active view is stored the way an account switch tucks it away,
      // so its folder is in the row once and `merge` rebuilds `emails` from
      // it. Bounded so Android can still read the row back. Memoised on
      // everything `snapshotFromActive` reads, so a set() that only flips
      // `loading` or `error` isn't written.
      partialize: memoizeSlice(
        (state: EmailState) => [
          state.accountSnapshots, state.activeAccountId, state.mailboxes, state.mailboxState,
          state.emailStates, state.currentMailboxId, state.mailboxSnapshots, state.emails,
          state.totalEmails, state.queryState, state.searchQuery, state.filters,
        ],
        (state): PersistedEmailCache => boundEmailCache({
          accountSnapshots: state.accountSnapshots,
          activeAccountId: state.activeAccountId,
          ...snapshotFromActive(state),
        }),
      ),
      merge: (persisted, current) => {
        if (!persisted) return current;
        const cache = persisted as PersistedEmailCache;
        return { ...current, ...cache, ...viewFromSnapshot(coldStartView(cache)) };
      },
    },
  ),
);

// The folder syncs of an account on their way, joined (not queued behind).
function mailboxSyncsRunning(activeAccountId: string): Promise<void> | null {
  const running = [`${activeAccountId}:mailboxes`, `${activeAccountId}:shared-mailboxes`]
    .map((key) => inflightRefresh.get(key))
    .filter((p): p is Promise<void> => !!p);
  return running.length > 0 ? Promise.all(running).then(() => undefined) : null;
}

// The push filter needs the Junk folders of every account: hand it this list
// instead of letting it fetch its own (see lib/mailbox-source).
provideLoadedMailboxes(async (accountId) => {
  if (useEmailStore.getState().activeAccountId !== accountId) return null;
  await (mailboxSyncsRunning(accountId) ?? useEmailStore.getState().ensureMailboxes());
  const { mailboxes, activeAccountId } = useEmailStore.getState();
  return activeAccountId === accountId && mailboxes.length > 0 ? mailboxes : null;
});

// Copy-then-delete across accounts (webmail `crossAccountMoveEmails`, 1.7.2):
// download each message's blob from the source account, upload it to the
// target account, Email/import it into the target folder with its keywords,
// then destroy the original. Online only — there is no idempotent replay.
// `login` is the one the move was made in: it stops when the app goes to
// another, where the own account and the folder ids are different ones.
async function crossAccountMove(targets: Email[], from: MailboxRef, to: MailboxRef, login: string | null): Promise<void> {
  if (!useNetworkStore.getState().online || !jmapClient.isConnected) {
    throw new Error(t('email_list.cross_account_move_offline', 'Moving between accounts needs a connection'));
  }
  const stay = stayInLogin(jmapClient, login);
  const { uploadBytes } = await import('../api/blob');
  for (const e of targets) {
    stay();
    const full = e.blobId ? e : await getFullEmail(e.id, from.accountId);
    if (!full.blobId) throw new Error('Message has no blob');
    stay();
    const bytes = await jmapClient.fetchBlobArrayBuffer(full.blobId, undefined, 'message/rfc822', from.accountId);
    stay();
    const { blobId } = await uploadBytes(new Uint8Array(bytes), 'message/rfc822', to.accountId);
    const keywords: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(e.keywords ?? {})) if (v) keywords[k] = true;
    stay();
    await importEmailBlob(blobId, to.id, keywords, to.accountId, e.receivedAt);
    stay();
    await apiDestroyEmails([e.id], from.accountId);
  }
}

type SpanningAction = 'archive' | 'delete' | 'spam' | 'notSpam' | 'move';

// Archive / delete / spam / move rows of a list that spans accounts (#1082).
// Each row is filed into a folder of its own account (a group message can't
// go to the user's Archive or Trash) and leaves every folder it is in: the
// list is not one folder it could be taken out of. `move` goes to the picked
// folder, copying across accounts when it is another account's. One undo
// covers all accounts.
async function fileAcrossAccounts(
  state: EmailState,
  action: SpanningAction,
  targets: Email[],
  toMailboxId?: string,
): Promise<void> {
  const get = useEmailStore.getState;
  const set = useEmailStore.setState;
  const settings = useSettingsStore.getState();
  const to = toMailboxId ? refFor(state.mailboxes, toMailboxId) : undefined;
  const ops: OutboxOp[] = [];
  // Each server write with the rows it files and their account. `keeps`: a
  // row the server refuses stays where it is (a move); a refused keyword
  // patch (marking read on the way to Trash) still lets the row go.
  const runs: Array<{ run: () => Promise<unknown>; accountId?: string; ids: string[]; keeps: boolean }> = [];
  // `withPatch` is false for a row whose keyword patch the server refused.
  const cacheUpdates: Array<{ key: string; apply: (withPatch: boolean) => void }> = [];
  const items: UndoEntry['items'] = [];
  const gone: Array<{ email: Email; key: string }> = [];
  const keyOf = (accountId: string | undefined, id: string) => `${accountId ?? ''}:${id}`;
  // Rows a server refused to file (see the runs below), by `keyOf`.
  const refused = new Set<string>();
  const copies: Array<{ accountId?: string; emails: Email[] }> = [];
  let missing: string | null = null;
  let refreshFolders = false;
  const keywordPatch: KeywordPatch | undefined =
    action === 'spam' ? { $junk: true, $notjunk: null, ...(settings.deleteAction === 'trash-and-read' ? { $seen: true } : {}) }
      : action === 'notSpam' ? { $junk: null, $notjunk: true }
        : undefined;

  // Replace each row's folders with `destId`, keeping undo and cache in step.
  const fileInto = (accountId: string | undefined, rows: Email[], destId: string, patch?: KeywordPatch) => {
    const mailboxIds = { [destId]: true };
    for (const e of rows) {
      ops.push({ kind: 'mailboxes', emailId: e.id, accountId, mailboxIds });
      if (patch) ops.push({ kind: 'keywords', emailId: e.id, accountId, patch });
      items.push({
        email: e,
        originalMailboxIds: { ...e.mailboxIds },
        ...(keywordPatch ? { originalKeywords: { ...e.keywords } } : {}),
        markedRead: action === 'delete' && !!patch?.$seen,
        accountId,
      });
      cacheUpdates.push({
        key: keyOf(accountId, e.id),
        apply: (withPatch) => patchCache(e.id, { mailboxIds, ...(patch && withPatch ? { keywords: patch } : {}) }, accountId),
      });
      gone.push({ email: e, key: keyOf(accountId, e.id) });
    }
  };

  for (const { accountId, emails } of groupByAccount(state, targets)) {
    const mailboxes = accountMailboxes(state.mailboxes, accountId);
    const ids = (rows: Email[]) => rows.map((e) => e.id);
    if (action === 'archive') {
      const archive = findArchiveMailbox(mailboxes);
      if (!archive) {
        missing = t('email_list.no_archive_folder', 'Could not find an Archive folder on the server.');
        continue;
      }
      const archiveId = archive.originalId ?? archive.id;
      const rows = emails.filter((e) => !e.mailboxIds?.[archiveId]);
      const mode = settings.archiveMode;
      for (const e of rows) {
        ops.push({ kind: 'archive', emailId: e.id, accountId, archiveMailboxId: archiveId, mode, receivedAt: e.receivedAt });
        items.push({ email: e, originalMailboxIds: { ...e.mailboxIds }, accountId });
        cacheUpdates.push({ key: keyOf(accountId, e.id), apply: () => patchCache(e.id, { mailboxIds: { [archiveId]: true } }, accountId) });
        gone.push({ email: e, key: keyOf(accountId, e.id) });
      }
      if (rows.length > 0) {
        runs.push({
          run: () => apiArchiveEmails(
            rows.map((e) => ({ id: e.id, receivedAt: e.receivedAt })),
            archiveId,
            mode,
            toRawMailboxes(mailboxes),
            accountId,
          ),
          accountId,
          ids: ids(rows),
          keeps: true,
        });
        if (mode !== 'single') refreshFolders = true;
      }
    } else if (action === 'delete') {
      const trash = findTrashMailbox(mailboxes);
      const plan = partitionDelete(emails, deletePolicyFor(mailboxes, {
        viewedMailboxId: null,
        deleteAction: settings.deleteAction,
        permanentlyDeleteJunk: settings.permanentlyDeleteJunk,
      }));
      const destroy = plan.forever;
      const toTrash = plan.trash;
      if (destroy.length > 0) {
        for (const e of destroy) {
          ops.push({ kind: 'destroy', emailId: e.id, accountId });
          cacheUpdates.push({ key: keyOf(accountId, e.id), apply: () => dropFromCache([e.id], accountId) });
          gone.push({ email: e, key: keyOf(accountId, e.id) });
        }
        runs.push({ run: () => apiDestroyEmails(ids(destroy), accountId), accountId, ids: ids(destroy), keeps: true });
      }
      if (toTrash.length > 0 && !trash) {
        missing = t('email_list.no_trash_folder', 'Could not find a Trash folder on the server. Please check your mailbox configuration.');
      } else if (toTrash.length > 0 && trash) {
        const trashId = trash.originalId ?? trash.id;
        // "Move to Trash and mark as read" (#323).
        const unread = settings.deleteAction === 'trash-and-read' ? toTrash.filter((e) => !e.keywords?.$seen) : [];
        const read = new Set(unread);
        for (const e of toTrash) fileInto(accountId, [e], trashId, read.has(e) ? { $seen: true } : undefined);
        runs.push({
          run: () => restoreEmailMailboxes(toTrash.map((e) => ({ id: e.id, mailboxIds: { [trashId]: true } })), accountId),
          accountId,
          ids: ids(toTrash),
          keeps: true,
        });
        if (unread.length > 0) {
          runs.push({
            // Runs after the move: a row the server refused to move stays
            // where it is, unread, as in the single-account delete.
            run: async () => {
              const moved = ids(unread).filter((id) => !refused.has(keyOf(accountId, id)));
              if (moved.length > 0) await patchKeywordsForEmails(moved, { $seen: true }, accountId);
            },
            accountId,
            ids: ids(unread),
            keeps: false,
          });
        }
      }
    } else if (action === 'spam' || action === 'notSpam') {
      const dest = action === 'spam' ? findJunkMailbox(mailboxes) : mailboxes.find((m) => m.role === 'inbox');
      if (!dest) {
        if (action === 'spam') missing = t('email_list.no_junk_folder', 'Could not find a Spam/Junk folder on the server.');
        continue;
      }
      const destId = dest.originalId ?? dest.id;
      fileInto(accountId, emails, destId, keywordPatch);
      runs.push({
        run: () => (action === 'spam'
          ? apiMarkAsSpam(ids(emails), destId, accountId, { markRead: settings.deleteAction === 'trash-and-read' })
          : apiUndoSpam(ids(emails), destId, accountId)),
        accountId,
        ids: ids(emails),
        keeps: true,
      });
    } else if (to) {
      if (to.accountId !== accountId) {
        copies.push({ accountId, emails });
        continue;
      }
      const rows = emails.filter((e) => {
        const current = Object.keys(e.mailboxIds ?? {}).filter((id) => e.mailboxIds[id]);
        return !(current.length === 1 && current[0] === to.id);
      });
      if (rows.length === 0) continue;
      fileInto(accountId, rows, to.id);
      runs.push({
        run: () => restoreEmailMailboxes(rows.map((e) => ({ id: e.id, mailboxIds: { [to.id]: true } })), accountId),
        accountId,
        ids: ids(rows),
        keeps: true,
      });
    }
  }

  // The server refuses messages one by one and applies the rest, and one
  // account may refuse what another takes (a read-only share): the refused
  // rows stay, the others are filed, and the first refusal is reported once
  // the list shows the rest. Before, one refused message kept every row.
  const unpatched = new Set<string>();
  let refusal: unknown = null;
  if (ops.length > 0) {
    const { queued } = await applyOrQueueBatch(ops, async () => {
      const stay = stayInLogin(jmapClient);
      for (const { run, accountId, ids, keeps } of runs) {
        try {
          stay();
          await run();
        } catch (err) {
          // A lost connection queues the whole batch instead.
          if (isTransientNetworkError(err)) throw err;
          const failed = (failedIdsOf(err) ?? ids).map((id) => keyOf(accountId, id));
          if (keeps) {
            refusal ??= err;
            for (const key of failed) refused.add(key);
          } else {
            for (const key of failed) unpatched.add(key);
          }
        }
      }
    });
    // Year/month archiving may have created folders.
    if (refreshFolders && !queued) void get().fetchMailboxes();
  }
  for (const copy of copies) {
    try {
      await crossAccountMove(copy.emails, { accountId: copy.accountId, id: '' }, to!, state.activeAccountId);
      gone.push(...copy.emails.map((email) => ({ email, key: keyOf(copy.accountId, email.id) })));
      if (sameLogin(state)) dropFromCache(copy.emails.map((e) => e.id), copy.accountId);
    } catch (err) {
      missing = err instanceof Error ? err.message : t('notifications.move_failed', 'Move failed');
    }
  }
  if (!sameLogin(state)) {
    if (refusal) throw refusal;
    if (missing) throw new Error(missing);
    return;
  }
  for (const { key, apply } of cacheUpdates) if (!refused.has(key)) apply(!unpatched.has(key));
  for (const it of items) if (unpatched.has(keyOf(it.accountId, it.email.id))) it.markedRead = false;
  if (refused.size > 0) {
    const filed = items.filter((it) => !refused.has(keyOf(it.accountId, it.email.id)));
    items.length = 0;
    items.push(...filed);
  }

  const filedRows = gone.filter(({ key }) => !refused.has(key)).map(({ email }) => email);
  const count = items.length;
  const targetName = toMailboxId ? mailboxPath(state.mailboxes, toMailboxId) : undefined;
  const label = action === 'archive'
    ? (count === 1 ? t('notifications.email_archived', 'Email archived') : t('email_list.emails_archived_count', `${count} emails archived`, { count }))
    : action === 'delete'
      ? (count === 1 ? t('email_list.moved_to_trash', 'Email moved to Trash') : t('email_list.moved_to_trash_count', `${count} emails moved to Trash`, { count }))
      : action === 'spam'
        ? (count === 1 ? t('email_list.marked_as_spam', 'Marked as spam') : t('email_list.marked_as_spam_count', `${count} emails marked as spam`, { count }))
        : action === 'notSpam'
          ? (count === 1 ? t('email_list.marked_not_spam', 'Marked as not spam') : t('email_list.marked_not_spam_count', `${count} emails marked as not spam`, { count }))
          : targetName
            ? (count === 1
              ? t('notifications.moved_to_mailbox', `Email moved to ${targetName}`, { mailbox: targetName })
              : t('email_list.emails_moved_to', `${count} emails moved to ${targetName}`, { count, mailbox: targetName }))
            : (count === 1
              ? t('notifications.email_moved', 'Email moved')
              : t('notifications.emails_moved', `${count} emails moved`, { count }));
  set({
    emails: rowsWithout(state, filedRows),
    ...(count > 0
      ? {
        pendingUndo: {
          kind: action === 'notSpam' ? 'spam' : action,
          label,
          createdAt: Date.now(),
          ...(keywordPatch ? { keywordPatch } : {}),
          items,
        },
      }
      : {}),
    ...(missing ? { error: missing } : {}),
  });
  if (refusal) throw refusal;
}

// ── Refresh implementations (wrapped by coalesceRefresh above) ─────────

function retain(current: string[], ids: string[]): string[] {
  const set = new Set(current);
  for (const id of ids) set.add(id);
  return [...set];
}

// Whether setting `token` to `on` makes a row stop matching the open Unread,
// Starred or tag view (the rows are then retained, like markRead/toggleStar).
function leavesView(filters: EmailFilters, token: string, on: boolean): boolean {
  if (!on && filters.keyword === token) return true;
  if (token === '$seen') return filters.isUnread === on;
  if (token === '$flagged') return filters.isStarred !== undefined && filters.isStarred !== on;
  return false;
}

/** "Parent / Child" path of a folder for toasts, like the webmail (1.5.0). */
function mailboxPath(mailboxes: Mailbox[], mailboxId: string): string | undefined {
  const byId = new Map(mailboxes.map((m) => [m.id, m]));
  let node = byId.get(mailboxId);
  if (!node) return undefined;
  const parts = [node.name];
  let guard = 0;
  while (node?.parentId && guard++ < 16) {
    node = byId.get(node.parentId);
    if (node) parts.unshift(node.name);
  }
  return parts.join(' / ');
}

// Pages of Mailbox/changes one folder sync follows before it reads the whole
// folder list instead, which takes one request whatever changed.
const MAX_MAILBOX_CHANGE_ROUNDS = 5;

async function fetchMailboxesImpl(activeAccountId: string): Promise<void> {
  const get = useEmailStore.getState;
  const set = useEmailStore.setState;
    const prevState = ownMailboxes(get().mailboxes).length > 0 ? get().mailboxState : undefined;
    // Swap in a freshly-synced set of own folders while leaving the shared
    // (group account) ones alone, and vice versa — the two are fetched by
    // separate calls and must not clobber each other.
    const replaceOwn = (own: Mailbox[], mailboxState?: string) => {
      set({
        mailboxes: [...own, ...get().mailboxes.filter((m) => m.isShared)],
        ...(mailboxState !== undefined ? { mailboxState } : {}),
      });
    };

    try {
      // Incremental path: ask for just what changed since last time. The
      // server caps one answer (hasMoreChanges; Stalwart at 5000 changes),
      // so follow its newState page by page, storing each page's state as it
      // is applied: asking again from the old state got the same first page
      // back forever. Fall through to a full refetch when the server can't
      // compute the diff, when a page doesn't move the state on, after
      // MAX_MAILBOX_CHANGE_ROUNDS pages, or with no previous state to compare
      // against.
      let syncedOwn = false;
      let sinceState = prevState;
      for (let round = 0; sinceState && round < MAX_MAILBOX_CHANGE_ROUNDS; round++) {
        const changes = await getMailboxChanges(sinceState);
        // Bail if the user switched accounts during the await — anything we
        // set() now would land in the wrong account's bucket.
        if (get().activeAccountId !== activeAccountId) return;
        // null → cannotCalculateChanges. Fall through to full.
        if (!changes) break;
        // No changes at all — keep the cached list, just bump the state.
        if (
          changes.created.length === 0 &&
          changes.updated.length === 0 &&
          changes.destroyed.length === 0
        ) {
          set({ mailboxState: changes.newState });
        } else {
          const toFetch = [...changes.created, ...changes.updated];
          const fetched = changes.fetched
            ?? (toFetch.length > 0 ? (await getMailboxesByIds(toFetch)).list : []);
          if (get().activeAccountId !== activeAccountId) return;
          const destroyed = new Set(changes.destroyed);
          const byId = new Map<string, Mailbox>();
          for (const m of get().mailboxes) {
            if (!m.isShared) byId.set(m.id, m);
          }
          for (const m of fetched) byId.set(m.id, m);
          for (const id of destroyed) byId.delete(id);
          replaceOwn(Array.from(byId.values()), changes.newState);
        }
        if (!changes.hasMoreChanges) {
          syncedOwn = true;
          break;
        }
        if (!changes.newState || changes.newState === sinceState) break;
        sinceState = changes.newState;
      }

      if (!syncedOwn) {
        const { list, state } = await getMailboxesWithState();
        if (get().activeAccountId !== activeAccountId) return;
        replaceOwn(list, state);
      }
    } catch (err) {
      console.warn('[email-store] fetchMailboxes failed:', err);
      if (get().activeAccountId !== activeAccountId) return;
      // Don't overwrite the cached list on a transient failure — the user
      // can still navigate folders. Only surface the error when we have no
      // personal mailboxes at all to show.
      if (ownMailboxes(get().mailboxes).length === 0) {
        set({ error: err instanceof Error ? err.message : 'Failed to load mailboxes' });
      }
    }

  // Stalwart provisions the system folders lazily on first login (#217): an
  // empty or failed first Mailbox/get gets one automatic retry after ~2 s.
  if (ownMailboxes(get().mailboxes).length === 0 && !provisionRetried.has(activeAccountId)) {
    provisionRetried.add(activeAccountId);
    setTimeout(() => {
      if (get().activeAccountId === activeAccountId && ownMailboxes(get().mailboxes).length === 0) {
        void get().fetchMailboxes();
      }
    }, 2000);
  }
}

// Shared/group accounts have their own Mailbox state tokens, and there are
// only ever a handful of them, so they're re-read in full rather than diffed.
// Failing to reach one must not lose the own folders, nor its own: they are
// shown as they were until it answers again.
async function fetchSharedMailboxesImpl(activeAccountId: string): Promise<void> {
  const get = useEmailStore.getState;
  try {
    const failed = new Set<string>();
    let shared = await getSharedMailboxes((accountId) => failed.add(accountId));
    if (get().activeAccountId !== activeAccountId) return;
    const shown = get().mailboxes.filter((m) => m.isShared);
    const kept = shown.filter((m) => !!m.accountId && failed.has(m.accountId));
    if (kept.length > 0) {
      // Each account stays where it was in the sidebar.
      const order = [...new Set([...shown, ...shared].map((m) => m.accountId))];
      shared = [...shared, ...kept].sort((a, b) => order.indexOf(a.accountId) - order.indexOf(b.accountId));
    }
    useEmailStore.setState({ mailboxes: [...get().mailboxes.filter((m) => !m.isShared), ...shared] });
  } catch (err) {
    console.warn('[email-store] shared mailbox fetch failed:', err);
  }
}

// The folder list is synced in two parts, each coalesced on its own: a push
// that only changed the user's own folders doesn't re-read every shared
// account's, and one that only changed a shared account's doesn't diff the
// own ones.
function syncMailboxes(activeAccountId: string, parts: { own: boolean; shared: boolean }): Promise<void> {
  const runs: Promise<void>[] = [];
  if (parts.own) {
    runs.push(coalesceRefresh(`${activeAccountId}:mailboxes`, () => fetchMailboxesImpl(activeAccountId)));
  }
  if (parts.shared) {
    runs.push(coalesceRefresh(`${activeAccountId}:shared-mailboxes`, () => fetchSharedMailboxesImpl(activeAccountId)));
  }
  return Promise.all(runs).then(() => undefined);
}

// How long a push waits for our own mail writes still in flight before it
// decides whether it is their echo: a push can overtake the write's response.
const OWN_WRITE_SETTLE_MS = 3000;

// Keywords the open folder is sorted on ($pinned always leads): changing one
// moves the row, which only a re-query can place.
function sortKeywordsFor(state: EmailState): Set<string> {
  const keywords = new Set(['$pinned']);
  for (const level of orderFor(state)) {
    const keyword = levelKeyword(level);
    if (keyword) keywords.add(keyword);
  }
  return keywords;
}

/**
 * Take a pushed Email state that only our own writes led to (their responses
 * carry the states, see api/own-writes) into the open folder's list without
 * re-reading it: the rows get what the writes did (the optimistic updates
 * mostly did already) and the list's state moves to the pushed one. False
 * when anything else changed or the writes need a re-query to show; the
 * caller refreshes then, as before.
 */
async function absorbOwnEmailWrites(pushedEmailState: string, pushedMailboxState: string | undefined): Promise<boolean> {
  await whenOwnWritesSettled(OWN_WRITE_SETTLE_MS);
  const state = useEmailStore.getState();
  const { currentMailboxId, activeAccountId } = state;
  if (!currentMailboxId || !activeAccountId || !isBaseView(state.searchQuery, state.filters)) return false;
  if (!jmapClientServesActiveAccount(activeAccountId)) return false;
  // A refresh already on its way would land with the list from before.
  if (inflightRefresh.has(`${activeAccountId}:emails`)) return false;
  const ref = refFor(state.mailboxes, currentMailboxId);
  // Only own folders: the folder count below has to be as new as the push,
  // and only the own Mailbox state is tracked.
  if (ref.accountId) return false;
  if (pushedMailboxState !== undefined && state.mailboxState !== pushedMailboxState) return false;
  const baseline = state.emailStates[currentMailboxId];
  const snap = state.mailboxSnapshots[currentMailboxId];
  if (!baseline || !snap?.queryState) return false;

  const chain = ownEmailWritesBetween(jmapClient.serverUrl ?? '', jmapClient.accountId, baseline, pushedEmailState);
  if (!chain) return false;
  const applied = applyOwnWritesToList(chain, {
    emails: state.emails,
    syncedIds: new Set(snap.emails.map((e) => e.id)),
    folderId: ref.id,
    sortKeywords: sortKeywordsFor(state),
  });
  if (!applied) return false;
  // The writes may also have taken messages we don't hold out of the folder
  // (a destroyed draft somewhere): its count tells.
  const total = state.totalEmails - applied.removed;
  const folder = state.mailboxes.find((m) => m.id === currentMailboxId);
  if (!folder || folder.totalEmails !== total) return false;

  useEmailStore.setState({
    emails: applied.emails,
    totalEmails: total,
    emailStates: withEmailState(state.emailStates, currentMailboxId, pushedEmailState),
    mailboxSnapshots: {
      ...state.mailboxSnapshots,
      [currentMailboxId]: { emails: applied.emails, total, queryState: snap.queryState },
    },
  });
  return true;
}

// Record Thread/get results as conversation sizes for the list's badges.
function withThreadCounts(counts: Record<string, number>, threads: Thread[]): Record<string, number> {
  if (threads.length === 0) return counts;
  const next = { ...counts };
  for (const th of threads) next[th.id] = th.emailIds.length;
  return next;
}

// Conversation sizes for rows no list page brought any for: restored from a
// snapshot, or added by Email/queryChanges. Fire-and-forget; the loaded-page
// count stands in until they land (and if the request fails). `all` reads
// every row's again: mail came or went outside the rows on screen (a reply
// draft saved or discarded in Drafts), which no row's own change reports.
async function fillThreadCounts(emails: Email[], accountId: string | undefined, all = false): Promise<void> {
  if (useSettingsStore.getState().disableThreading) return;
  const { threadCounts, currentMailboxId, activeAccountId } = useEmailStore.getState();
  const missing = Array.from(new Set(
    emails.map((e) => e.threadId).filter((id) => id && (all || threadCounts[id] === undefined)),
  ));
  if (missing.length === 0) return;
  try {
    const threads = await getThreads(missing, accountId);
    const now = useEmailStore.getState();
    if (now.currentMailboxId !== currentMailboxId || now.activeAccountId !== activeAccountId) return;
    useEmailStore.setState({ threadCounts: withThreadCounts(now.threadCounts, threads) });
  } catch {
    /* keep the loaded-page count */
  }
}

/**
 * The Archive folder of the account `scope()` lists, created when it has none
 * (webmail ensureArchiveMailbox, #1176): Stalwart's default folders have no
 * archive-role mailbox, so on a fresh account Archive did nothing. Made in
 * that account with the `archive` role, then the folder list is read again.
 * Undefined, with the store's error set, when it can't be made (offline, or
 * the account may not create top-level folders).
 */
export async function ensureArchiveMailbox(scope: () => Mailbox[]): Promise<Mailbox | undefined> {
  const store = useEmailStore;
  const madeIn = store.getState();
  const existing = findArchiveMailbox(scope());
  if (existing) return existing;
  const missing = () => {
    if (sameLogin(madeIn)) store.setState({ error: t('email_list.no_archive_folder', 'Could not find an Archive folder on the server.') });
    return undefined;
  };
  const sample = scope()[0];
  // No folder of that account in a loaded list: a share that was withdrawn.
  // Without its account the folder would be made among the user's own.
  if (!sample && madeIn.mailboxes.length > 0) return missing();
  const accountId = sample?.isShared ? sample.accountId : undefined;
  const mail = jmapClient.getAccountCapability?.(CAPABILITIES.MAIL, accountId) as { mayCreateTopLevelMailbox?: boolean } | undefined;
  if (mail?.mayCreateTopLevelMailbox === false) return missing();
  try {
    await createMailbox({ name: 'Archive', role: 'archive' }, accountId);
    await store.getState().fetchMailboxes();
  } catch (err) {
    console.warn('[email-store] creating the Archive folder failed', err);
    return missing();
  }
  if (!sameLogin(madeIn)) return undefined;
  return findArchiveMailbox(scope()) ?? missing();
}

/**
 * The keywords of a message imported into a folder: read, and in Drafts also
 * a draft, so it opens in the composer to be edited and sent (webmail
 * lib/file-drop/import-keywords.ts, #1535).
 */
export function importKeywords(role: string | null | undefined): Record<string, boolean> {
  return role === 'drafts' ? { $seen: true, $draft: true } : { $seen: true };
}

// The page load that set `loading`, if one did: a load whose answer is
// dropped clears the flag only while no list load has taken it over since.
let loadMoreOwner: symbol | null = null;

let listRetry: ReturnType<typeof setTimeout> | undefined;

function retryableListError(err: unknown): boolean {
  return isTransientNetworkError(err)
    || (err instanceof JMAPMethodError && ['serverFail', 'serverUnavailable'].includes(err.type))
    || (err instanceof Error && /^JMAP request failed: 5\d\d\b/.test(err.message));
}

async function refreshEmailsImpl(retryDelay = 0): Promise<void> {
  const get = useEmailStore.getState;
  const set = useEmailStore.setState;
    const state = get();
    const { currentMailboxId, searchQuery, filters, emails: existing, activeAccountId } = state;
    if (!currentMailboxId) return;
    if (!jmapClientServesActiveAccount(activeAccountId)) return;
    clearTimeout(listRetry);
    listRetry = undefined;
    loadMoreOwner = null;
    set({ loading: true, error: null });

    // A shared (group account) folder is queried against its owning account
    // with its unprefixed id; own folders resolve to no override at all.
    const ref = refFor(state.mailboxes, currentMailboxId);
    // The Email state this folder's list was last synced at: the list's own
    // baseline for Email/changes (webmail `emailListSync`).
    const emailState = state.emailStates[currentMailboxId];
    const scope = queryScope(state, ref);
    const filter = buildJmapFilter(searchQuery, filters);
    const { emailsPerPage: limit, mailSortAscending: sortAscending } =
      useSettingsStore.getState();
    const orderKey = orderFingerprint();
    let sort = await resolveSort(state, scope.accountId);
    const baseView = isBaseView(searchQuery, filters);

    // A response that lands after the user switched account/mailbox or
    // changed search/filters/sort must not overwrite the newer view.
    const viewChanged = () =>
      get().activeAccountId !== activeAccountId ||
      get().currentMailboxId !== currentMailboxId ||
      get().searchQuery !== searchQuery ||
      get().filters !== filters ||
      orderFingerprint() !== orderKey;
    if (viewChanged()) return;

    // The incremental path diffs against the *base-view* list, which lives in
    // the per-mailbox snapshot — NOT `emails`, which may still hold search or
    // filter results (right after clearing a search, or after a cold start
    // that rehydrated a persisted search-result list). Diffing against a
    // non-base list lets Email/queryChanges "confirm" the search results as
    // the whole mailbox and bakes them into the snapshot (issue #10). The
    // snapshot is only trusted when its window is plausibly complete —
    // anything shorter can't be patched incrementally and needs the full
    // re-query below to rebuild it.
    const snap = state.mailboxSnapshots[currentMailboxId];

    try {
      // Incremental sync path: requires the base unfiltered view, a known
      // queryState (so Email/queryChanges has something to diff against)
      // AND the list's Email state (so Email/changes can refresh rows it
      // already holds). Anything else — search, filter active, first-ever
      // load — falls through to a full re-query.
      if (
        baseView &&
        snap?.queryState &&
        emailState &&
        snap.emails.length >= Math.min(limit, snap.total)
      ) {
        const baseEmails = snap.emails;
        // One request: Email/queryChanges, Email/changes, and Email/get of
        // the added messages plus their threads by result reference.
        const delta = await getEmailListDelta(ref.id, snap.queryState, emailState, {
          sort,
          accountId: ref.accountId,
          threads: !useSettingsStore.getState().disableThreading,
        });
        const queryChanges = delta.queryChanges;
        if (queryChanges) {
          // What's in the visible window now: drop removed ids, then apply
          // added (id, index) entries. Newly added ids need bodies fetched.
          const removed = new Set(queryChanges.removed);
          const addedIds = queryChanges.added.map((a) => a.id);

          // Email/changes catches updates to messages already in our list
          // (e.g. another device toggled $seen) that queryChanges wouldn't
          // report. It runs from the list's own state, so changes made while
          // another folder was open are not skipped.
          let updatedIds: string[] = [];
          let destroyedExtra: string[] = [];
          let createdIds: string[] = [];
          let nextEmailState: string | undefined = emailState;
          // Drain `hasMoreChanges`: the server caps one response, so keep
          // asking from the returned state until the delta is complete
          // (bounded so a runaway server can't loop us forever). The first
          // round came with the delta.
          let since: string | undefined = emailState;
          for (let round = 0; since && round < 10; round++) {
            const ec: EmailChangesResult | null = round === 0
              ? delta.changes
              : await getEmailChanges(since, undefined, ref.accountId);
            if (!ec) {
              // cannotCalculateChanges (the state is too old, as after a
              // long spell offline): the rows held may be stale, so the
              // list is re-read below.
              nextEmailState = undefined;
              break;
            }
            updatedIds.push(...ec.updated);
            destroyedExtra.push(...ec.destroyed);
            createdIds.push(...ec.created);
            nextEmailState = ec.newState;
            since = ec.hasMoreChanges && ec.newState !== since ? ec.newState : undefined;
          }

          if (nextEmailState !== undefined) {
            // Every added id is fetched, including ones the list already
            // holds: `inMailbox` is a mutable filter, so the server reports
            // each updated message as removed and re-added, and that row has
            // to come back at its new index with fresh keywords. The delta
            // brought them unless there were more than one Email/get takes.
            // `updatedIds` refreshes rows Email/changes saw change in place;
            // only those the delta didn't bring cost another request.
            const existingById = new Map(baseEmails.map((e) => [e.id, e]));
            const brought = new Set(delta.added.map((e) => e.id));
            const idsToFetch = Array.from(new Set([
              ...(delta.addedFetched ? [] : addedIds),
              ...updatedIds.filter((id) => existingById.has(id) && !brought.has(id)),
            ]));
            let fetched: Email[] = delta.added;
            if (idsToFetch.length > 0) {
              fetched = [...fetched, ...(await getEmailsWithState(idsToFetch, ref.accountId)).list];
            }

            // Rebuild the visible window order: start with existing emails,
            // drop removed/destroyed, then splice added at their indices.
            // Added ids are dropped too, so a row the server re-adds without
            // also listing it as removed can't end up in the list twice.
            const allDestroyed = new Set([...destroyedExtra, ...removed, ...addedIds]);
            const kept = baseEmails.filter((e) => !allDestroyed.has(e.id));
            // Map updated entries onto kept array
            const fetchedById = new Map(fetched.map((e) => [e.id, e]));
            const updatedKept = kept.map((e) => fetchedById.get(e.id) ?? e);

            // Insert added entries at the indices the server gave us. Sort
            // ascending by index so each splice lands at the right offset.
            const sortedAdded = [...queryChanges.added].sort((a, b) => a.index - b.index);
            const out = [...updatedKept];
            for (const entry of sortedAdded) {
              const email = fetchedById.get(entry.id);
              // An index past the end of the loaded window belongs to a page
              // load-more hasn't fetched; clamping it onto the end would skip
              // the rows in between.
              if (!email || entry.index > out.length) continue;
              out.splice(entry.index, 0, email);
            }
            // Keep the window at what the user had scrolled to (at least one
            // page) — Email/queryChanges can push entries past the original
            // window when many were added; `total` still drives load-more.
            const trimmed = out.slice(0, Math.max(limit, baseEmails.length));

            const nextQueryState = queryChanges.newQueryState;
            // Without a total from the server, a window of at least a page
            // may go on past it.
            const nextTotal = pagingTotal(queryChanges.total, trimmed.length, trimmed.length, limit);

            if (viewChanged()) return;

            localFolderPages.delete(localFolderKey(activeAccountId, currentMailboxId));
            set({
              emails: trimmed,
              totalEmails: nextTotal,
              queryState: nextQueryState,
              emailStates: withEmailState(
                get().emailStates,
                currentMailboxId,
                nextEmailState,
              ),
              threadCounts: withThreadCounts(get().threadCounts, delta.threads),
              loading: false,
              mailboxSnapshots: {
                ...get().mailboxSnapshots,
                [currentMailboxId]: {
                  emails: trimmed,
                  total: nextTotal,
                  queryState: nextQueryState,
                },
              },
            });
            // A message destroyed, or created anywhere but in these rows,
            // may have changed the size of a conversation shown here although
            // none of its rows changed: read them all again.
            const onScreen = new Set(trimmed.map((e) => e.id));
            const cameOrWent = destroyedExtra.length > 0 || createdIds.some((id) => !onScreen.has(id));
            void fillThreadCounts(trimmed, ref.accountId, cameOrWent);
            return;
          }
        }
        // queryChanges or Email/changes === null → cannotCalculateChanges.
        // Fall through to a full re-query, which records fresh states.
      }

      // Full re-query path. Used when there's no prior queryState, when the
      // user has search/filters active (queryState only tracks the base
      // query), or when the server returned cannotCalculateChanges above.
      // One request carries the query, its messages and (for the
      // conversation badges) their threads.
      if (spansAccounts(state)) {
        // "All folders": the own and every shared account, one request (#1082).
        const page = await fetchSpanningPage(state, {}, filter, limit);
        if (viewChanged()) return;
        set({
          emails: mergeRetainedRows(get().emails, page.list, get().retainedIds),
          totalEmails: page.total,
          threadCounts: withThreadCounts(get().threadCounts, page.threads),
          accountErrors: page.errors,
          loading: false,
        });
        highlightSearchHits({ searchQuery, filters }, filter, page.list, undefined);
        return;
      }
      const threads = !useSettingsStore.getState().disableThreading;
      let queryRes: Awaited<ReturnType<typeof queryEmailPage>>;
      try {
        queryRes = await queryEmailPage(scope.mailboxId, { limit, sort, filter, accountId: scope.accountId, threads });
      } catch (err) {
        // The server refused a hasKeyword comparator (unsupportedSort): drop
        // the keyword levels for this account and re-run with the rest.
        if (!isUnsupportedSort(err)) throw err;
        markKeywordSortUnsupported(scope.accountId ?? jmapClient.accountId);
        sort = await resolveSort(state, scope.accountId);
        queryRes = await queryEmailPage(scope.mailboxId, { limit, sort, filter, accountId: scope.accountId, threads });
      }

      if (viewChanged()) return;

      const total = pagingTotal(queryRes.total, queryRes.ids.length, queryRes.ids.length, limit);
      const updates: Partial<EmailState> = {
        // Rows the user just read/unstarred in this filtered view stay put
        // until the view is re-opened, instead of vanishing under them.
        emails: baseView ? queryRes.list : mergeRetainedRows(get().emails, queryRes.list, get().retainedIds),
        totalEmails: total,
        threadCounts: withThreadCounts(get().threadCounts, queryRes.threads),
        loading: false,
      };
      if (baseView) {
        localFolderPages.delete(localFolderKey(activeAccountId, currentMailboxId));
        updates.queryState = queryRes.queryState;
        // Email/get reports a state even for an empty result; should a
        // server leave it out, keep the list's previous one rather than
        // dropping it.
        if (queryRes.state) {
          updates.emailStates = withEmailState(get().emailStates, currentMailboxId, queryRes.state);
        }
        updates.mailboxSnapshots = {
          ...get().mailboxSnapshots,
          [currentMailboxId]: {
            emails: queryRes.list,
            total,
            queryState: queryRes.queryState,
          },
        };
      }
      set(updates);
      if (!baseView) highlightSearchHits({ searchQuery, filters }, filter, queryRes.list, scope.accountId);
    } catch (err) {
      console.warn('[email-store] refreshEmails failed:', err);
      if (get().activeAccountId !== activeAccountId || get().currentMailboxId !== currentMailboxId) return;
      // A stream can repeat the same state after reconnecting, without
      // emitting another change. Keep trying while this folder stays open.
      if (baseView && !viewChanged() && retryableListError(err)) {
        const delay = Math.min(60_000, retryDelay ? retryDelay * 2 : 5_000);
        const retry = () => {
          listRetry = undefined;
          if (viewChanged() || AppState.currentState !== 'active') return;
          if (!useNetworkStore.getState().online || jmapClient.isRateLimited?.()) {
            listRetry = setTimeout(retry, 60_000);
            return;
          }
          void coalesceRefresh(`${activeAccountId}:emails`, () => refreshEmailsImpl(delay));
        };
        listRetry = setTimeout(retry, delay);
      }
      // Keep whatever's visible; only surface the error when the list is
      // empty. With cached emails on screen the OfflineBanner already
      // tells the user the data is stale. The cache holds the open folder's
      // mail, which a search or filter (another folder, too) doesn't list.
      if (baseView && !viewChanged()) {
        const key = localFolderKey(activeAccountId, currentMailboxId);
        if (!localFolderPages.has(key)) localFolderPages.set(key, true);
      }
      if (existing.length === 0 && baseView) {
        try {
          const cacheStore = useOfflineCacheStore.getState();
          if (!cacheStore.hydrated) await cacheStore.hydrate();
          if (cacheStore.totalCount() > 0) {
            const pageLimit = Math.max(limit, 50);
            const cached = await cacheStore.getEmailsInMailbox(
              ref.id,
              pageLimit + 1,
              ref.accountId,
              undefined,
              sortAscending,
            );
            if (viewChanged()) return;
            if (cached.length > 0) {
              const rows = cached.slice(0, pageLimit);
              localFolderPages.set(localFolderKey(activeAccountId, currentMailboxId), cached.length > pageLimit);
              set({ emails: rows, totalEmails: rows.length, loading: false, error: null });
              return;
            }
          }
        } catch (cacheErr) {
          console.warn('[email-store] refresh cache fallback failed:', cacheErr);
        }
      }
      set({
        loading: false,
        error: existing.length > 0 ? null : (err instanceof Error ? err.message : 'Failed to load emails'),
      });
    }
}
