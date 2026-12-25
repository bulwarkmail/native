import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules } from 'react-native';
import * as Notifications from 'expo-notifications';
import { jmapClient, possibleCredentialsKeys, storedCredentialsKey, type StoredCredentials } from '../api/jmap-client';
import { CAPABILITIES } from '../api/types';
import type { Email, JMAPMethodCall, JMAPSession, Mailbox } from '../api/types';
import { detectDeviceLocale, isSupportedLocale, translate, type LocaleCode } from '../i18n';
import { readArchiveEnabledFor } from './archive-gate';
import {
  archiveFromNotification,
  isNotificationQuietNow,
  notificationActionSettings,
  notificationCode,
} from './notification-mail-actions';
import { findVerificationCode, isFreshForVerificationCode, verificationCodeBodyText } from './verification-code';
import { secureFetch } from './client-cert';
import { setKnownAccounts, type KnownAccount } from './account-utils';
import { ambiguousPushLabel, pushAccountLabel } from './account-labels';
import { freshStoredCredentials } from './stored-token-refresh';
import { basicAuthHeader } from './basic-auth';
import {
  generateEmailAvatarColor,
  getEmailInitials,
  getFaviconDomain,
  getFaviconUrl,
} from './avatar-utils';
import { shownName } from './bidi';
import { singleLine, subjectLine } from './single-line';
import { cleanPreview } from './preview-text';
import { makeKeyedLane } from './lane';
import {
  PUSHED_BODY_PROPERTIES,
  PUSHED_BODY_VALUE_BYTES,
  clearPushedBodies,
  savePushedBody,
} from './pushed-body';
import { isMailboxMuted, normalizeNotificationMutes } from './notification-mutes';
import { mailNotificationMark, UNNAMED_MAIL } from './mail-notifications';
import {
  lastNotifiedKey,
  migrateLegacyPushKeys,
  notifiedIdsKey,
  pushSubscriptionDueForExtension,
  pushSubscriptionNeedsExtension,
  pushWithoutContentFor,
  accountMatchesPushLabel,
  readPushAccountIds,
  readPushJmapAccountIds,
  recordPushSubscriptionExpires,
  wantedPushSubscriptionExpires,
} from './push-notifications';

// Mirrors STORAGE_KEY in `stores/settings-store.ts`. The headless task can't
// import the Zustand store (would pull in React) so we read AsyncStorage
// directly. Keep this in sync if the store key ever changes.
const SETTINGS_STORAGE_KEY = 'webmail:settings:v1';
// Mirrors STORAGE_KEY in `stores/locale-store.ts`, for the same reason.
const LOCALE_STORAGE_KEY = 'webmail:locale:v1';
// Mirrors the persist name in `stores/account-store.ts`. Used to map the
// relay's `accountLabel` (= username) back to a local account when the JMAP
// account id is not known yet.
const ACCOUNT_REGISTRY_KEY = 'account-registry';

// Legacy state-change payloads carry no ids; look at this many newest unread
// inbox messages and notify the ones we have not shown yet.
const LEGACY_QUERY_LIMIT = 5;

const EMAIL_PROPERTIES = [
  'id', 'threadId', 'mailboxIds', 'keywords', 'size', 'receivedAt', 'from', 'subject', 'preview',
];
// Under the organisation rule pushWithoutContent: enough to pick what is new
// and unread, nothing that says who wrote or what about.
const CONTENT_FREE_EMAIL_PROPERTIES = ['id', 'threadId', 'keywords', 'receivedAt'];

interface PushPersistedSettings {
  emailNotificationsEnabled?: boolean;
  senderFavicons?: boolean;
  deleteAction?: string;
  notificationMutes?: unknown;
}

/** What the settings store persisted, or nothing on first launch and when unreadable. */
async function readPersistedSettings(): Promise<PushPersistedSettings> {
  try {
    const raw = await AsyncStorage.getItem(SETTINGS_STORAGE_KEY);
    return (raw ? (JSON.parse(raw) as PushPersistedSettings | null) : null) ?? {};
  } catch {
    return {};
  }
}

// On by default, also when unreadable.
async function emailNotificationsAllowed(): Promise<boolean> {
  return (await readPersistedSettings()).emailNotificationsEnabled !== false;
}

// The "Sender Favicons" setting covers notification icons as well as the
// in-app avatars: with it off the tray shows initials, and the sender's domain
// and the device's IP never reach the icon service. Off by default, like the
// store, and off when unreadable.
export async function senderFaviconsAllowed(): Promise<boolean> {
  return (await readPersistedSettings()).senderFavicons === true;
}

// The "Delete Action" setting, as far as a notification's Delete honours it:
// "Move to Trash and mark as read" marks the message read on the way (#86).
// "Delete Permanently" still only moves to Trash: a notification never
// destroys mail (#68).
async function notificationDeleteMarksRead(): Promise<boolean> {
  return (await readPersistedSettings()).deleteAction === 'trash-and-read';
}

/** The app's language: the in-app override, else the device's. */
export async function notificationLocale(): Promise<LocaleCode> {
  try {
    const raw = await AsyncStorage.getItem(LOCALE_STORAGE_KEY);
    const override = raw ? (JSON.parse(raw) as { override?: unknown }).override : null;
    if (typeof override === 'string' && isSupportedLocale(override)) return override;
  } catch { /* the device language it is */ }
  return detectDeviceLocale();
}

