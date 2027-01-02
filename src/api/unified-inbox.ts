import { CAPABILITIES } from './types';
import type { Email, JMAPSession, JMAPMethodCall, Mailbox } from './types';
import {
  jmapClient, rewriteSessionUrl, extractOrigin, parseRetryAfter, REQUEST_TIMEOUT_MS,
  isConcurrentRequestRefusal, concurrentRequestBackOff, CONCURRENT_REQUEST_RETRY_DELAYS_MS,
  type StoredCredentials,
} from './jmap-client';
import { isAccountAccessDenial, jmapErrorType, JMAPMethodError } from './jmap-result';
import { RequestSlots } from './request-slots';
import { keywordPointer, mailboxPointer } from './patch-pointer';
import { secureFetch } from '../lib/client-cert';
import { freshStoredCredentials } from '../lib/stored-token-refresh';
import { basicAuthHeader } from '../lib/basic-auth';
import { textConditions } from '../lib/search-utils';
import {
  filterHasSnippetTerms, snippetFilterFor, type SearchSnippetResult, type SnippetBatch,
} from '../lib/search-snippet';
import { LIST_AUTH_RESULTS_PROPERTY, LIST_RECEIVED_PROPERTY } from '../lib/email-headers';
import { deletePolicyFor, destroysOnDelete, mailboxesWithout, partitionDelete } from '../lib/delete-messages';
import { accountServerKey, generateAccountId } from '../lib/account-utils';
import { createServerProbe, mapByGroupWithConcurrency, mapWithConcurrency, type ServerOutcome } from '../lib/concurrency';

// Aggregated views across accounts ("All inboxes", "All Sent", All mail /
// Unread / Starred). Because the JMAP client is a single-account singleton
// (one live session at a time), the *active* registry account goes through
// the live client while every other account is fetched "detached" — reading
// its stored credentials directly and posting to its own API URL — so the
// active session is never disturbed. Session discovery and the per-account
// mailbox lists are cached for the session so a refresh is one Email/query +
// Email/get per account instead of four round-trips.

const EMAIL_LIST_PROPERTIES = [
  'id', 'threadId', 'mailboxIds', 'keywords', 'size',
  'receivedAt', 'from', 'to', 'cc', 'subject', 'preview', 'hasAttachment', 'sentAt',
  // The sender check, for the warning shield on a forged From (#1439).
  LIST_AUTH_RESULTS_PROPERTY,
  LIST_RECEIVED_PROPERTY,
];

// What a server that names no limit is asked for at once.
const DEFAULT_MAX_OBJECTS = 500;
const SESSION_CACHE_TTL_MS = 10 * 60 * 1000;
const MAILBOX_CACHE_TTL_MS = 60 * 1000;

export type UnifiedRole = 'inbox' | 'sent' | 'drafts' | 'junk' | 'archive' | 'trash';
export type CrossView = 'all' | 'unread' | 'starred';

/**
 * Roles left out of the cross-account All mail / Unread / Starred views. A
 * server's own "all" mailbox holds every message again, so listing it beside
 * the real folders doubled them (webmail lib/jmap/types.ts, #1241).
 */
export const CROSS_EXCLUDED_ROLES: ReadonlySet<string> = new Set([
  'junk', 'spam', 'sent', 'archive', 'trash', 'drafts', 'all',
]);

export interface UnifiedEmail extends Email {
  /** Registry account id this message belongs to (not the JMAP account id). */
  sourceAccountId: string;
  /**
   * JMAP account id the message lives under. Equals the registry account's
   * primary JMAP account for own mail, or a group/shared owner account when
   * the message came from a group inbox. Carried so opening/acting can target
   * the right account via an Email/get or Email/set override.
   */
  jmapAccountId: string;
  /** True when this message belongs to a group/shared inbox, not the user's own. */
  isShared: boolean;
  /** Human label for the owning account when shared (e.g. "Support"). */
  sharedLabel?: string;
  /** Name of the folder the message was found in (cross views). */
  sourceFolder?: string;
}

export const UNIFIED_ACCOUNT_CONCURRENCY = 4;
export const UNIFIED_SCALING_ACCOUNTS = 10;
export const UNIFIED_MIN_PER_ACCOUNT = 5;
export const UNIFIED_TOP_GUARANTEE = 50;
const UNIFIED_MAX_TOP_UP_ROUNDS = 5;

/**
 * Messages asked per account on one page. Up to 10 accounts keep the full
 * `pageSize` (25); above that, the per-account slice shrinks so one page
 * stays around 10 * pageSize instead of fetching 25 * 50 = 1,250 rows.
 */
export function unifiedPerAccountLimit(accountCount: number, pageSize = 25): number {
  if (accountCount <= UNIFIED_SCALING_ACCOUNTS) return pageSize;
  return Math.max(UNIFIED_MIN_PER_ACCOUNT, Math.ceil((pageSize * UNIFIED_SCALING_ACCOUNTS) / accountCount));
}

export interface UnifiedInboxResult {
  emails: UnifiedEmail[];
  /**
   * accountId → error message for accounts that could not be fetched. A group
   * account has an entry of its own, with its name in the message.
   */
  errors: Record<string, string>;
  /** Per-target paging cursors to pass back as `positions` for the next page. */
  positions: Record<string, number>;
  /** Targets that reached the end of their list; skipped on later pages. */
  exhausted?: Record<string, true>;
  hasMore: boolean;
  /**
   * With a search, the SearchSnippet/get excerpts of this page, already in
   * flight: one batch per account, keyed by `unifiedSnippetStamp`, for
   * `withSearchSnippets(emails, batches, unifiedSnippetStamp)`. The page is
   * listed without waiting for them (webmail 2d67442a2). Never rejects.
   */
  snippets?: Promise<SnippetBatch[]>;
}

export interface UnifiedFetchOptions {
  /** Per-role view (default inbox) — ignored when `view` is set. */
  role?: UnifiedRole;
  /** Cross-folder view over inbox + custom folders. */
  view?: CrossView;
  /** Also scan group/shared accounts reachable through each login. */
  includeGroup?: boolean;
  /** Free-text search ANDed into every account's query. */
  query?: string;
  /** Cursors from the previous page (`UnifiedInboxResult.positions`). */
  positions?: Record<string, number>;
  /** Targets already exhausted on an earlier page (`UnifiedInboxResult.exhausted`). */
  exhausted?: Record<string, true>;
  /** Per-target minimum row count for quiet refreshes, keyed like `positions`. */
  perTargetLimits?: Record<string, number>;
}

// ── Detached transport ──────────────────────────────────────────────────

function authHeaderFor(creds: StoredCredentials): string {
  if (creds.accessToken) return `Bearer ${creds.accessToken}`;
  return basicAuthHeader(creds);
}

/** Thrown when a detached account's server rate-limited us (429). */
export class UnifiedRateLimitError extends Error {
  retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('Rate limited');
    this.name = 'UnifiedRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Thrown when a detached account's server did not answer (timeout or transport failure). */
export class UnreachableServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnreachableServerError';
  }
}

function isUnreachableError(err: unknown): boolean {
  if (err instanceof UnreachableServerError) return true;
  if (!(err instanceof Error)) return false;
  if (err.constructor?.name === 'RefreshUnavailableError' || err.name === 'RefreshUnavailableError') return false;
  return err.name === 'NetworkError' || err.name === 'RequestTimeoutError' || /^Request timed out after \d+s$/.test(err.message);
}

function isNeutralError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.constructor?.name === 'RefreshUnavailableError' || err.name === 'RefreshUnavailableError') return true;
  if (err.name === 'SessionSupersededError') return true;
  return err.message === 'No stored credentials' || err.message === 'Account signed out';
}

/**
 * `fetch` with the same deadline the live client applies
 * (`jmapClient.authenticatedFetch`): an AbortController-backed timeout, 401
 * → "Session expired", 429 → rate-limit error carrying Retry-After. A request
 * the server refused as one too many in parallel (maxConcurrentRequests,
 * #172) ran nothing there and is replayed after a short back-off, as the live
 * client does.
 */
export async function fetchWithDeadline(
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => controller?.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await secureFetch(url, { ...init, signal: controller?.signal });
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          throw new UnreachableServerError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        throw new UnreachableServerError(err instanceof Error ? err.message : 'Server unreachable');
      }
      if (response.status === 401) throw new Error('Session expired');
      if (response.status === 429) {
        const retryAfter = response.headers?.get?.('Retry-After') ?? null;
        throw new UnifiedRateLimitError(parseRetryAfter(retryAfter));
      }
      if (
        response.status === 400 &&
        attempt < CONCURRENT_REQUEST_RETRY_DELAYS_MS.length &&
        isConcurrentRequestRefusal(400, await response.text().catch(() => ''))
      ) {
        clearTimeout(timer);
        await concurrentRequestBackOff(attempt);
        continue;
      }
      if (!response.ok) throw new Error(`JMAP request failed: ${response.status}`);
      return response;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * At most the session's maxConcurrentRequests at a time for an account read
 * outside the live client, which keeps its own (RequestSlots).
 */
export function detachedRequestSlots(session: JMAPSession): RequestSlots {
  const core = session.capabilities?.[CAPABILITIES.CORE] as { maxConcurrentRequests?: number } | undefined;
  return new RequestSlots(() => core?.maxConcurrentRequests);
}

/**
 * The session document of an account that isn't the live client's. Asks
 * /jmap/session first, as the live client does: Stalwart's /.well-known/jmap
 * redirects there, and iOS drops the Authorization header on that redirect,
 * so the answer was an empty session ("No mail account in session", #39).
 * Servers without /jmap/session get the well-known path.
 */
export async function fetchDetachedSession(baseUrl: string, authHeader: string): Promise<JMAPSession> {
  const init: RequestInit = { headers: { Authorization: authHeader, Accept: 'application/json' } };
  let response: Response;
  try {
    response = await fetchWithDeadline(`${baseUrl}/jmap/session`, init);
  } catch (err) {
    if (!(err instanceof Error && err.message === 'JMAP request failed: 404')) throw err;
    response = await fetchWithDeadline(`${baseUrl}/.well-known/jmap`, init);
  }
  return (await response.json()) as JMAPSession;
}

type MethodResponses = Array<[string, Record<string, any>, string]>;

interface Transport {
  post: (methodCalls: JMAPMethodCall[]) => Promise<MethodResponses>;
}

// An error answer keeps its type: an account that refuses access is no failure.
function methodError(body: Record<string, any> | undefined, fallback: string): JMAPMethodError {
  return new JMAPMethodError(body?.type ?? 'serverFail', body?.description || body?.type || fallback);
}

async function jmapPost(
  apiUrl: string,
  authHeader: string,
  methodCalls: JMAPMethodCall[],
): Promise<MethodResponses> {
  const response = await fetchWithDeadline(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader },
    body: JSON.stringify({ using: [CAPABILITIES.CORE, CAPABILITIES.MAIL], methodCalls }),
  });
  const body = await response.json();
  return (body.methodResponses ?? []) as MethodResponses;
}

function resolveJmapAccountId(session: JMAPSession): string | null {
  return (
    session.primaryAccounts?.[CAPABILITIES.MAIL] ||
    session.primaryAccounts?.[CAPABILITIES.CORE] ||
    Object.keys(session.accounts ?? {})[0] ||
    null
  );
}

// Same rule as JMAPClient.getSharedMailAccounts(): Stalwart doesn't always
// populate `accountCapabilities` on shared accounts, so an account counts as
// mail-capable when it advertises the mail capability OR is non-personal.
function sharedMailAccountsOf(session: JMAPSession, primaryId: string): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  for (const [id, info] of Object.entries(session.accounts ?? {})) {
    if (id === primaryId) continue;
    const advertisesMail = info.accountCapabilities
      ? CAPABILITIES.MAIL in info.accountCapabilities
      : false;
    if (!advertisesMail && info.isPersonal) continue;
    out.push({ id, name: info.name || id });
  }
  return out;
}

// ── Per-account session + mailbox cache ────────────────────────────────