interface ShowNotificationOptions {
  notificationId: string;
  title: string;
  body: string;
  preview?: string;
  initials: string;
  bgColorHex: string;
  iconUrl?: string;
  emailId: string;
  threadId: string;
  subject?: string;
  senderName?: string;
  senderEmail?: string;
  receivedAt?: string;
  // Left out for a notification that names no login (showPlainNotification).
  accountId?: string;
  // The JMAP account the message lives in - a group or shared mailbox's
  // account rather than the user's own - so a tap opens it there.
  jmapAccountId?: string;
  // The mailboxes the message was in, so a change push can tell it moved (#96).
  mailboxIds?: string[];
  // Android notification group: one per account so the tray bundles
  // several deliveries under a "+N more" summary instead of stacking them.
  groupKey: string;
  groupTitle: string;
  markReadLabel?: string;
  deleteLabel?: string;
  // Whether Delete asks to unlock the phone first (#85). Delete only ever
  // moves the message to Trash; with a Trash to move it to, nothing is lost
  // and the action runs from the lock screen and the open shade. Without
  // one, or when that is not known, the unlock stays.
  deleteNeedsUnlock?: boolean;
  replyLabel?: string;
  // Left out where the organisation turned archiving off.
  archiveLabel?: string;
  // A sign-in code to offer for copying, with its labels.
  verificationCode?: string;
  copyCodeLabel?: string;
  codeCopiedLabel?: string;
  // The login's organisation wants notifications without content: the
  // account's group summary takes no lines from the other notifications in
  // the group, which may be message notifications just taken out.
  withoutContent?: true;
  // The account and messages a notification for no one message stands for
  // (a message notification stands for its `emailId` in `accountId`). A
  // notification for messages of an account is posted once per message: the
  // native side reads the account's notified ids, posts unless all of them
  // are there and records them, under one lock per account shared with the
  // native push lookup. Without ids it is posted each time, but not once the
  // account's notifications were cleared.
  notified?: { accountId: string; ids: string[] };
}

interface BulwarkFcmNative {
  // Resolves false when the messages were notified before and nothing was posted.
  showNotification(opts: ShowNotificationOptions): Promise<boolean>;
}

/**
 * What the relay puts in the FCM data payload (repos/relay/src/fcm.ts). All
 * values are strings; `emailIds` and `changed` are JSON-encoded.
 */
export interface RelayPushData {
  kind: 'jmap-email-push' | 'jmap-state-change' | null;
  accountLabel: string | null;
  // JMAP primary account id the push was generated for.
  jmapAccountId: string | null;
  emailIds: string[];
  changed: Record<string, Record<string, string>> | null;
}

export function parseRelayPushData(data: unknown): RelayPushData {
  const out: RelayPushData = {
    kind: null,
    accountLabel: null,
    jmapAccountId: null,
    emailIds: [],
    changed: null,
  };
  if (!data || typeof data !== 'object') return out;
  const d = data as Record<string, unknown>;
  if (d.kind === 'jmap-email-push' || d.kind === 'jmap-state-change') out.kind = d.kind;
  if (typeof d.accountLabel === 'string' && d.accountLabel) out.accountLabel = d.accountLabel;
  if (typeof d.accountId === 'string' && d.accountId) out.jmapAccountId = d.accountId;
  if (typeof d.emailIds === 'string') {
    try {
      const parsed = JSON.parse(d.emailIds) as unknown;
      if (Array.isArray(parsed)) {
        out.emailIds = parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
      }
    } catch {
      // malformed - treat as no ids
    }
  } else if (Array.isArray(d.emailIds)) {
    out.emailIds = d.emailIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  }
  if (typeof d.changed === 'string') {
    try {
      const parsed = JSON.parse(d.changed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.changed = parsed as Record<string, Record<string, string>>;
      }
    } catch {
      // ignore
    }
  } else if (d.changed && typeof d.changed === 'object' && !Array.isArray(d.changed)) {
    out.changed = d.changed as Record<string, Record<string, string>>;
  }
  // Older relays only sent `changed`; the account id is its first key.
  if (!out.jmapAccountId && out.changed) {
    out.jmapAccountId = Object.keys(out.changed)[0] ?? null;
  }
  return out;
}

interface RegistryAccount {
  id: string;
  username?: string;
  serverUrl?: string;
}

async function readAccountRegistry(): Promise<RegistryAccount[]> {
  try {
    const raw = await AsyncStorage.getItem(ACCOUNT_REGISTRY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { state?: { accounts?: RegistryAccount[] } };
    return Array.isArray(parsed.state?.accounts) ? parsed.state!.accounts! : [];
  } catch {
    return [];
  }
}

export interface PushAccountMatch {
  accountIds: string[];
  // The push names messages, and more than one login may be the one they
  // were delivered to: see matchAccountsForPush.
  ambiguous: boolean;
}

/**
 * Pick the local account(s) a relay payload belongs to. Primary key is the
 * JMAP account id recorded at setup; the relay's `accountLabel` (= username)
 * is a weaker fallback, and also tells apart logins that share a JMAP account
 * id. When neither matches - a payload from a build that predates the id map -
 * every registered account is checked.
 *
 * JMAP account ids repeat across servers (Stalwart starts every server at the
 * same few), and so do message ids. A push naming messages that still fits
 * more than one login is `ambiguous`: each login would fetch those ids from
 * its own server and could show another server's message, so the caller
 * shows a plain notification instead. So is one whose label fits none of the
 * logins with its JMAP account id. A push without ids makes each login
 * look at its own newest mail, which is never another login's.
 */
export function matchAccountsForPush(
  payload: RelayPushData,
  pushAccountIds: string[],
  jmapAccountIds: Record<string, string>,
  registry: RegistryAccount[],
): PushAccountMatch {
  const byLabel = (ids: string[]) => (payload.accountLabel
    ? ids.filter((id) => accountMatchesPushLabel(id, payload.accountLabel!, registry.find((a) => a.id === id)?.username))
    : []);
  let accountIds = pushAccountIds;
  let unsure = false;
  const byJmapId = payload.jmapAccountId
    ? pushAccountIds.filter((id) => jmapAccountIds[id] === payload.jmapAccountId)
    : [];
  if (byJmapId.length > 0) {
    // Also a single match has to fit the label: group accounts are subscribed
    // too, and their ids come from the same short pool, so a push for another
    // login's group can carry this login's own id.
    const narrowed = byLabel(byJmapId);
    accountIds = narrowed.length > 0 ? narrowed : byJmapId;
    unsure = !!payload.accountLabel && narrowed.length === 0;
  } else {
    const labelled = byLabel(pushAccountIds);
    if (labelled.length > 0) accountIds = labelled;
  }
  return { accountIds, ambiguous: (unsure || accountIds.length > 1) && payload.emailIds.length > 0 };
}

async function readNotifiedIds(accountId: string): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(notifiedIdsKey(accountId));
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((s): s is string => typeof s === 'string');
    }
  } catch {
    // fall through
  }
  // Pre-ring builds stored a single id; honour it so the upgrade does not
  // re-notify the newest message.
  const legacy = await AsyncStorage.getItem(lastNotifiedKey(accountId));
  return legacy ? [legacy] : [];
}