interface AccountEntry {
  accountId: string;
  transport: Transport;
  /** What a detached entry signs its requests with. */
  authHeader?: string;
  primaryJmapId: string;
  shared: { id: string; name: string }[];
  /** Registry account served by the live jmapClient right now. */
  live: boolean;
  /** Most messages the server takes in one Email/get. */
  maxObjectsInGet: number;
  /** Most messages the server changes or destroys in one Email/set. */
  maxObjectsInSet: number;
  discoveredAt: number;
  mailboxes: Map<string, { list: Mailbox[]; at: number }>;
}

const entries = new Map<string, AccountEntry>();

/** Forget every cached session/mailbox list (logout, credential change, tests). */
export function resetUnifiedCache(accountId?: string): void {
  if (accountId) entries.delete(accountId);
  else entries.clear();
}

function isLiveAccount(accountId: string): boolean {
  if (!jmapClient.isConnected) return false;
  const username = jmapClient.username;
  const serverUrl = jmapClient.serverUrl;
  if (!username || !serverUrl) return false;
  // With the port, and the registry's host-only id where the account kept
  // one: a client on :8016 is not an old host-only account on :8120.
  return generateAccountId(username, serverUrl) === accountId;
}

async function entryFor(accountId: string): Promise<AccountEntry> {
  const live = isLiveAccount(accountId);
  const cached = entries.get(accountId);
  if (cached && cached.live === live && Date.now() - cached.discoveredAt < SESSION_CACHE_TTL_MS) {
    return cached;
  }

  if (live && jmapClient.currentSession) {
    const entry: AccountEntry = {
      accountId,
      live: true,
      transport: {
        post: async (calls) => {
          // The client can go to another account while a list loads or a folder
          // is emptied, and the ids in `calls` are this one's: from then on it
          // is read like every other account of the view.
          if (!isLiveAccount(accountId)) return (await entryFor(accountId)).transport.post(calls);
          try {
            return (await jmapClient.request(calls)).methodResponses as MethodResponses;
          } catch (err) {
            // It went there while the request waited to go out, so it is still
            // to be made.
            const overtaken = err instanceof Error && err.name === 'SessionSupersededError';
            if (!overtaken || isLiveAccount(accountId)) throw err;
            return (await entryFor(accountId)).transport.post(calls);
          }
        },
      },
      maxObjectsInGet: jmapClient.getMaxObjectsInGet?.() ?? DEFAULT_MAX_OBJECTS,
      maxObjectsInSet: jmapClient.getMaxObjectsInSet?.() ?? DEFAULT_MAX_OBJECTS,
      primaryJmapId: jmapClient.accountId,
      shared: jmapClient.getSharedMailAccounts(),
      discoveredAt: Date.now(),
      mailboxes: cached?.mailboxes ?? new Map(),
    };
    entries.set(accountId, entry);
    return entry;
  }

  let creds = await jmapClient.getStoredCredentials(accountId);
  if (!creds) throw new Error('No stored credentials');
  creds = await freshStoredCredentials(accountId, creds);
  const baseUrl = creds.serverUrl.replace(/\/+$/, '');
  const authHeader = authHeaderFor(creds);
  const renewable = !!creds.accessToken;

  const session = await fetchDetachedSession(baseUrl, authHeader);
  // Point the advertised apiUrl at the origin we actually connected to
  // (servers often self-report unreachable container-internal hosts) and
  // resolve relative URLs — same as the live client does.
  const apiUrl = rewriteSessionUrl(session.apiUrl, extractOrigin(baseUrl)) ?? session.apiUrl;
  const primaryJmapId = resolveJmapAccountId(session);
  if (!primaryJmapId) throw new Error('No mail account in session');
  const slots = detachedRequestSlots(session);
  const core = session.capabilities?.[CAPABILITIES.CORE] as { maxObjectsInGet?: number; maxObjectsInSet?: number } | undefined;

  const entry: AccountEntry = {
    accountId,
    live: false,
    authHeader,
    transport: {
      post: async (calls) => {
        try {
          return await slots.run(() => jmapPost(apiUrl, authHeader, calls));
        } catch (err) {
          if (!(err instanceof Error && err.message === 'Session expired')) throw err;
          // A dead session must not be reused for the next refresh.
          if (entries.get(accountId) === entry) entries.delete(accountId);
          if (!renewable) throw err;
          // The access token ran out while the entry was kept. The refused
          // request ran nothing, so it goes out again with a fresh one.
          const renewed = await entryFor(accountId);
          if (renewed.authHeader === authHeader) throw err;
          return renewed.transport.post(calls);
        }
      },
    },
    maxObjectsInGet: core?.maxObjectsInGet || DEFAULT_MAX_OBJECTS,
    maxObjectsInSet: core?.maxObjectsInSet || DEFAULT_MAX_OBJECTS,
    primaryJmapId,
    shared: sharedMailAccountsOf(session, primaryJmapId),
    discoveredAt: Date.now(),
    mailboxes: cached?.mailboxes ?? new Map(),
  };
  entries.set(accountId, entry);
  return entry;
}

// Folder reads under way, so a list load and a background re-read of the
// same account share one request.
const mailboxReads = new WeakMap<AccountEntry, Map<string, Promise<Mailbox[]>>>();

function readMailboxes(entry: AccountEntry, jmapAccountId: string): Promise<Mailbox[]> {
  let reads = mailboxReads.get(entry);
  if (!reads) mailboxReads.set(entry, (reads = new Map()));
  const running = reads.get(jmapAccountId);
  if (running) return running;
  const read = (async () => {
    const res = await entry.transport.post([
      ['Mailbox/get', {
        accountId: jmapAccountId,
        properties: ['id', 'role', 'name', 'parentId', 'unreadEmails', 'totalEmails', 'myRights'],
      }, '0'],
    ]);
    const [name, body] = res[0] ?? [];
    if (name !== 'Mailbox/get') throw methodError(body, 'Mailbox/get failed');
    const list = ((body.list as Mailbox[]) ?? []).map((m) => ({ ...m, accountId: jmapAccountId }));
    entry.mailboxes.set(jmapAccountId, { list, at: Date.now() });
    return list;
  })().finally(() => reads!.delete(jmapAccountId));
  reads.set(jmapAccountId, read);
  return read;
}

/**
 * The folders of one JMAP account, from the cache while it is fresh. With
 * `stale`, an expired list is used as it is and read again in the
 * background: a list load only needs the folder ids, which rarely change,
 * and waiting for the folders first put a second round trip before every
 * load after a minute.
 */
async function mailboxesFor(
  entry: AccountEntry,
  jmapAccountId: string,
  force = false,
  stale = false,
): Promise<Mailbox[]> {
  const cached = entry.mailboxes.get(jmapAccountId);
  if (cached && !force) {
    if (Date.now() - cached.at < MAILBOX_CACHE_TTL_MS) return cached.list;
    if (stale) {
      void readMailboxes(entry, jmapAccountId).catch(() => undefined);
      return cached.list;
    }
  }
  return readMailboxes(entry, jmapAccountId);
}

/** Cached mailbox lists per JMAP account of one registry account (for counts). */
export function cachedUnifiedMailboxes(accountId: string): Array<{ jmapAccountId: string; mailboxes: Mailbox[] }> {
  const entry = entries.get(accountId);
  if (!entry) return [];
  return [...entry.mailboxes.entries()].map(([jmapAccountId, v]) => ({ jmapAccountId, mailboxes: v.list }));
}

/**
 * Whether a row's own account has an Archive folder, from the folder list
 * cached when the row was fetched. True while that is not known, so the
 * action stays on offer and the move says what is wrong.
 */
export function unifiedCanArchive(email: UnifiedEmail): boolean {
  const cached = entries.get(email.sourceAccountId)?.mailboxes.get(email.jmapAccountId);
  return !cached || !!findByRole(cached.list, 'archive');
}

// ── Queries ─────────────────────────────────────────────────────────────

function findByRole(mailboxes: Mailbox[], role: UnifiedRole): Mailbox | undefined {
  if (role === 'junk') return mailboxes.find((m) => m.role === 'junk' || m.role === 'spam');
  return mailboxes.find((m) => m.role === role);
}

/** Folders of one JMAP account that feed the cross views: inbox + custom folders. */
export function crossIncludedMailboxes(mailboxes: Mailbox[]): Mailbox[] {
  return mailboxes.filter((m) => !CROSS_EXCLUDED_ROLES.has(m.role ?? ''));
}

/**
 * The Email/query filter for one account of an aggregated view: its folder
 * (or the cross view's folders and flag), AND the search text. Null when the
 * account has no folder for the view.
 */
export function buildFilter(
  mailboxes: Mailbox[],
  opts: UnifiedFetchOptions,
): Record<string, unknown> | null {
  const conditions: Record<string, unknown>[] = [];
  const q = opts.query?.trim();
  if (opts.view === 'all' && q) {
    // Searching from All mail searches every folder but Trash and Junk, the
    // default search scope: the All mail list leaves Sent, Archive and
    // Drafts out, and narrowing the search to it hid every sent reply
    // (webmail lib/unified-mailbox.ts searchCrossViewEmails).
    const skipped = mailboxes.filter((m) => m.role === 'trash' || m.role === 'junk' || m.role === 'spam');
    if (skipped.length > 0) conditions.push({ inMailboxOtherThan: skipped.map((m) => m.id) });
  } else if (opts.view) {
    const included = crossIncludedMailboxes(mailboxes);
    if (included.length === 0) return null;
    conditions.push(
      included.length === 1
        ? { inMailbox: included[0].id }
        : { operator: 'OR', conditions: included.map((m) => ({ inMailbox: m.id })) },
    );
    if (opts.view === 'unread') conditions.push({ notKeyword: '$seen' });
    if (opts.view === 'starred') conditions.push({ hasKeyword: '$flagged' });
  } else {
    const target = findByRole(mailboxes, opts.role ?? 'inbox');
    if (!target) return null;
    conditions.push({ inMailbox: target.id });
  }
  // One condition per quoted phrase or `word*` (see splitSearchText), in the
  // same AND as the folder conditions.
  if (q) conditions.push(...textConditions(q));
  return conditions.length === 1 ? conditions[0] : { operator: 'AND', conditions };
}

function newestFirst(a: UnifiedEmail, b: UnifiedEmail): number {
  return new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime();
}

function targetKey(accountId: string, jmapAccountId: string): string {
  return `${accountId}|${jmapAccountId}`;
}

/**
 * The account a unified row's search snippets are keyed by: ids repeat
 * across logins and their shared accounts.
 */
export function unifiedSnippetStamp(email: UnifiedEmail): string {
  return targetKey(email.sourceAccountId, email.jmapAccountId);
}

async function fetchTarget(
  entry: AccountEntry,
  target: { jmapId: string; isShared: boolean; label?: string },
  opts: UnifiedFetchOptions,
  position: number,
  limit: number,
): Promise<{ emails: UnifiedEmail[]; hasMore: boolean; snippets?: Promise<SearchSnippetResult[] | undefined> }> {
  const mailboxes = await mailboxesFor(entry, target.jmapId, false, true);
  const filter = buildFilter(mailboxes, opts);
  if (!filter) return { emails: [], hasMore: false };

  // A refresh asks for as many rows as are on screen, which can be more than
  // one Email/get takes, so a long page is read in parts.
  const ids: string[] = [];
  const list: Email[] = [];
  let hasMore = true;
  while (hasMore && ids.length < limit) {
    const part = Math.min(limit - ids.length, entry.maxObjectsInGet);
    const res = await entry.transport.post([
      ['Email/query', {
        accountId: target.jmapId,
        filter,
        sort: [{ property: 'receivedAt', isAscending: false }],
        position: position + ids.length,
        limit: part,
        calculateTotal: true,
      }, '0'],
      ['Email/get', {
        accountId: target.jmapId,
        '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' },
        properties: EMAIL_LIST_PROPERTIES,
      }, '1'],
    ]);
    const [qName, qBody] = res[0] ?? [];
    if (qName !== 'Email/query') throw methodError(qBody, 'Email/query failed');
    const [gName, gBody] = res[1] ?? [];
    if (gName !== 'Email/get') throw methodError(gBody, 'Email/get failed');
    const page = (qBody.ids as string[]) ?? [];
    ids.push(...page);
    list.push(...((gBody.list as Email[]) ?? []));
    hasMore = page.length > 0
      && (typeof qBody.total === 'number' ? position + ids.length < qBody.total : page.length === part);
  }
  const byId = new Map(list.map((e) => [e.id, e]));
  const nameOf = (e: Email): string | undefined =>
    mailboxes.find((m) => e.mailboxIds?.[m.id])?.name;
  // Mail that arrives between two parts moves a message into both.
  const emails = [...new Set(ids)].flatMap((id) => {
    const e = byId.get(id);
    if (!e) return [];
    return [{
      ...e,
      sourceAccountId: entry.accountId,
      jmapAccountId: target.jmapId,
      isShared: target.isShared,
      sharedLabel: target.isShared ? target.label : undefined,
      sourceFolder: opts.view ? nameOf(e) : undefined,
    } as UnifiedEmail];
  });
  // The highlights of a search, in a request of their own so the page
  // doesn't wait for the server to excerpt every hit.
  if (emails.length === 0 || !filterHasSnippetTerms(filter)) return { emails, hasMore };
  const snippets = entry.transport.post([
    ['SearchSnippet/get', {
      accountId: target.jmapId,
      filter: snippetFilterFor(filter),
      emailIds: emails.map((e) => e.id),
    }, 's'],
  ]).then((sres) => {
    const [name, body] = sres[0] ?? [];
    return name === 'SearchSnippet/get' ? ((body?.list as SearchSnippetResult[]) ?? []) : undefined;
  }).catch(() => undefined);
  return { emails, hasMore, snippets };
}