// One lane per account for each use of its notified ids, from reading them
// through the lookups to the notifications posted: two pushes for an account
// that come together look up the same new mail once. The native side writes
// the ids, and is what keeps a mail from being posted twice
// (ShowNotificationOptions.notified), also against a push the native
// lookup handles. Another account's pushes do not wait for a slow server. A
// session is opened before entering, outside the lane: an OAuth token
// refresh has no deadline and would hold up every push behind it.
const notifiedIdsLane = makeKeyedLane();

// ─── Detached JMAP access ───────────────────────────────
// The headless task may run inside the live RN instance (app foregrounded a
// moment ago) where the UI is using the singleton jmapClient. Re-binding the
// singleton to another account mid-flight sends UI requests with the wrong
// credentials, so every request here goes through its own session fetched
// from the account's stored credentials - same pattern as api/unified-inbox.

interface DetachedSession {
  apiUrl: string;
  authHeader: string;
  jmapAccountId: string;
  // The session's accounts: the login's group accounts decide which scopes
  // of its organisation policy apply.
  accounts: JMAPSession['accounts'];
  // The name the server signed the login in as (session `username`).
  username?: string;
}

function authHeaderFor(creds: StoredCredentials): string {
  if (creds.accessToken) return `Bearer ${creds.accessToken}`;
  return basicAuthHeader(creds);
}