/**
 * `positions` after `rows` left the view (`by` -1) or came back into it (1).
 * The server's lists are that much shorter or longer, and the next page starts
 * where the rows on screen end.
 */
export function shiftPositions(
  positions: Record<string, number>,
  rows: readonly UnifiedEmail[],
  by: 1 | -1,
): Record<string, number> {
  const next = { ...positions };
  for (const row of rows) {
    const key = targetKey(row.sourceAccountId, row.jmapAccountId);
    if (key in next) next[key] = Math.max(0, next[key] + by);
  }
  return next;
}

/**
 * The rows and cursors of `shown` with `failed` as they were before an action
 * their account did not take: a list read again keeps them while that account
 * can't be reached. `listed` tells which rows the server's list holds.
 */
export function putBackRows(
  shown: Pick<UnifiedInboxResult, 'emails' | 'positions'>,
  failed: readonly UnifiedEmail[],
  listed: (email: UnifiedEmail) => boolean,
): Pick<UnifiedInboxResult, 'emails' | 'positions'> {
  const keyOf = (email: UnifiedEmail) => `${targetKey(email.sourceAccountId, email.jmapAccountId)}|${email.id}`;
  const now = new Map(shown.emails.map((email) => [keyOf(email), email]));
  const counted = (email: UnifiedEmail) => {
    const current = now.get(keyOf(email));
    return !!current && listed(current);
  };
  const back = failed.filter((email) => listed(email) && !counted(email));
  const gone = failed.filter((email) => !listed(email) && counted(email));
  const keys = new Set(failed.map(keyOf));
  return {
    emails: [...shown.emails.filter((email) => !keys.has(keyOf(email))), ...failed].sort(newestFirst),
    positions: shiftPositions(shiftPositions(shown.positions, back, 1), gone, -1),
  };
}

/**
 * Where to go on after a page that was asked for at `asked` and ends at
 * `result`, with the cursors at `now`. An account whose rows changed while the
 * page was on its way asks for it again: the server may have answered before
 * the change or after it.
 */
export function positionsAfterPage(
  asked: Record<string, number>,
  now: Record<string, number>,
  result: Record<string, number>,
): Record<string, number> {
  const changed = Object.keys(now).filter((key) => now[key] !== asked[key]);
  return { ...result, ...Object.fromEntries(changed.map((key) => [key, now[key]])) };
}

/**
 * A list read again, with the rows already `shown` of each account that could
 * not be read this time, and their cursors.
 */
export function keepUnreachableAccounts(
  shown: Pick<UnifiedInboxResult, 'emails' | 'positions'>,
  result: UnifiedInboxResult,
): UnifiedInboxResult {
  const positions = { ...result.positions };
  const kept = shown.emails.filter((email) => {
    const key = targetKey(email.sourceAccountId, email.jmapAccountId);
    if (key in result.positions || !(email.sourceAccountId in result.errors || key in result.errors)) return false;
    if (key in shown.positions) positions[key] = shown.positions[key];
    return true;
  });
  if (kept.length === 0) return result;
  return { ...result, positions, emails: [...result.emails, ...kept].sort(newestFirst) };
}

/**
 * One page of the unified view over `accountIds`. Every target (a registry
 * account's own mailbox plus, with `includeGroup`, each group/shared account
 * reachable through it) is queried at its own `positions` cursor and the
 * results are merged newest-first. Per-account failures are collected in
 * `errors` while the others still show. A further page waits for the actions
 * under way, as its cursors count their messages as gone.
 */
export async function fetchUnifiedInbox(
  accountIds: string[],
  perAccountLimit?: number,
  opts: UnifiedFetchOptions = {},
): Promise<UnifiedInboxResult> {
  const { includeGroup = false } = opts;
  const baseLimit = perAccountLimit ?? unifiedPerAccountLimit(accountIds.length);
  const errors: Record<string, string> = {};
  const positions: Record<string, number> = { ...(opts.positions ?? {}) };
  const exhausted: Record<string, true> = { ...(opts.exhausted ?? {}) };
  const isLoadMore = Object.values(positions).some((position) => position > 0);
  if (isLoadMore) await Promise.allSettled([...actionsUnderWay]);
  const hasMoreTargets = new Set<string>();
  const snippetBatches: Array<Promise<SnippetBatch | null>> = [];
  const allEmails: UnifiedEmail[] = [];
  const seenKeys = new Set<string>();
  const topUpTargets = new Map<
    string,
    {
      entry: AccountEntry;
      target: { jmapId: string; isShared: boolean; label?: string };
      serverKey: string;
      oldestTs: number;
      loaded: number;
    }
  >();

  const collectEmails = (rows: UnifiedEmail[]): number => {
    let oldest = Infinity;
    for (const e of rows) {
      const ts = Date.parse(e.receivedAt) || 0;
      if (ts < oldest) oldest = ts;
      const k = `${e.sourceAccountId}|${e.jmapAccountId}|${e.id}`;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      allEmails.push(e);
    }
    return oldest;
  };

  // A server counts as not answering only once every in-flight attempt on it
  // failed unreachable without any peer answering. Errors that say nothing
  // about the server (no stored credentials, signed out, refresh unavailable)
  // count as neither.
  const probe = createServerProbe<string>();

  await mapByGroupWithConcurrency(
    accountIds,
    (accountId) => accountServerKey(accountId),
    UNIFIED_ACCOUNT_CONCURRENCY,
    async (accountId, _index, serverKey) => {
      await probe.run(
        serverKey,
        async () => {
          let answered = false;
          let unreachable: string | undefined;
          const recordFailure = (err: unknown): string => {
            const message = err instanceof Error ? err.message : 'Failed to load';
            if (isUnreachableError(err)) {
              if (unreachable === undefined) unreachable = message;
            } else if (!isNeutralError(err)) {
              answered = true;
            }
            return message;
          };
          try {
            if (!includeGroup) {
              const cached = entries.get(accountId);
              if (cached && exhausted[targetKey(accountId, cached.primaryJmapId)]) {
                return { outcome: { status: 'neutral' as const }, value: undefined };
              }
            }
            const entry = await entryFor(accountId);
            const targets: { jmapId: string; isShared: boolean; label?: string }[] = [
              { jmapId: entry.primaryJmapId, isShared: false },
            ];
            if (includeGroup) {
              for (const acc of entry.shared) targets.push({ jmapId: acc.id, isShared: true, label: acc.name });
            }
            await mapWithConcurrency(targets, UNIFIED_ACCOUNT_CONCURRENCY, async (target) => {
              const key = targetKey(accountId, target.jmapId);
              if (exhausted[key]) return;
              const position = positions[key] ?? 0;
              const targetLimit = Math.max(baseLimit, opts.perTargetLimits?.[key] ?? 0);
              try {
                const page = await fetchTarget(entry, target, opts, position, targetLimit);
                answered = true;
                positions[key] = position + page.emails.length;
                const oldestTs = collectEmails(page.emails);
                if (page.hasMore && page.emails.length > 0) {
                  hasMoreTargets.add(key);
                  delete exhausted[key];
                  topUpTargets.set(key, { entry, target, serverKey, oldestTs, loaded: page.emails.length });
                } else {
                  hasMoreTargets.delete(key);
                  exhausted[key] = true;
                }
                if (page.snippets) {
                  snippetBatches.push(page.snippets.then((list) => (list ? { accountId: key, list } : null)));
                }
              } catch (err) {
                // A single inaccessible shared account shouldn't sink the whole
                // account's view; keep the others and say it is missing, unless it
                // keeps its mail from this user. Own-mail failures are the
                // account's failure, but its group mail still shows: the cursors
                // of those pages have moved on.
                const message = recordFailure(err);
                if (!target.isShared) errors[accountId] = message;
                else if (!isAccountAccessDenial(jmapErrorType(err))) errors[key] = `${target.label}: ${message}`;
              }
            });
          } catch (err) {
            errors[accountId] = recordFailure(err);
          }
          const outcome: ServerOutcome<string> = answered
            ? { status: 'answered' }
            : unreachable !== undefined
              ? { status: 'unreachable', error: unreachable }
              : { status: 'neutral' };
          return { outcome, value: undefined };
        },
        (deadErr) => {
          errors[accountId] = deadErr;
        },
      );
    },
  );

  // With more than 10 accounts, each page starts with fewer than 25 messages
  // per account. Top up any account whose oldest message loaded for this page
  // is still newer than or equal to the 50th newest overall so each page's
  // top 50 rows are the true next 50.
  if (accountIds.length > UNIFIED_SCALING_ACCOUNTS && topUpTargets.size > 0) {
    for (let round = 0; round < UNIFIED_MAX_TOP_UP_ROUNDS; round++) {
      allEmails.sort(newestFirst);
      const cutoff = allEmails.length >= UNIFIED_TOP_GUARANTEE
        ? Date.parse(allEmails[UNIFIED_TOP_GUARANTEE - 1].receivedAt) || 0
        : -Infinity;
      const due = [...topUpTargets.entries()].filter(
        ([key, info]) =>
          !exhausted[key]
          && !probe.isDead(info.serverKey)
          && info.loaded < UNIFIED_TOP_GUARANTEE
          && info.oldestTs >= cutoff,
      );
      if (due.length === 0) break;
      const perDue = Math.max(baseLimit, Math.ceil(UNIFIED_TOP_GUARANTEE / due.length));
      await mapByGroupWithConcurrency(
        due,
        ([, info]) => info.serverKey,
        UNIFIED_ACCOUNT_CONCURRENCY,
        async ([key, info], _index, serverKey) => {
          await probe.run(
            serverKey,
            async () => {
              const position = positions[key] ?? 0;
              const limit = Math.min(UNIFIED_TOP_GUARANTEE - info.loaded, perDue);
              if (limit <= 0) return { outcome: { status: 'neutral' as const }, value: undefined };
              try {
                const page = await fetchTarget(info.entry, info.target, opts, position, limit);
                positions[key] = position + page.emails.length;
                info.loaded += page.emails.length;
                const oldestTs = collectEmails(page.emails);
                if (oldestTs < info.oldestTs) info.oldestTs = oldestTs;
                if (page.hasMore && page.emails.length > 0) {
                  hasMoreTargets.add(key);
                  delete exhausted[key];
                } else {
                  hasMoreTargets.delete(key);
                  exhausted[key] = true;
                  topUpTargets.delete(key);
                }
                if (page.snippets) {
                  snippetBatches.push(page.snippets.then((list) => (list ? { accountId: key, list } : null)));
                }
                return { outcome: { status: 'answered' as const }, value: undefined };
              } catch (err) {
                topUpTargets.delete(key);
                const message = err instanceof Error ? err.message : 'Failed to load';
                if (!info.target.isShared) errors[info.entry.accountId] = message;
                else if (!isAccountAccessDenial(jmapErrorType(err))) errors[key] = `${info.target.label}: ${message}`;
                const outcome: ServerOutcome<string> = isUnreachableError(err)
                  ? { status: 'unreachable', error: message }
                  : isNeutralError(err)
                    ? { status: 'neutral' }
                    : { status: 'answered' };
                return { outcome, value: undefined };
              }
            },
            (deadNow) => {
              topUpTargets.delete(key);
              if (!info.target.isShared) errors[info.entry.accountId] = deadNow;
              else errors[key] = `${info.target.label}: ${deadNow}`;
            },
          );
        },
      );
    }
  }

  const emails = allEmails.sort(newestFirst);
  const hasMore = hasMoreTargets.size > 0;
  const result: UnifiedInboxResult = { emails, errors, positions, exhausted, hasMore };
  if (snippetBatches.length > 0) {
    result.snippets = Promise.all(snippetBatches)
      .then((batches) => batches.filter((b): b is SnippetBatch => b !== null));
  }
  return result;
}