function originOf(url: string): string | null {
  const m = url.match(/^(https?:\/\/[^/?#]+)/i);
  return m ? m[1] : null;
}

// Same intent as JMAPClient.rewriteSessionUrls: point the advertised apiUrl at
// the origin we actually connected to (servers often self-report unreachable
// container-internal hosts).
function rewriteApiUrl(session: JMAPSession, serverUrl: string): string {
  const serverOrigin = originOf(serverUrl);
  const apiOrigin = originOf(session.apiUrl);
  if (!apiOrigin || !serverOrigin || apiOrigin === serverOrigin) return session.apiUrl;
  return serverOrigin + session.apiUrl.slice(apiOrigin.length);
}

/**
 * How long one request of the push task may go unanswered. React Native's
 * HTTP client has no timeout of its own, so a request on a dead connection
 * waited until the task's 30 s were up and ended without any notification
 * (#94). This leaves time for the session and the lookup, and the failure
 * still shows the generic one.
 */
export const PUSH_REQUEST_TIMEOUT_MS = 10_000;

/** secureFetch that gives up after PUSH_REQUEST_TIMEOUT_MS. */
async function fetchInTime(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PushLookupError(`No answer within ${PUSH_REQUEST_TIMEOUT_MS} ms`));
    }, PUSH_REQUEST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      secureFetch(url, { ...init, signal: controller.signal, timeoutMs: PUSH_REQUEST_TIMEOUT_MS }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function openDetachedSession(accountId: string): Promise<DetachedSession | null> {
  let creds = await jmapClient.getStoredCredentials(accountId);
  if (!creds) return null;
  creds = await freshStoredCredentials(accountId, creds);
  const baseUrl = creds.serverUrl.replace(/\/+$/, '');
  const authHeader = authHeaderFor(creds);
  const res = await fetchInTime(`${baseUrl}/.well-known/jmap`, {
    headers: { Authorization: authHeader, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Session discovery failed: ${res.status}`);
  const session = (await res.json()) as JMAPSession;
  const jmapAccountId =
    session.primaryAccounts?.[CAPABILITIES.MAIL]
    || session.primaryAccounts?.[CAPABILITIES.CORE]
    || Object.keys(session.accounts ?? {})[0]
    || null;
  if (!jmapAccountId) return null;
  return {
    apiUrl: rewriteApiUrl(session, baseUrl), authHeader, jmapAccountId, accounts: session.accounts ?? {},
    ...(typeof session.username === 'string' ? { username: session.username } : {}),
  };
}

/**
 * The lookup for a push failed: the server, the session or a method answered
 * with an error. That is not "nothing new" (webmail #1041): the push said
 * something arrived, so a generic notification is shown instead of none.
 */
export class PushLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushLookupError';
  }
}

/** The first response, or a PushLookupError when the method failed. */
function methodResult(
  responses: Array<[string, Record<string, any>, string]>,
  method: string,
): Record<string, any> {
  const [name, body] = responses[0] ?? [];
  if (name !== method) {
    const type = name === 'error' && typeof body?.type === 'string' ? body.type : name ?? 'no response';
    throw new PushLookupError(`${method} failed: ${type}`);
  }
  return body ?? {};
}

const PUSHED_BODY_BATCH = 5;
const PUSHED_BODY_ARGS = {
  properties: PUSHED_BODY_PROPERTIES,
  fetchTextBodyValues: true,
  fetchHTMLBodyValues: true,
  maxBodyValueBytes: PUSHED_BODY_VALUE_BYTES,
};

async function jmapPost(
  session: DetachedSession,
  methodCalls: JMAPMethodCall[],
): Promise<Array<[string, Record<string, any>, string]>> {
  const response = await fetchInTime(session.apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: session.authHeader },
    body: JSON.stringify({ using: [CAPABILITIES.CORE, CAPABILITIES.MAIL], methodCalls }),
  });
  if (!response.ok) throw new Error(`JMAP request failed: ${response.status}`);
  const body = await response.json();
  return body.methodResponses ?? [];
}

/**
 * The messages to notify, and whether their account has a Trash for the
 * notification's Delete to move them to (asked in the same request). An
 * answer without the folders counts as no Trash.
 */
async function detachedGetEmails(
  session: DetachedSession,
  accountId: string,
  ids: string[],
  properties: string[] = EMAIL_PROPERTIES,
): Promise<{ emails: Email[]; hasTrash: boolean }> {
  const responses = await jmapPost(session, [
    ['Email/get', { accountId, ids, properties }, '0'],
    ['Mailbox/get', { accountId, properties: ['id', 'role'] }, '1'],
  ]);
  const body = methodResult(responses, 'Email/get');
  return { emails: (body.list as Email[]) ?? [], hasTrash: answerHasTrash(responses) };
}

/** Whether the Mailbox/get answer (call id '1') lists a Trash. */
export function answerHasTrash(responses: Array<[string, Record<string, any>, string]>): boolean {
  const answer = responses.find(([name, , id]) => name === 'Mailbox/get' && id === '1');
  const list = answer?.[1]?.list;
  return Array.isArray(list) && list.some((m: Mailbox) => m?.role === 'trash');
}

async function detachedNewestUnreadInboxIds(
  session: DetachedSession,
  limit: number,
  accountId: string,
): Promise<string[]> {
  const mailboxResponses = await jmapPost(session, [
    ['Mailbox/get', { accountId, properties: ['id', 'role'] }, '0'],
  ]);
  const mbBody = methodResult(mailboxResponses, 'Mailbox/get');
  const inbox = ((mbBody.list as Mailbox[]) ?? []).find((m) => m.role === 'inbox');
  if (!inbox) return [];
  // The email push filter leaves out a muted folder (#78); a push without
  // ids did not go through that filter.
  const mutes = normalizeNotificationMutes((await readPersistedSettings()).notificationMutes);
  if (isMailboxMuted(mutes, accountId, inbox.id)) return [];
  const queryResponses = await jmapPost(session, [
    [
      'Email/query',
      {
        accountId,
        filter: { inMailbox: inbox.id, notKeyword: '$seen' },
        sort: [{ property: 'receivedAt', isAscending: false }],
        limit,
      },
      '0',
    ],
  ]);
  const qBody = methodResult(queryResponses, 'Email/query');
  return (qBody.ids as string[]) ?? [];
}

// Types that may mean new mail: `EmailDelivery`, and `Email`/`Mailbox`, which
// new mail changes too. A subscription made by an older build listens to them
// until the launch-time resync replaces its types, and a server without
// `EmailDelivery` has only them. `Email` without `EmailDelivery` is a change
// to mail already there (#96), which the native router handles without this
// task. Keep in sync with MAIL_TYPES in PushRouting.kt.
const MAIL_TYPES = ['EmailDelivery', 'Email', 'Mailbox'];

/**
 * A StateChange push in which no account got new mail: only contact or
 * calendar changes, which the native push router already turned into device
 * syncs (#34, docs/device-sync.md "Triggers"), or `Email` changes without
 * `EmailDelivery` (#96), which it hands to the native check of the shown
 * notifications (where native code runs: not on Android 7, nor on iOS,
 * which doesn't subscribe to `Email`). Without new mail there is
 * nothing to notify, and the legacy path (the newest unread mail) must not
 * run for it. A missing map, or one that names no type, keeps the old
 * behaviour, and an account entry it can't read may be mail. The same rules
 * as PushRouting.decide, so the two never disagree about a push.
 */
export function carriesNoMail(payload: RelayPushData): boolean {
  if (payload.kind !== 'jmap-state-change' || !payload.changed) return false;
  const entries: unknown[] = Object.values(payload.changed);
  if (entries.some((types) => !types || typeof types !== 'object' || Array.isArray(types))) return false;
  const types = entries.flatMap((entry) => Object.keys(entry as Record<string, unknown>));
  if (types.length === 0) return false;
  return !entries.some((entry) => {
    const accountTypes = Object.keys(entry as Record<string, unknown>);
    if (accountTypes.includes('Email') && !accountTypes.includes('EmailDelivery')) return false;
    return accountTypes.some((type) => MAIL_TYPES.includes(type));
  });
}

// Fired by BulwarkPushTaskService when a data FCM message arrives. Runs in a
// short-lived headless JS runtime - keep it fast, catch all errors, and always
// resolve so the native service can release its wake lock. Never touches the
// singleton jmapClient's session (see "Detached JMAP access" above).
export async function pushBackgroundTask(data: unknown): Promise<void> {
  try {
    const payload = parseRelayPushData(data);
    if (carriesNoMail(payload)) return;

    if (!(await emailNotificationsAllowed())) return;
    // Nothing is shown then, but the subscriptions are still extended.
    const quiet = isNotificationQuietNow(await notificationActionSettings());

    await migrateLegacyPushKeys();

    const accountIds = await readPushAccountIds();
    if (accountIds.length === 0) return;

    const registry = await readAccountRegistry();
    // Without the account store loaded, account ids are still the ones the
    // registry holds (see generateAccountId).
    setKnownAccounts(registry.filter((a): a is KnownAccount => !!a.username && !!a.serverUrl));
    const jmapAccountIds = await readPushJmapAccountIds();
    const match = matchAccountsForPush(payload, accountIds, jmapAccountIds, registry);
    const marks = new Map([UNNAMED_MAIL, ...match.accountIds].map((id) => [id, mailNotificationMark(id)]));
    if (match.ambiguous && !quiet) await showPlainNotification(payload, match.accountIds, registry, marks.get(UNNAMED_MAIL)!);

    for (const accountId of match.accountIds) {
      const mark = marks.get(accountId)!;
      try {
        await processAccountForPush(accountId, payload, !match.ambiguous, mark);
      } catch (err) {
        console.warn(
          '[push] background check failed for account',
          accountId,
          err instanceof Error ? err.message : err,
        );
        // Something arrived; say so even though the lookup couldn't say what.
        // Under the organisation's rule (without the session, any scope that
        // turns it on counts) the group summary takes no lines either.
        if (!quiet && !match.ambiguous && !(payload.kind === 'jmap-state-change' && payload.emailIds.length === 0 && payload.changed && !Object.values(payload.changed).some((entry) => !!entry && typeof entry === 'object' && 'EmailDelivery' in entry))) {
          const withoutContent = await pushWithoutContentFor(accountId, null).catch(() => true);
          await showAccountNotification(accountId, payload, registry, mark, withoutContent).catch(() => undefined);
        }
      }
    }
  } catch (error) {
    console.warn(
      '[push] background task failed:',
      error instanceof Error ? error.message : error,
    );
  }
}

/** Messages worth a notification: unread, not junk, not draft, not shown before. */
export function selectNotifiableEmails(emails: Email[], alreadyNotified: readonly string[]): Email[] {
  const seen = new Set(alreadyNotified);
  return emails.filter((email) => {
    if (!email?.id || seen.has(email.id)) return false;
    const keywords = email.keywords ?? {};
    if (keywords.$seen || keywords.$junk || keywords.$draft) return false;
    return true;
  });
}

/**
 * Push the account's subscription expiry forward from the background (see
 * pushSubscriptionDueForExtension). Best effort: anything unexpected leaves
 * it to the next launch.
 */
async function extendPushSubscription(accountId: string, session: DetachedSession): Promise<void> {
  const due = await pushSubscriptionDueForExtension(accountId);
  if (!due) return;
  const subscriptionOf = (responses: Array<[string, Record<string, any>, string]>, callId: string) => {
    const response = responses.find((r) => r[2] === callId);
    if (response?.[0] !== 'PushSubscription/get') return undefined;
    return (response[1].list as Array<{ id: string; deviceClientId?: string; expires?: string | null }> | undefined)
      ?.find((s) => s.id === due.id);
  };
  const properties = ['id', 'deviceClientId', 'expires'];
  // Stalwart reuses the ids of destroyed subscriptions: extend only our own.
  const current = subscriptionOf(
    await jmapPost(session, [['PushSubscription/get', { ids: [due.id], properties }, '0']]),
    '0',
  );
  if (!current || (current.deviceClientId && due.deviceClientId && current.deviceClientId !== due.deviceClientId)) return;
  // The recorded expiry was stale: the server's copy has time left.
  if (current.expires && !pushSubscriptionNeedsExtension(current.expires)) {
    await recordPushSubscriptionExpires(accountId, current.expires);
    return;
  }
  const responses = await jmapPost(session, [
    ['PushSubscription/set', { update: { [due.id]: { expires: wantedPushSubscriptionExpires() } } }, '0'],
    // The update's answer doesn't say what the server settled on.
    ['PushSubscription/get', { ids: [due.id], properties }, '1'],
  ]);
  const extended = subscriptionOf(responses, '1');
  if (extended?.expires) await recordPushSubscriptionExpires(accountId, extended.expires);
}

// `notify` is false for an ambiguous push (see matchAccountsForPush): each
// login it may belong to still keeps its subscription alive.
async function processAccountForPush(accountId: string, payload: RelayPushData, notify: boolean, mark: number): Promise<void> {
  const session = await openDetachedSession(accountId);
  if (!session) return;
  try {
    if (notify) await notifiedIdsLane(accountId, async () => {
      if (payload.emailIds.length) return notifyForPush(accountId, session, payload, mark);
      const changes = Object.entries(payload.changed ?? {});
      const targets = changes.length
        ? changes.filter(([id, types]) => !carriesNoMail({ ...payload, changed: { [id]: types } })).map(([id]) => id)
        : [payload.jmapAccountId ?? session.jmapAccountId];
      let firstError: unknown;
      for (const id of targets) {
        if (id !== session.jmapAccountId && !session.accounts[id]) continue;
        try {
          await notifyForPush(accountId, session, { ...payload, jmapAccountId: id }, mark);
        } catch (err) {
          if (firstError === undefined) firstError = err;
        }
      }
      if (firstError !== undefined) throw firstError;
    });
  } finally {
    await extendPushSubscription(accountId, session).catch(() => undefined);
  }
}

function mailNotificationTag(accountId: string, jmapAccountId: string, emailId: string): string {
  return `mail:${accountId.length}:${accountId}:${jmapAccountId}:${emailId}`;
}

async function notifyForPush(accountId: string, session: DetachedSession, payload: RelayPushData, mark: number): Promise<void> {
  const actionSettings = await notificationActionSettings();
  if (isNotificationQuietNow(actionSettings)) return;
  const ring = await readNotifiedIds(accountId);
  const scope = payload.jmapAccountId ?? session.jmapAccountId;
  const prefix = scope === session.jmapAccountId ? '' : `${scope}/`;
  const key = (id: string) => `${prefix}${id}`;
  const alreadyNotified = prefix
    ? ring.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length))
    : ring.filter((id) => !id.includes('/'));
  // The login's organisation wants notifications that say only that there
  // is new mail: sender, subject and preview are not even fetched.
  const withoutContent = await pushWithoutContentFor(accountId, session.accounts, session.jmapAccountId, session.username);
  if (withoutContent) {
    await clearShownMessageNotifications(accountId, ring);
    await clearPushedBodies(possibleCredentialsKeys(accountId));
  }
  const properties = withoutContent ? CONTENT_FREE_EMAIL_PROPERTIES : EMAIL_PROPERTIES;
  let candidates: Email[];
  let hasTrash = false;
  const emailAccountId = payload.jmapAccountId ?? session.jmapAccountId;

  if (payload.emailIds.length > 0) {
    // EmailPush (or a relay that forwards ids): fetch exactly the delivered
    // messages. The push may concern a shared account the user has access
    // to, in which case the ids live under that JMAP account.
    const fresh = payload.emailIds.filter((id) => !alreadyNotified.includes(id));
    if (fresh.length === 0) return;
    ({ emails: candidates, hasTrash } = await detachedGetEmails(session, emailAccountId, fresh, properties));
  } else {
    // Legacy `jmap-state-change` payload without ids: look at the newest
    // unread inbox messages and notify the ones not shown before. The ring
    // of notified ids (rather than a single "last" id) is what keeps a
    // message read elsewhere from surfacing the next older one.
    const ids = await detachedNewestUnreadInboxIds(session, LEGACY_QUERY_LIMIT, emailAccountId);
    const fresh = ids.filter((id) => !alreadyNotified.includes(id));
    if (fresh.length === 0) return;
    ({ emails: candidates, hasTrash } = await detachedGetEmails(session, emailAccountId, fresh, properties));
  }

  const toNotify = selectNotifiableEmails(candidates, alreadyNotified);
  if (toNotify.length === 0) return;

  const native = NativeModules.BulwarkFcm as BulwarkFcmNative | undefined;
  if (!native?.showNotification) return;

  // Oldest first so the newest ends up on top of the tray.
  const ordered = [...toNotify].sort(
    (a, b) => new Date(a.receivedAt ?? 0).getTime() - new Date(b.receivedAt ?? 0).getTime(),
  );
  const registry = await readAccountRegistry();
  if (withoutContent) {
    // One notification per account, however many messages came: the
    // account's name and nothing about them, no actions, and a tap opens
    // the app as it is.
    await showAccountNotification(accountId, payload, registry, mark, true, ordered.map((e) => key(e.id)).reverse());
    return;
  }

  const groupKey = `bulwark-mail:${accountId}`;
  // With the server when another login has the same username.
  const groupTitle = pushAccountLabel(
    accountId,
    payload.accountLabel ?? accountId.split('@')[0] ?? accountId,
    registry,
  );
  const favicons = await senderFaviconsAllowed();
  const locale = await notificationLocale();
  const archiveLabel = (await readArchiveEnabledFor(accountId))
    ? translate(locale, 'email_viewer.archive', 'Archive')
    : undefined;
  const { showVerificationCodes } = actionSettings;
  const mutes = normalizeNotificationMutes((await readPersistedSettings()).notificationMutes);
  const unmuted = ordered.filter((email) => {
    const mbIds = Object.keys(email.mailboxIds ?? {});
    if (mbIds.length === 0) return !mutes.accounts.includes(emailAccountId);
    return !mbIds.every((id) => isMailboxMuted(mutes, emailAccountId, id));
  });
  if (unmuted.length === 0) return;

  // Bounded body fetch for fresh messages whose subject/preview had no code (non-fatal).
  const bodyCodes = new Map<string, string>();
  const saved = new Set<string>();
  const bodySource = {
    owner: storedCredentialsKey(accountId),
    jmapAccountId: emailAccountId,
    isCleared: () => mailNotificationMark(accountId) !== mark,
  };
  if (showVerificationCodes) {
    const needBodyIds = unmuted
      .filter((email) => !notificationCode(email, true) && isFreshForVerificationCode(email.receivedAt))
      .slice(0, 5)
      .map((email) => email.id);
    if (needBodyIds.length > 0) {
      try {
        const bodyRes = await jmapPost(session, [[
          'Email/get',
          {
            accountId: emailAccountId,
            ids: needBodyIds,
            ...PUSHED_BODY_ARGS,
          },
          'b0',
        ]]);
        const list = (bodyRes.find(([name, , id]) => name === 'Email/get' && id === 'b0')?.[1]?.list as Email[] | undefined) ?? [];
        for (const item of list) {
          saved.add(item.id);
          await savePushedBody(bodySource, item);
          const text = verificationCodeBodyText(item);
          if (!text) continue;
          const orig = unmuted.find((e) => e.id === item.id);
          const found = findVerificationCode(orig?.subject, text);
          if (found) bodyCodes.set(item.id, found);
        }
      } catch {
        // Non-fatal: still post the notification without a body-derived code.
      }
    }
  }

  for (const email of unmuted) {
    const from = email.from?.[0];
    const name = shownName(from);
    const address = from?.email ?? '';
    const title = name || address || translate(locale, 'notifications.new_email', 'New email');
    const body = subjectLine(email.subject) || translate(locale, 'email_viewer.no_subject', '(No Subject)');
    const initials = getEmailInitials(name, address);
    const bgColorHex = hslToHex(generateEmailAvatarColor(name, address));
    const faviconDomain = favicons ? getFaviconDomain(address) : null;
    const iconUrl = faviconDomain ? getFaviconUrl(faviconDomain) : undefined;

    // No leading style sheet or preheader padding (webmail #1136).
    const preview = singleLine(cleanPreview(email.preview)) || undefined;
    const markReadLabel = translate(locale, 'email_viewer.mark_read', 'Mark as read');
    const deleteLabel = translate(locale, 'email_viewer.delete', 'Delete');
    const replyLabel = translate(locale, 'email_viewer.reply', 'Reply');
    const code = notificationCode(email, showVerificationCodes) ?? (showVerificationCodes ? (bodyCodes.get(email.id) ?? null) : null);

    await postUnlessCleared(native, accountId, mark, {
      notificationId: mailNotificationTag(accountId, emailAccountId, email.id),
      notified: { accountId, ids: [key(email.id)] },
      title,
      body,
      preview,
      initials,
      bgColorHex,
      iconUrl,
      emailId: email.id,
      threadId: email.threadId,
      subject: email.subject ?? undefined,
      senderName: name || undefined,
      senderEmail: address || undefined,
      receivedAt: email.receivedAt ?? undefined,
      accountId,
      jmapAccountId: emailAccountId,
      mailboxIds: Object.keys(email.mailboxIds ?? {}),
      groupKey,
      groupTitle,
      markReadLabel,
      deleteLabel,
      deleteNeedsUnlock: !hasTrash,
      replyLabel,
      archiveLabel,
      ...(code
        ? {
          verificationCode: code,
          copyCodeLabel: translate(locale, 'email_viewer.verification_code.copy', 'Copy code {code}', { code }),
          codeCopiedLabel: translate(locale, 'email_viewer.verification_code.copied', 'Code copied'),
        }
        : {}),
    });
  }

  const unsaved = unmuted.filter((email) => !saved.has(email.id)).slice(-PUSHED_BODY_BATCH).map((email) => email.id);
  if (unsaved.length === 0) return;
  try {
    const responses = await jmapPost(session, [
      ['Email/get', { accountId: emailAccountId, ids: unsaved, ...PUSHED_BODY_ARGS }, 'b1'],
    ]);
    const list = (methodResult(responses, 'Email/get').list as Email[] | undefined) ?? [];
    for (const item of list) await savePushedBody(bodySource, item);
  } catch {
    return;
  }
}

/**
 * Post a notification of `accountId`, unless the account's notifications were
 * cleared since `mark` was taken (see lib/mail-notifications): it was signed
 * out, or its data deleted, while the push was looked up. The native side
 * covers the time from this call on.
 */
async function postUnlessCleared(
  native: BulwarkFcmNative,
  accountId: string,
  mark: number,
  opts: ShowNotificationOptions,
): Promise<void> {
  if (mailNotificationMark(accountId) !== mark) return;
  await native.showNotification(opts);
}

/**
 * New mail without saying which message: for a push more than one login may
 * belong to. It carries no message and no login, so it has no actions and a
 * tap opens the app as it is; empty ids, which the tap handler refuses, keep
 * it from opening anything (NotificationTapStore).
 */
async function showPlainNotification(
  payload: RelayPushData,
  candidateIds: readonly string[],
  registry: RegistryAccount[],
  mark: number,
): Promise<void> {
  const native = NativeModules.BulwarkFcm as BulwarkFcmNative | undefined;
  if (!native?.showNotification) return;
  const locale = await notificationLocale();
  // The same username on two servers: name the servers it may be from.
  const label = ambiguousPushLabel(candidateIds, payload.accountLabel ?? '', registry);
  await postUnlessCleared(native, UNNAMED_MAIL, mark, {
    notificationId: `mail-plain:${payload.jmapAccountId ?? ''}:${payload.emailIds[0] ?? ''}`,
    title: translate(locale, 'notifications.new_email', 'New email'),
    body: label,
    initials: getEmailInitials(label, ''),
    bgColorHex: hslToHex(generateEmailAvatarColor(label, '')),
    emailId: '',
    threadId: '',
    groupKey: `bulwark-mail:${UNNAMED_MAIL}`,
    groupTitle: label || 'Bulwark',
    notified: { accountId: UNNAMED_MAIL, ids: [] },
  });
}

/**
 * New mail in `accountId` without saying which: for mail that couldn't be
 * looked up (webmail #1041), and for every new mail while the login's
 * organisation wants notifications without content. The account's name and
 * no message, so a tap opens the app as it is. One per account; the next
 * one replaces it rather than stacking up.
 */
async function showAccountNotification(
  accountId: string,
  payload: RelayPushData,
  registry: RegistryAccount[],
  mark: number,
  withoutContent = false,
  notifiedIds: string[] = [],
): Promise<void> {
  const native = NativeModules.BulwarkFcm as BulwarkFcmNative | undefined;
  if (!native?.showNotification) return;
  const locale = await notificationLocale();
  const label = pushAccountLabel(accountId, payload.accountLabel ?? accountId.split('@')[0] ?? accountId, registry);
  await postUnlessCleared(native, accountId, mark, {
    notificationId: `mail-unknown:${accountId}`,
    title: translate(locale, 'notifications.new_email', 'New email'),
    body: label,
    initials: getEmailInitials(label, ''),
    bgColorHex: hslToHex(generateEmailAvatarColor(label, '')),
    emailId: '',
    threadId: '',
    groupKey: `bulwark-mail:${accountId}`,
    groupTitle: label,
    ...(withoutContent ? { withoutContent: true as const } : {}),
    notified: { accountId, ids: notifiedIds },
  });
}

/**
 * Takes the account's message notifications still in the tray out of it,
 * for a login whose organisation wants notifications without content: those
 * posted before the rule came on show sender and subject. They are the ones
 * tagged `mail:<id>` (BulwarkFcmModule) for an id this account notified;
 * expo-notifications lists them as foreign notifications by tag and id.
 * Where it can't (no tray access in this runtime), they stay until dismissed.
 */
async function clearShownMessageNotifications(accountId: string, notifiedIds: readonly string[]): Promise<void> {
  const prefix = `mail:${accountId.length}:${accountId}:`;
  try {
    const ids = new Set(notifiedIds.map((id) => (id.includes('/') ? id.slice(id.indexOf('/') + 1) : id)));
    const shown = await Notifications.getPresentedNotificationsAsync();
    for (const notification of shown) {
      const identifier = notification.request.identifier;
      const tag = /^expo-notifications:\/\/foreign_notifications\?(?:.*&)?tag=([^&]*)/.exec(identifier)?.[1];
      const decoded = tag ? decodeURIComponent(tag) : '';
      if (decoded.startsWith(prefix) || (decoded.startsWith('mail:') && ids.has(decoded.slice('mail:'.length)))) {
        await Notifications.dismissNotificationAsync(identifier);
      }
    }
  } catch (err) {
    console.warn('[push] could not clear earlier notifications', err instanceof Error ? err.message : err);
  }
}

function hslToHex(hsl: string): string {
  // The avatar colours are hex now (avatar-utils generateEmailAvatarColor).
  if (/^#[0-9a-f]{6}$/i.test(hsl)) return hsl;
  const match = hsl.match(/hsl\(\s*(\d+)\s*,\s*(\d+)%\s*,\s*(\d+)%\s*\)/);
  if (!match) return '#2563eb';
  const h = Number(match[1]);
  const s = Number(match[2]) / 100;
  const l = Number(match[3]) / 100;
  const a = s * Math.min(l, 1 - l);
  const component = (n: number): string => {
    const k = (n + h / 30) % 12;
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * c).toString(16).padStart(2, '0');
  };
  return `#${component(0)}${component(8)}${component(4)}`;
}

export interface NotificationActionPayload {
  action: 'markRead' | 'delete' | 'archive';
  emailId: string;
  accountId: string;
  jmapAccountId?: string;
}

export function parseNotificationActionPayload(data: unknown): NotificationActionPayload | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const action = (d.action ?? d['bulwark.notification.action']) as NotificationActionPayload['action'] | undefined;
  const emailId = (d.emailId ?? d['bulwark.notification.emailId']) as string | undefined;
  const accountId = (d.accountId ?? d['bulwark.notification.accountId']) as string | undefined;
  const jmapAccountId = (d.jmapAccountId ?? d['bulwark.notification.jmapAccountId']) as string | undefined;

  if ((action === 'markRead' || action === 'delete' || action === 'archive') && emailId && accountId) {
    return { action, emailId, accountId, jmapAccountId };
  }
  return null;
}

export async function handleNotificationAction(data: unknown): Promise<void> {
  const payload = parseNotificationActionPayload(data);
  if (!payload) {
    console.warn('[push] invalid notification action payload', data);
    return;
  }
  const { action, emailId, accountId, jmapAccountId } = payload;
  console.log(`[push] executing notification action "${action}" for email ${emailId}`);

  try {
    const session = await openDetachedSession(accountId);
    if (!session) {
      console.warn('[push] failed to open detached session for account', accountId);
      return;
    }
    const emailAccountId = jmapAccountId ?? session.jmapAccountId;

    if (action === 'markRead') {
      const res = await jmapPost(session, [
        [
          'Email/set',
          {
            accountId: emailAccountId,
            update: {
              [emailId]: { 'keywords/$seen': true },
            },
          },
          '0',
        ],
      ]);
      assertEmailUpdated(res, emailId);
    } else if (action === 'archive') {
      // The organisation may have turned archiving off since.
      if (!(await readArchiveEnabledFor(accountId))) return;
      const { archiveMode } = await notificationActionSettings();
      const outcome = await archiveFromNotification((calls) => jmapPost(session, calls), emailAccountId, emailId, archiveMode);
      if (outcome === 'refused') throw new Error(`Archive of ${emailId} was refused`);
    } else if (action === 'delete') {
      const mbRes = await jmapPost(session, [
        ['Mailbox/get', { accountId: emailAccountId, properties: ['id', 'role'] }, '0'],
      ]);
      const [mbName, mbBody] = mbRes[0] ?? [];
      const mailboxes = mbName === 'Mailbox/get' ? ((mbBody?.list as Mailbox[]) ?? []) : [];
      const trash = mailboxes.find((m) => m.role === 'trash');
      // Never destroy from a notification: without a Trash (a shared
      // account, or a Mailbox/get that failed) the message stays put.
      if (!trash) {
        console.warn('[push] no trash mailbox for notification delete', emailAccountId);
        return;
      }
      const patch: Record<string, unknown> = { mailboxIds: { [trash.id]: true } };
      if (await notificationDeleteMarksRead()) patch['keywords/$seen'] = true;
      const res = await jmapPost(session, [
        [
          'Email/set',
          {
            accountId: emailAccountId,
            update: {
              [emailId]: patch,
            },
          },
          '0',
        ],
      ]);
      assertEmailUpdated(res, emailId);
    }
  } catch (err) {
    console.warn('[push] notification action failed', action, emailId, err);
  }
}

function assertEmailUpdated(responses: Array<[string, Record<string, any>, string]>, emailId: string): void {
  const [name, body] = responses[0] ?? [];
  if (name !== 'Email/set' || !body?.updated || !(emailId in body.updated)) {
    throw new Error(`Email/set did not update ${emailId}: ${JSON.stringify(body?.notUpdated?.[emailId] ?? body ?? null)}`);
  }
}