// ── Actions routed to the owning account ────────────────────────────────

async function emailSet(
  accountId: string,
  jmapAccountId: string,
  update: Record<string, Record<string, unknown>>,
  destroy?: string[],
): Promise<void> {
  const entry = await entryFor(accountId);
  const args: Record<string, unknown> = { accountId: jmapAccountId };
  if (Object.keys(update).length > 0) args.update = update;
  if (destroy && destroy.length > 0) args.destroy = destroy;
  const res = await entry.transport.post([['Email/set', args, '0']]);
  const [name, body] = res[0] ?? [];
  if (name !== 'Email/set') throw new Error(body?.description || 'Email/set failed');
  const failures = { ...(body.notUpdated ?? {}), ...(body.notDestroyed ?? {}) } as Record<string, { type?: string; description?: string }>;
  const first = Object.entries(failures)[0];
  if (first) throw new Error(`${first[1]?.type ?? 'error'}${first[1]?.description ? `: ${first[1].description}` : ''}`);
}

interface OwnerGroup {
  accountId: string;
  jmapAccountId: string;
  emails: UnifiedEmail[];
}

function groupByOwner(emails: UnifiedEmail[]): Map<string, OwnerGroup> {
  const groups = new Map<string, OwnerGroup>();
  for (const e of emails) {
    const key = targetKey(e.sourceAccountId, e.jmapAccountId);
    const g = groups.get(key);
    if (g) g.emails.push(e);
    else groups.set(key, { accountId: e.sourceAccountId, jmapAccountId: e.jmapAccountId, emails: [e] });
  }
  return groups;
}

export interface UnifiedActionFailure {
  /** Registry account id. */
  accountId: string;
  /** Name of the group account, when the messages are one's. */
  sharedLabel?: string;
  message: string;
  /** The messages the action failed for, as they were handed to it. */
  emails: UnifiedEmail[];
}

/** An action some of the accounts did not take; the others did it. */
export class UnifiedActionError extends Error {
  constructor(readonly failures: UnifiedActionFailure[]) {
    super(failures.map((f) => `${f.sharedLabel ?? f.accountId}: ${f.message}`).join('\n'));
    this.name = 'UnifiedActionError';
  }
}

const actionsUnderWay = new Set<Promise<void>>();

/** Run `act` for the messages of each owning account, also after one failed. */
async function forEachOwner(emails: UnifiedEmail[], act: (group: OwnerGroup) => Promise<void>): Promise<void> {
  const action = actForEachOwner(emails, act);
  actionsUnderWay.add(action);
  try {
    await action;
  } finally {
    actionsUnderWay.delete(action);
  }
}

async function actForEachOwner(emails: UnifiedEmail[], act: (group: OwnerGroup) => Promise<void>): Promise<void> {
  const failures: UnifiedActionFailure[] = [];
  for (const g of groupByOwner(emails).values()) {
    try {
      await act(g);
    } catch (err) {
      if (err instanceof UnifiedActionError) failures.push(...err.failures);
      else {
        failures.push({
          accountId: g.accountId,
          sharedLabel: g.emails[0].sharedLabel,
          message: err instanceof Error ? err.message : String(err),
          emails: g.emails,
        });
      }
    }
  }
  if (failures.length > 0) throw new UnifiedActionError(failures);
}

/** Patch keywords (`{ $seen: true, $flagged: null }`) on messages of any account. */
export async function patchUnifiedKeywords(
  emails: UnifiedEmail[],
  patch: Record<string, boolean | null>,
): Promise<void> {
  const pointer: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) pointer[keywordPointer(k)] = v === false ? null : v;
  await forEachOwner(emails, async (g) => {
    const update: Record<string, Record<string, unknown>> = {};
    for (const e of g.emails) update[e.id] = { ...pointer };
    await emailSet(g.accountId, g.jmapAccountId, update);
  });
}

export type UnifiedMoveTarget = 'archive' | 'trash' | 'junk' | 'inbox';

/**
 * Move messages into the role folder of their *own* account (archive into
 * the owner's Archive, …). Spam/not-spam also flip `$junk`/`$notjunk` (#850).
 * Fails for an owning account that lacks the target folder.
 */
export async function moveUnifiedEmails(
  emails: UnifiedEmail[],
  target: UnifiedMoveTarget,
  opts: { markRead?: boolean; from?: UnifiedRole } = {},
): Promise<void> {
  await forEachOwner(emails, async (g) => {
    const entry = await entryFor(g.accountId);
    const mailboxes = await mailboxesFor(entry, g.jmapAccountId);
    const dest = findByRole(mailboxes, target);
    if (!dest) throw new Error(`No ${target} folder in this account`);
    const source = opts.from ? findByRole(mailboxes, opts.from) : undefined;
    const update: Record<string, Record<string, unknown>> = {};
    for (const e of g.emails) {
      const patch: Record<string, unknown> = {};
      for (const id of Object.keys(e.mailboxIds ?? {})) {
        if (id !== dest.id && (!opts.from || id === source?.id)) patch[mailboxPointer(id)] = null;
      }
      patch[mailboxPointer(dest.id)] = true;
      if (target === 'junk' && !opts.from) {
        patch[keywordPointer('$junk')] = true;
        patch[keywordPointer('$notjunk')] = null;
      } else if (target === 'inbox' && !opts.from) {
        patch[keywordPointer('$junk')] = null;
        patch[keywordPointer('$notjunk')] = true;
      }
      if (opts.markRead) patch[keywordPointer('$seen')] = true;
      update[e.id] = patch;
    }
    await emailSet(g.accountId, g.jmapAccountId, update);
  });
}

/**
 * Delete like the folder list does: partition each message by its own mailbox
 * membership (destroy if only in Trash/destroying Junk, leave viewed
 * Trash/Junk if also filed elsewhere, otherwise move to the owner's Trash).
 */
export async function deleteUnifiedEmails(
  emails: UnifiedEmail[],
  opts: {
    permanent?: boolean;
    markRead?: boolean;
    permanentlyDeleteJunk?: boolean;
    viewedRole?: string | null;
  } = {},
): Promise<{ destroyed: number; trashed: number; left: number }> {
  let destroyed = 0;
  let trashed = 0;
  let left = 0;
  await forEachOwner(emails, async (g) => {
    const entry = await entryFor(g.accountId);
    const mailboxes = await mailboxesFor(entry, g.jmapAccountId);
    const trash = findByRole(mailboxes, 'trash');
    const policy = deletePolicyFor(mailboxes, {
      viewedRole: opts.viewedRole ?? null,
      deleteAction: opts.permanent ? 'permanent' : 'trash',
      permanentlyDeleteJunk: !!opts.permanentlyDeleteJunk,
    });
    const plan = partitionDelete(g.emails, policy);
    const toDestroy = [...plan.forever];
    const toTrash = [...plan.trash];
    if (!trash && !opts.permanent && toTrash.length > 0) {
      throw new Error('No Trash folder in this account');
    }
    if (toDestroy.length > 0) {
      await emailSet(g.accountId, g.jmapAccountId, {}, toDestroy.map((e) => e.id));
      destroyed += toDestroy.length;
    }
    if (plan.leave.length > 0) {
      const update: Record<string, Record<string, unknown>> = {};
      for (const { email, leaveMailboxId } of plan.leave) {
        const next: Record<string, true> = {};
        for (const [id, present] of Object.entries(mailboxesWithout(email.mailboxIds, leaveMailboxId))) {
          if (present) next[id] = true;
        }
        update[email.id] = { mailboxIds: next };
      }
      await emailSet(g.accountId, g.jmapAccountId, update);
      left += plan.leave.length;
    }
    if (toTrash.length > 0 && trash) {
      await moveUnifiedEmails(toTrash, 'trash', { markRead: opts.markRead });
      trashed += toTrash.length;
    }
  });
  return { destroyed, trashed, left };
}

/**
 * Empties the Trash or Junk of every account the unified view covers (its
 * own folder, and the group accounts' with `includeGroup`), as the webmail's
 * All Trash and All Junk menu does (#1540). Each folder is read in pages and
 * destroyed in chunks; an account that fails is counted and skipped.
 */
/**
 * Destroys every message of one folder through `post`: a query of up to
 * `chunk` ids and an Email/set destroying them, in one request, until the
 * folder is empty or the server refuses what is left. A short page doesn't
 * end it: a server may give fewer ids than asked for. Resolves to how many
 * went.
 */
export async function destroyFolderContents(
  post: (calls: [string, Record<string, unknown>, string][]) => Promise<MethodResponses>,
  jmapAccountId: string,
  mailboxId: string,
  chunk = 500,
): Promise<number> {
  let destroyed = 0;
  for (;;) {
    const res = await post([
      ['Email/query', { accountId: jmapAccountId, filter: { inMailbox: mailboxId }, limit: chunk }, 'q'],
      ['Email/set', { accountId: jmapAccountId, '#destroy': { resultOf: 'q', name: 'Email/query', path: '/ids' } }, 's'],
    ]);
    const query = res.find(([, , id]) => id === 'q');
    const set = res.find(([, , id]) => id === 's');
    if (query?.[0] !== 'Email/query' || set?.[0] !== 'Email/set') {
      throw new Error(set?.[1]?.description || query?.[1]?.description || 'Emptying failed');
    }
    const gone = ((set[1].destroyed as string[] | undefined) ?? []).length;
    destroyed += gone;
    if (gone === 0) return destroyed;
  }
}

export async function emptyUnifiedRole(
  accountIds: string[],
  role: 'trash' | 'junk',
  opts: { includeGroup?: boolean } = {},
): Promise<{ destroyed: number; failed: number }> {
  let destroyed = 0;
  let failed = 0;
  for (const accountId of accountIds) {
    let entry: AccountEntry;
    try {
      entry = await entryFor(accountId);
    } catch {
      failed += 1;
      continue;
    }
    const jmapIds = [entry.primaryJmapId, ...(opts.includeGroup ? entry.shared.map((a) => a.id) : [])];
    for (const jmapAccountId of jmapIds) {
      try {
        const box = findByRole(await mailboxesFor(entry, jmapAccountId, true), role);
        if (!box) continue;
        destroyed += await destroyFolderContents(
          (calls) => entry.transport.post(calls), jmapAccountId, box.id, Math.min(500, entry.maxObjectsInSet),
        );
      } catch {
        failed += 1;
      }
    }
    entry.mailboxes.clear();
  }
  return { destroyed, failed };
}

/**
 * Number of unified rows that deleting would permanently destroy, from the
 * folder lists the rows were loaded with. "Empty folder" drops those: they are
 * read again then, and a row whose account can't be reached counts too, so
 * the app asks rather than destroys unasked.
 */
export async function unifiedPermanentDeleteCount(
  emails: readonly UnifiedEmail[],
  opts: { permanent?: boolean; permanentlyDeleteJunk?: boolean; viewedRole?: string | null },
): Promise<number> {
  if (opts.permanent) return emails.length;
  let count = 0;
  for (const email of emails) {
    const list = entries.get(email.sourceAccountId)?.mailboxes.get(email.jmapAccountId)?.list
      ?? await entryFor(email.sourceAccountId).then((entry) => mailboxesFor(entry, email.jmapAccountId)).catch(() => null);
    if (!list) {
      count += 1;
      continue;
    }
    const policy = deletePolicyFor(list, {
      viewedRole: opts.viewedRole ?? null,
      deleteAction: 'trash',
      permanentlyDeleteJunk: !!opts.permanentlyDeleteJunk,
    });
    if (destroysOnDelete(email, policy)) count += 1;
  }
  return count;
}
