import { forgetCachedIdentities } from '../lib/identity-cache';
import { clearRescuedDrafts } from '../lib/compose-rescue';
import { clearAppCookies } from '../lib/app-cookies';
import { create } from 'zustand';
import {
  jmapClient,
  AuthenticationError,
  InvalidTokenError,
  NetworkError,
  SessionSupersededError,
  type ClientSnapshot,
} from '../api/jmap-client';
import type { JMAPSession } from '../api/types';
import { fetchAccountDisplayName, isStalwartSupported } from '../api/account-security';
import { useAccountStore, type AccountEntry } from './account-store';
import { useEmailStore } from './email-store';
import { useContactsStore } from './contacts-store';
import { useCalendarStore } from './calendar-store';
import { useSettingsStore } from './settings-store';
import { useFilterStore } from './filter-store';
import { useVacationStore } from './vacation-store';
import { useOutboxStore } from './outbox-store';
import { useOfflineCacheStore } from './offline-cache-store';
import { useSearchHistoryStore } from './search-history-store';
import { useCalendarSubscriptionsStore } from './calendar-subscriptions-store';
import {
  flushOwnTags,
  forgetMovedDeviceList,
  forgetOwnTagsForLogin,
  loginsWithUnsentOwnTags,
} from './keywords-store';
import { flushPersistedWrites } from './persist-storage';
import { clearEmailDetailCache } from '../lib/email-detail-cache';
import { clearBodyDocuments } from '../lib/email-body-document';
import { clearBodyHeights } from '../lib/body-heights';
import { clearVerifiedBrandSenders } from '../lib/avatar-bimi';
import { bumpStoreEpoch } from '../lib/store-epoch';
import { AccountLimitError, generateAccountId, MAX_ACCOUNTS } from '../lib/account-utils';
import {
  runWebmailHandoff,
  redeemPairingCode,
  HandoffCancelledError,
  HandoffError,
  PairingError,
  forgetRefreshRotations,
  type HandoffResult,
  type OAuthTokens,
} from '../lib/oauth';
import {
  discoverExternalProvider,
  discoverOAuthMetadata,
  endProviderSession,
  loginWithPkce,
  probeWebmail,
  findWebmailClientId,
  revokeRefreshToken,
  type OAuthMetadata,
} from '../lib/oauth-native';
import {
  teardownPushNotifications,
  teardownPushNotificationsForAccount,
} from '../lib/push-notifications';
import { clearOtherMailNotifications, clearUnnamedMailNotifications, forgetMailNotifications } from '../lib/mail-notifications';
import {
  beginNotificationOpen,
  peekInitialNotificationTap,
  waitForNotificationOpen,
} from '../lib/notification-launch';
import { prefetchNotificationMessage } from '../lib/notification-open';
import { reconcileServerFingerprint } from '../lib/server-change';
import { readServerFingerprint, sessionFingerprint } from '../lib/server-fingerprint';
import { deviceSyncSignedIn, releaseDeviceSyncBeforeSignOut } from '../device-sync/app/lifecycle';
import { perfMark } from '../lib/perf-marks';
import { abortable, isSignInCancelled, throwIfCancelled } from '../lib/sign-in-abort';
import { toAsciiEmail } from '../lib/idn';
import { DEFAULT_CLIENT_ID } from '../lib/totp-login';

// Persist middleware hydrates asynchronously on cold start. Without this
// guard, restoreSession() can read the account-store before AsyncStorage has
// loaded the previous active account, then short-circuit to LoginScreen even
// though the user is actually signed in.
//
// The wait is bounded. A failed read already resolves as an empty store (see
// persist-storage), but zustand never reports a hydration that throws later,
// in migrate or merge, or a storage call that never settles. Waiting on one
// of those left the app on the splash screen for good.
export const HYDRATION_TIMEOUT_MS = 5000;

async function waitForHydration(store: {
  persist: {
    hasHydrated: () => boolean;
    onFinishHydration: (cb: () => void) => () => void;
    getOptions: () => { name?: string };
  };
}): Promise<void> {
  if (store.persist.hasHydrated()) return;
  await new Promise<void>((resolve) => {
    const unsubscribe = store.persist.onFinishHydration(() => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
    const timer = setTimeout(() => {
      unsubscribe();
      console.warn(`[auth-store] '${store.persist.getOptions().name}' did not hydrate in time, continuing without it`);
      resolve();
    }, HYDRATION_TIMEOUT_MS);
  });
}

/**
 * An account whose stored sign-in the server refused, to be signed in to
 * again: the sign-in screen opens on it with the server and the username
 * filled in. The method is how it signed in: a pasted access token is asked
 * for again, a password account goes to the password form, an OAuth one to
 * the server's sign-in page.
 */
export interface ReauthTarget {
  accountId: string;
  serverUrl: string;
  username: string;
  method: 'password' | 'oauth' | 'token';
  /**
   * The Bulwark webmail the account signed in through, when it did. An OAuth
   * account signs in there again: its JMAP host may serve no webmail, and the
   * server's own OAuth would hand out a grant for another client.
   */
  webmailUrl?: string;
}

export interface AuthState {
  isAuthenticated: boolean;
  isLoading: boolean;
  hasRestoredSession: boolean;
  error: string | null;
  serverUrl: string | null;
  username: string | null;
  session: JMAPSession | null;
  accountId: string | null;
  activeAccountId: string | null;
  client: typeof jmapClient | null;
  /**
   * Set when a password sign-in was refused with "MFA code required"; the
   * login screen re-runs it with a code via `login(..., { totp })`. Cleared
   * on the next successful sign-in.
   */
  pendingTotpLogin: { serverUrl: string; username: string; password: string; webmailUrl?: string } | null;
  /** The account to sign in to again, set when its stored sign-in was refused. */
  reauth: ReauthTarget | null;

  login: (
    serverUrl: string,
    username: string,
    password: string,
    opts?: SignInOptions & { totp?: string },
  ) => Promise<void>;
  /** Access-token (Bearer) sign-in with a token the user pasted, e.g. a Fastmail API token. */
  loginWithToken: (serverUrl: string, token: string, opts?: SignInOptions) => Promise<void>;
  /** The browser sign-ins resolve false when the user closed the browser. */
  loginViaWebmail: (webmailUrl: string, opts?: SignInOptions) => Promise<boolean>;
  /** OAuth/OIDC (PKCE) straight against the mail server's authorization server. */
  loginViaOAuth: (serverUrl: string, opts?: SignInOptions) => Promise<boolean>;
  loginViaPairing: (webmailUrl: string, code: string, opts?: SignInOptions) => Promise<void>;
  logout: () => Promise<void>;
  /**
   * False when the user chose to stay signed in (device sync had changes it
   * could not upload). `keepUnsent` is for a sign-out the user did not ask
   * for (the organisation's session limit): the queued changes and messages
   * and the drafts kept on the device wait for the next sign-in.
   */
  logoutAll: (opts?: { keepUnsent?: boolean }) => Promise<boolean>;
  switchAccount: (accountId: string, opts?: { preferCache?: boolean; deferSync?: boolean }) => Promise<void>;
  /** Sign a non-active account out and drop its caches; the active one stays. */
  removeAccount: (accountId: string) => Promise<void>;
  restoreSession: () => Promise<boolean>;
  retrySession: () => Promise<boolean>;
  clearError: () => void;
  /** Ask for a new sign-in to an account (sets reauth). */
  requestReauth: (accountId: string) => Promise<void>;
  /**
   * Open the sign-in to an account that still works, for a new grant (a
   * Stalwart 1.0.3 grant with the account scopes); unlike requestReauth the
   * account is not marked as refused.
   */
  signInAgain: (accountId: string) => Promise<void>;
  clearReauth: () => void;
}

// The messages the viewer read, their rendered documents and their heights,
// held in memory only. Their keys name the server and login, but a signed-out
// user's mail has no business staying in memory at all.
function clearViewerCaches(): void {
  clearEmailDetailCache();
  clearBodyDocuments();
  clearBodyHeights();
}

// Wipe ALL cached feature data for ALL accounts. Used for logoutAll where
// the user is signing out of everything — we don't want stale snapshots
// lingering on disk for accounts that no longer exist.
function clearAllFeatureStores(): void {
  bumpStoreEpoch();
  useEmailStore.getState().clearAllAccounts();
  clearViewerCaches();
  useContactsStore.getState().reset();
  useCalendarStore.getState().reset();
  useFilterStore.getState().clearState();
  useVacationStore.getState().reset();
  clearVerifiedBrandSenders();
  clearDeviceWideAccountData();
  // Cache writes are held back briefly; get the signed-out data off disk now.
  void flushPersistedWrites();
}

// Kept across accounts, not per account, so they go only once nobody is
// signed in (webmail lib/sign-out-cleanup.ts): the recent searches name what
// the accounts' mail is about, and calendar feed URLs are often secret.
// Templates and tag names stay, as in the webmail: they are the user's own
// work on this device, not a copy of an account's data.
function clearDeviceWideAccountData(): void {
  useSearchHistoryStore.getState().clearRecentSearches();
  useCalendarSubscriptionsStore.getState().clearAll();
  void forgetMovedDeviceList();
  // The next sign-in's idle time counts from that sign-in, not from the
  // activity before this sign-out (lib/session-limits).
  void import('../lib/session-limits').then((m) => m.forgetActivity()).catch(() => undefined);
  // Cookies a server or its proxy set for the app (lib/app-cookies).
  void clearAppCookies();
  void clearUnnamedMailNotifications();
}

// The message copies an account kept for reading offline, and the window and
// total chosen for them.
async function forgetOfflineMail(accountId: string): Promise<void> {
  const offline = useOfflineCacheStore.getState();
  try {
    await offline.clearAccount(accountId);
    // The stored choices may not have been read yet.
    await offline.hydrateChoices();
    offline.forgetChoice(accountId);
  } catch (err) {
    console.warn('[auth-store] could not drop the offline mail of a removed account:', err);
  }
}

// Best-effort upload of unsent own-tag changes before credentials are cleared.
async function flushOwnTagsBeforeSignOut(loginId: string): Promise<void> {
  if (!loginsWithUnsentOwnTags().includes(loginId)) return;
  await Promise.race([
    flushOwnTags(loginId, { openSide: true }).catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 2500)),
  ]);
}

// What was kept for one login alone. `keepUnsent`: see logoutAll.
async function forgetAccountData(accountId: string, keepUnsent = false): Promise<void> {
  void forgetCachedIdentities(accountId);
  await forgetOwnTagsForLogin(accountId, { keepUnsent }).catch(() => undefined);
  if (!keepUnsent) {
    // Drafts its composers kept on the device while signed out of the server.
    void clearRescuedDrafts(accountId);
    // Queued offline mutations and sends belonging only to this login.
    await useOutboxStore.getState().clearAccount(accountId).catch(() => undefined);
  }
  await forgetOfflineMail(accountId);
}

// An account left the registry: signed out, or evicted because its
// credentials are gone or refused. Its own calendar feeds go now, since feed
// URLs are often secret; feeds made before they recorded their account stay
// until nobody is signed in. When it was the last account, the device-wide
// data goes too.
async function forgetRemovedAccount(accountId: string): Promise<void> {
  // Its credentials are gone by now, so no push finds anything new for it.
  await forgetMailNotifications(accountId);
  await forgetAccountData(accountId);
  try {
    const feeds = useCalendarSubscriptionsStore;
    // On a cold start the stored list may not have been read yet; written
    // before that, the filtered empty default would replace it.
    if (!feeds.persist.hasHydrated()) await feeds.persist.rehydrate();
    const { subscriptions } = feeds.getState();
    if (subscriptions.some((s) => s.localAccountId === accountId)) {
      feeds.setState({ subscriptions: subscriptions.filter((s) => s.localAccountId !== accountId) });
    }
  } catch (err) {
    console.warn('[auth-store] could not drop the calendar feeds of a removed account:', err);
  }
  if (useAccountStore.getState().accounts.length === 0) clearDeviceWideAccountData();
}

// Drop the named account from the email cache, then reset the (per-session,
// not yet per-account) contacts and calendar stores. Used by logout when
// signing one account out while others remain.
function clearAccountFeatureStores(accountId: string | null): void {
  if (accountId) {
    useEmailStore.getState().removeAccount(accountId);
  } else {
    useEmailStore.getState().clearAllAccounts();
  }
  clearViewerCaches();
  // Contacts and calendar stores aren't yet keyed by account — the safe
  // thing on logout is still to wipe them so the next account doesn't see
  // the previous user's data. Per-account caching for those stores is a
  // follow-up.
  useContactsStore.getState().reset();
  useCalendarStore.getState().reset();
  useFilterStore.getState().clearState();
  useVacationStore.getState().reset();
  void flushPersistedWrites();
}

// Once a session is up and before anything reads the account's caches: when
// the server behind it is not the one that filled them, they go (see
// lib/server-change). A failed check never blocks signing in; it runs again
// with the next session. Resolves to true when the caches were dropped.
async function checkServerChange(accountId: string, session: JMAPSession): Promise<boolean> {
  try {
    return await reconcileServerFingerprint(accountId, session);
  } catch (err) {
    console.warn('[auth-store] server change check failed:', err);
    return false;
  }
}

// The registry names the server the account's stored credentials sign in
// to. Before ports were part of account ids, signing in to a second server
// on the same host stored its credentials under the first server's account
// and left the registry naming the first server. That account has been the
// second server's since (its mail, its sends), and now says so; the ids
// stay consistent with it (see generateAccountId).
function followStoredServer(accountId: string): void {
  const served = jmapClient.serverUrl;
  const accountStore = useAccountStore.getState();
  const entry = accountStore.getAccountById(accountId);
  if (served && entry && entry.serverUrl !== served) accountStore.updateAccount(accountId, { serverUrl: served });
}

// The message an account the server refused carries in the registry (the
// account rows translate it from needsSignIn).
const SIGN_IN_AGAIN = 'Sign in again';

/**
 * The server refused an account's stored sign-in (401: the password was
 * changed, a pasted token expired, the server moved from Stalwart 0.16 to
 * 1.0 and lost the grant). The account stays, with its caches and settings,
 * and is marked for a new sign-in; it used to be removed with "Your session
 * has expired", which lost everything kept for it. Its credentials stay too
 * until the new sign-in replaces them. Null when the account is gone.
 */
async function reauthTargetFor(accountId: string): Promise<ReauthTarget | null> {
  const entry = useAccountStore.getState().getAccountById(accountId);
  if (!entry) return null;
  const creds = await jmapClient.getStoredCredentials(accountId).catch(() => null);
  const method: ReauthTarget['method'] = creds?.accessToken ? (creds.tokenEndpoint ? 'oauth' : 'token') : 'password';
  return {
    accountId,
    serverUrl: entry.serverUrl,
    username: creds?.username || entry.username,
    method,
    ...(entry.webmailUrl ? { webmailUrl: entry.webmailUrl } : {}),
  };
}

async function keepForSignIn(accountId: string): Promise<ReauthTarget | null> {
  const target = await reauthTargetFor(accountId);
  if (!target) return null;
  if (useAccountStore.getState().getAccountById(accountId)) {
    useAccountStore.getState().updateAccount(accountId, {
      isConnected: false,
      hasError: true,
      errorMessage: SIGN_IN_AGAIN,
      needsSignIn: true,
    });
  }
  return target;
}

// The outbox replays against whatever account the JMAP client serves, and a
// replaced server may have given the queued ids to other messages. So it
// runs only once the account's session is up and its server was checked.
function resumeOutbox(accountId: string): void {
  void useOutboxStore.getState().resume(accountId);
}

// Account changes overlap: the account rows have no busy state and a
// notification tap switches too, so B can be tapped and then C before B's
// session is up. Each change (a switch, a sign-in, a sign-out) takes a
// generation, and once its awaits return, one that a newer change superseded
// touches neither the client nor the stores; the client already refused its
// session (SessionSupersededError). An older switch that finished last used
// to put its account in the client under the newer one's mail list, and one
// that failed last put back the account it had left.
let accountChange = 0;

function beginAccountChange(): () => boolean {
  const generation = ++accountChange;
  return () => generation === accountChange;
}

interface SwitchOrigin {
  accountId: string | null;
  /** Its session was up, and with it its outbox. */
  live: boolean;
  client: ClientSnapshot;
}

// Set while switches are under way. They share the account the first one
// left, which a failed later one puts back: the client serves no account
// while a switch loads, so there is nothing else to snapshot. `settled`
// resolves when the switch that set it ends.
let pendingSwitch: { origin: SwitchOrigin; settled: Promise<void> } | null = null;

// Sign-ins under way. A session retry, which runs by itself, never takes the
// client from one, nor from a switch.
let signInsUnderWay = 0;

// The connection an add-account sign-in under way saved: the account in use,
// which it puts back should it fail. From the moment the sign-in begins, the
// client serves the account being added, or none, so a switch that overtakes
// the sign-in falls back on this connection too. It took a snapshot of the
// client instead, and when it failed as well, the sign-in it overtook had
// given up: the app stayed on the account in use while the client served no
// account, or the one being added, under its name.
let signInSaved: { client: ClientSnapshot; isCurrent: () => boolean } | null = null;

// Set while a cold start brings the last account up. The main screens show
// its cached mail meanwhile, so a switch can begin; it waits for the restore.
// A restore that a switch overtook gave up, and with the switch failing too,
// the app went to the sign-in screen with every account still registered.
let restoreUnderWay: Promise<void> | null = null;

// The account a cold start brought up from the session saved at its last
// connect, until the server confirms it (revalidateRestoredSession). Its
// session is not live yet: its server was not checked and its outbox waits.
let unconfirmedStart: string | null = null;
/** The reads that start sent with the saved session. */
let unconfirmedStartReads: { accountId: string; promise: Promise<void> } | null = null;
/**
 * The check of the saved session under way. A session retry (the network
 * coming back) during a start from the saved session waits for it instead of
 * loading the account beside it.
 */
let revalidation: { accountId: string; promise: Promise<void> } | null = null;

function readsOfStart(accountId: string): Promise<void> | undefined {
  return unconfirmedStartReads?.accountId === accountId ? unconfirmedStartReads.promise : undefined;
}

function startRevalidation(accountId: string, reads?: Promise<void>): Promise<void> {
  const promise: Promise<void> = revalidateRestoredSession(accountId, reads).finally(() => {
    if (revalidation?.promise === promise) revalidation = null;
  });
  revalidation = { accountId, promise };
  return promise;
}

async function switchesSettled(): Promise<void> {
  while (pendingSwitch) await pendingSwitch.settled;
}

/**
 * `signal` is the sign-in screen's Cancel (U-133): once it fires, the sign-in
 * rejects with SignInCancelledError, puts the connection in use back and
 * keeps nothing of the account it was adding.
 */
export interface SignInOptions {
  addAccount?: boolean;
  signal?: AbortSignal;
  /**
   * The Bulwark webmail the sign-in came through (browser hand-off or QR
   * pairing), kept on the account for its organisation policy.
   */
  webmailUrl?: string;
  /**
   * The email address the user typed, when there was one. The browser
   * sign-in asks the server which identity provider signs it in (#195).
   */
  address?: string;
  /**
   * The OAuth client id the user entered for the browser sign-in, in place
   * of the one the app would pick (#195). The webmail hand-off keeps its own.
   */
  clientId?: string;
}

interface SignedIn {
  session: JMAPSession;
  serverUrl: string;
  username: string;
  /** The local account id (username@host). */
  accountId: string;
}

// Shared by the password and OAuth sign-ins: `connect` puts the new
// account's session in the client. Adding an account must not destroy the
// live one: a snapshot of its connection is kept, and a failed sign-in puts
// it straight back. Its outbox is held meanwhile: the queue replays through
// whatever account the client serves, which is the new one as soon as its
// session is up, before the stores move to it once its server was checked.
async function signIn(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  opts: SignInOptions | undefined,
  connect: () => Promise<SignedIn>,
): Promise<SignedIn> {
  signInsUnderWay += 1;
  let saved: typeof signInSaved = null;
  const signal = opts?.signal;
  try {
    throwIfCancelled(signal);
    // A switch under way lands first, so there is one account to put back.
    await switchesSettled();
    const isCurrent = beginAccountChange();
    const previous = opts?.addAccount && get().isAuthenticated ? jmapClient.snapshot() : null;
    const resumable = previous ? useOutboxStore.getState().suspend() : null;
    if (previous) signInSaved = saved = { client: previous, isCurrent };
    const putBack = (connected: boolean) => {
      // Not over a newer account change, which has the client now.
      if (!isCurrent()) return;
      if (previous) {
        jmapClient.restoreSnapshot(previous);
        if (resumable) resumeOutbox(resumable);
      } else if (connected) {
        // The client must not serve an account the registry never took.
        jmapClient.reset();
      }
    };

    let signedIn: SignedIn | null = null;
    let wasRegistered = true;
    const accountStore = useAccountStore.getState();
    // What a sign-in to an account already here will replace (#1571).
    const heldTokens = await storedRefreshTokens();
    throwIfCancelled(signal);
    try {
      const connecting = connect();
      if (signal) {
        // Cancelled while connecting: the connect goes on in the background
        // until its next session check (putting the connection back below
        // supersedes it). Should it get as far as storing credentials for
        // the account anyway, they go too.
        connecting.then(
          (late) => {
            if (!signal.aborted || signedIn) return;
            if (!useAccountStore.getState().getAccountById(late.accountId)) {
              void jmapClient.clearAccountCredentials(late.accountId).catch(() => undefined);
            }
          },
          () => undefined,
        );
      }
      signedIn = await abortable(connecting, signal);
      if (!isCurrent()) throw new SessionSupersededError();
      wasRegistered = !!accountStore.getAccountById(signedIn.accountId);
      // Contacts/calendar are still single-bucket, so wipe those now that
      // the new account is the one the client serves.
      if (previous) {
        useContactsStore.getState().reset();
        useCalendarStore.getState().reset();
      }
      // As on a switch: what the filters and the vacation card hold belongs
      // to the login before this one.
      useFilterStore.getState().clearState();
      useVacationStore.getState().reset();
      await checkServerChange(signedIn.accountId, signedIn.session);
      if (!isCurrent()) throw new SessionSupersededError();
      throwIfCancelled(signal);
      accountStore.addAccount({
        serverUrl: signedIn.serverUrl,
        username: signedIn.username,
        displayName: signedIn.username,
        email: signedIn.username,
        lastLoginAt: Date.now(),
        isConnected: true,
        hasError: false,
        ...(opts?.webmailUrl ? { webmailUrl: opts.webmailUrl.replace(/\/+$/, '') } : {}),
      });
      // The organisation's maximum session length counts from here (lib/session-limits).
      void import('../lib/session-limits').then((m) => m.noteSignedIn(signedIn!.accountId)).catch(() => undefined);
    } catch (err) {
      // A cancelled connect may already hold the client: take it back.
      putBack(!!signedIn || isSignInCancelled(err));
      // connect() stored credentials for an account the registry never took
      // (the account limit, or a newer account change): none stay behind.
      if (signedIn && !wasRegistered && !useAccountStore.getState().getAccountById(signedIn.accountId)) {
        await jmapClient.clearAccountCredentials(signedIn.accountId).catch(() => undefined);
      }
      throw err;
    }
    const { session, serverUrl, username, accountId } = signedIn;
    if (wasRegistered) void retireReplacedRefreshToken(accountId, heldTokens.get(accountId));
    accountStore.setActiveAccount(accountId);
    // Swap the email store's active view to the new account so the rest of
    // this function (and refetchFeatureStores) writes to the right bucket.
    useEmailStore.getState().setActiveAccount(accountId);

    applyConnectedState(set, session, serverUrl, username, accountId);
    resumeOutbox(accountId);
    // Start on the folder list now rather than once the mail screen has
    // mounted; the screen joins this load.
    void useEmailStore.getState().fetchMailboxes();
    void syncAccountDisplayName(accountId);
    // Device sync (#34): drop a "sign in again" notice, resume a suspended account.
    void deviceSyncSignedIn(accountId);
    return signedIn;
  } finally {
    signInsUnderWay -= 1;
    if (signInSaved === saved) signInSaved = null;
  }
}

function refetchFeatureStores(accountId: string): void {
  resumeOutbox(accountId);
  void reloadFeatureStores();
}

let deferredFeatureTimer: ReturnType<typeof setTimeout> | null = null;
const DEFERRED_FEATURE_LOAD_MS = 7000;

function cancelDeferredFeatureReads(): void {
  if (deferredFeatureTimer) {
    clearTimeout(deferredFeatureTimer);
    deferredFeatureTimer = null;
  }
}

// The reads of refetchFeatureStores, without the outbox: a start from the
// saved session runs them before the server was checked (see
// revalidateRestoredSession). Mail loads first; contacts and calendars are
// deferred until the inbox settles (or until their tab opens).
function reloadFeatureStores(): Promise<void> {
  // Fire-and-forget: each store handles its own errors.
  const emailStore = useEmailStore.getState();
  const reads: Promise<unknown>[] = [emailStore.fetchMailboxes()];
  // If a mailbox was selected before this restore (cached from last session),
  // refresh its contents so the user sees up-to-date mail without manually
  // pulling to refresh.
  if (emailStore.currentMailboxId) {
    reads.push(emailStore.refreshEmails());
  }
  cancelDeferredFeatureReads();
  const expectedAccount = useAccountStore.getState().activeAccountId;
  deferredFeatureTimer = setTimeout(() => {
    deferredFeatureTimer = null;
    if (useAccountStore.getState().activeAccountId !== expectedAccount) return;
    if (!jmapClient.isConnected) return;
    void useContactsStore.getState().fetchContacts();
    const calendarStore = useCalendarStore.getState();
    void calendarStore.fetchCalendars();
    if (calendarStore.loadedRange) {
      void calendarStore.refresh();
    }
  }, DEFERRED_FEATURE_LOAD_MS);
  return Promise.allSettled(reads).then(() => undefined);
}

// Pairing codes this app process has redeemed or is redeeming. Codes are
// single-use, so a second attempt with the same one can only fail.
const pairingCodesSeen = new Set<string>();

function hostOfUrl(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0];
}

// Room in the registry for the account a sign-in is about to add. One it
// already holds is an update and always fits; without an id (a code not yet
// redeemed, a browser sign-in not yet back) a full registry means no.
function assertRoomForAccount(accountId?: string): void {
  const { accounts } = useAccountStore.getState();
  if (accountId && accounts.some((a) => a.id === accountId)) return;
  if (accounts.length >= MAX_ACCOUNTS) throw new AccountLimitError();
}

// Adding an account to a full registry: refuse before a sign-in code is
// spent or a browser sign-in started, since what they buy can't be kept.
function refuseAddWhenFull(set: (partial: Partial<AuthState>) => void, opts?: SignInOptions): void {
  if (!opts?.addAccount) return;
  try {
    assertRoomForAccount();
  } catch (err) {
    set({ isLoading: false, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

// Best-effort RFC 7009 revocation of an account's refresh token on sign-out.
// QR-paired bundles are left alone: webmail up to 1.11 handed the phone the
// desktop's own refresh token, and newer ones hand out a separate grant whose
// refresh token only the webmail's token proxy understands. The account's
// chain also leaves the in-process rotation memory either way, so a stale copy
// refreshed after the sign-out can't pick up its tokens from there. A browser
// sign-in's provider session is ended too, in the background: the sign-out
// never waits for the logout page (see endProviderSession).
async function revokeStoredRefreshToken(accountId: string): Promise<void> {
  try {
    const entry = useAccountStore.getState().getAccountById(accountId);
    const tokens = await jmapClient.getStoredOAuthTokens(accountId);
    forgetRefreshRotations(tokens?.refreshToken);
    if (!entry || !tokens || tokens.source === 'pairing') return;
    // The address finds the external provider that issued them, if any (#195).
    const address = entry.email || entry.username;
    await revokeRefreshToken(entry.serverUrl, tokens, address);
    void endProviderSession(entry.serverUrl, tokens, address);
  } catch {
    // never block sign-out
  }
}

// The OAuth bundles the registered accounts hold, read before a sign-in
// stores its own over one of them.
async function storedRefreshTokens(): Promise<Map<string, OAuthTokens>> {
  const held = new Map<string, OAuthTokens>();
  await Promise.all(useAccountStore.getState().accounts.map(async (a) => {
    try {
      const tokens = await jmapClient.getStoredOAuthTokens(a.id);
      if (tokens?.refreshToken) held.set(a.id, tokens);
    } catch {
      // nothing to replace then
    }
  }));
  return held;
}

// Stalwart's own token rather than one from an external provider it hands
// the sign-in to: no token endpoint, or one on the server's origin (webmail
// lib/auth/lite-tokens.ts isStalwartToken).
function isServerToken(serverUrl: string, tokens: OAuthTokens): boolean {
  if (!tokens.tokenEndpoint) return true;
  const origin = (url: string) => /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)/i.exec(url)?.[1]?.toLowerCase() ?? null;
  const a = origin(tokens.tokenEndpoint);
  return !!a && a === origin(serverUrl);
}

// Signing in again to an account replaced its refresh token; revoke the old
// one so it doesn't stay on the server as one more connected app (webmail
// 66d46d23a, #1571). Runs once the new bundle is stored, and only on the
// replaced token: the push task reads the stored one, which is the new one
// by now. Only Stalwart's own tokens (there every sign-in is a grant of its
// own; an external provider may tie the old and the new to one session), and
// never a QR-paired one (see revokeStoredRefreshToken). Best effort.
async function retireReplacedRefreshToken(accountId: string, previous: OAuthTokens | undefined): Promise<void> {
  try {
    const entry = useAccountStore.getState().getAccountById(accountId);
    if (!entry || !previous?.refreshToken || previous.source === 'pairing') return;
    if (!isServerToken(entry.serverUrl, previous)) return;
    const current = await jmapClient.getStoredOAuthTokens(accountId).catch(() => null);
    if (current?.refreshToken === previous.refreshToken) return;
    forgetRefreshRotations(previous.refreshToken);
    await revokeRefreshToken(entry.serverUrl, previous);
  } catch {
    // never fail a sign-in
  }
}

// Refresh the registry's display name / address from the server (#900): the
// primary identity first, then the Stalwart account's "Full name" when the
// account advertises the extension. Read from x:AccountSettings, which every
// user can read; x:Account/get is refused to everyone but admins. Fire-and-
// forget; a failure keeps whatever the registry already had.
async function syncAccountDisplayName(accountId: string): Promise<void> {
  // Once another account change began, the identities and the client are no
  // longer this account's.
  const generation = accountChange;
  const isCurrent = () => generation === accountChange
    && useAuthStore.getState().activeAccountId === accountId;
  try {
    const accountStore = useAccountStore.getState();
    const entry = accountStore.getAccountById(accountId);
    if (!entry) return;
    const updates: { displayName?: string; email?: string } = {};
    // Through the settings store's cache: the first message open (quick
    // reply, read receipts) then reuses this read instead of its own.
    await useSettingsStore.getState().ensureIdentities();
    if (!isCurrent()) return;
    const identities = useSettingsStore.getState().identities;
    const primary = identities.find((i) => i.email?.toLowerCase() === entry.email?.toLowerCase())
      ?? identities.find((i) => i.email?.toLowerCase() === entry.username?.toLowerCase())
      ?? identities[0];
    if (primary?.name?.trim()) updates.displayName = primary.name.trim();
    if (primary?.email && !entry.email.includes('@')) updates.email = primary.email;
    if (isStalwartSupported()) {
      const fullName = await fetchAccountDisplayName().catch(() => null);
      if (!isCurrent()) return;
      if (fullName) updates.displayName = fullName;
    }
    if (Object.keys(updates).length === 0) return;
    if (useAccountStore.getState().getAccountById(accountId)) {
      useAccountStore.getState().updateAccount(accountId, updates);
    }
  } catch {
    // cosmetic - never block sign-in on it
  }
}

// Shared tail of the OAuth sign-in flows (browser handoff and cross-device QR
// pairing both end here). Bootstraps a JMAP session from the token bundle,
// registers the account, and flips the store to connected. Throws on failure
// so the caller can surface a flow-specific error.
async function completeOAuthHandoff(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  result: Extract<HandoffResult, { flow: 'oauth' }>,
  opts?: SignInOptions,
): Promise<void> {
  await signIn(set, get, opts, async () => {
    const { session, username, accountId } = await jmapClient.connectWithOAuth(result.serverUrl, result.tokens);
    return { session, serverUrl: result.serverUrl.replace(/\/+$/, ''), username, accountId };
  });
}

// The browser sign-in, then the JMAP session with its tokens. Closing the
// browser is a quiet exit: false, nobody signed in.
async function signInWithPkce(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  serverUrl: string,
  browserSignIn: () => Promise<OAuthTokens>,
  opts?: SignInOptions,
): Promise<boolean> {
  let tokens: OAuthTokens;
  try {
    tokens = await browserSignIn();
    cancelledSignIn(set, opts);
  } catch (err) {
    if (err instanceof HandoffCancelledError) {
      set({ isLoading: false, error: null });
      return false;
    }
    if (isSignInCancelled(err)) throw err;
    const message = err instanceof Error ? err.message : 'Sign-in failed';
    set({ isLoading: false, error: message });
    throw err;
  }
  try {
    await completeOAuthHandoff(set, get, { flow: 'oauth', serverUrl, tokens }, opts);
    return true;
  } catch (err) {
    set({ isLoading: false, error: oauthSignInMessage(err) });
    throw err;
  }
}

// The client id the user entered, if any.
function clientIdOf(opts?: SignInOptions): string | undefined {
  return opts?.clientId?.trim() || undefined;
}

// Sign in at the external identity provider of a Stalwart OpenID Connect
// directory (#195). Stalwart accepts its tokens for a client in the
// directory's accepted audiences: the one the user entered, else the one
// Bulwark Lite signs in with, at the address or at its usual mounts, else the
// webmail's default client. The admin adds the app's redirect URI to that client at the
// provider. JMAP is at the server's origin, wherever Lite is mounted.
async function signInAtExternalProvider(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  webmailUrl: string,
  provider: OAuthMetadata,
  opts?: SignInOptions,
): Promise<boolean> {
  const origin = /^(https?:\/\/[^/?#]+)/i.exec(webmailUrl)?.[1] ?? webmailUrl.replace(/\/+$/, '');
  return signInWithPkce(set, get, origin, async () => {
    const clientId = clientIdOf(opts) ?? (await findWebmailClientId(webmailUrl)) ?? DEFAULT_CLIENT_ID;
    cancelledSignIn(set, opts);
    return loginWithPkce(origin, provider, { clientId, addAccount: opts?.addAccount });
  }, opts);
}

// After an await of a sign-in step that takes no signal: stop when the user
// cancelled meanwhile.
function cancelledSignIn(set: (partial: Partial<AuthState>) => void, opts?: SignInOptions): void {
  if (!opts?.signal?.aborted) return;
  set({ isLoading: false, error: null });
  throwIfCancelled(opts.signal);
}

function oauthSignInMessage(err: unknown): string | null {
  if (isSignInCancelled(err)) return null;
  return err instanceof AuthenticationError
    ? 'Authentication rejected by server'
    : err instanceof Error
      ? err.message
      : 'OAuth sign-in failed';
}

function applyConnectedState(
  set: (partial: Partial<AuthState>) => void,
  session: JMAPSession,
  serverUrl: string,
  username: string,
  accountId: string,
): void {
  set({
    isAuthenticated: true,
    isLoading: false,
    hasRestoredSession: true,
    error: null,
    serverUrl,
    username,
    session,
    accountId: jmapClient.accountId,
    activeAccountId: accountId,
    client: jmapClient,
    reauth: null,
  });
  // A session from the server, or a start from the saved one, which sets
  // this again right after.
  unconfirmedStart = null;
  unconfirmedStartReads = null;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  isAuthenticated: false,
  isLoading: false,
  hasRestoredSession: false,
  error: null,
  serverUrl: null,
  username: null,
  session: null,
  accountId: null,
  activeAccountId: null,
  client: null,
  pendingTotpLogin: null,
  reauth: null,

  login: async (serverUrl, typedUsername, password, opts) => {
    set({ isLoading: true, error: null });
    // An address on an internationalized domain signs in with the domain's
    // ASCII form, the one Stalwart stores (#1100); the local part stays.
    const username = toAsciiEmail(typedUsername);
    // The code step after a hand-off's password: the account still came
    // through that webmail.
    const pending = get().pendingTotpLogin;
    if (!opts?.webmailUrl && opts?.totp && pending?.webmailUrl
      && pending.username === username && pending.serverUrl === serverUrl.replace(/\/+$/, '')) {
      opts = { ...opts, webmailUrl: pending.webmailUrl };
    }
    try {
      // A new account with no room left fails here, before connect swaps
      // the live client over or stores credentials for it.
      assertRoomForAccount(generateAccountId(username, serverUrl.replace(/\/+$/, '')));
      // Adding an additional account keeps the live connection until the
      // new sign-in succeeded, so a typo doesn't kill the current session.
      await signIn(set, get, opts, async () => {
        const session = await jmapClient.connect(serverUrl, username, password, opts?.totp, opts?.signal);
        const base = serverUrl.replace(/\/+$/, '');
        return { session, serverUrl: base, username, accountId: generateAccountId(username, base) };
      });
      set({ pendingTotpLogin: null });
    } catch (err) {
      if (isSignInCancelled(err)) {
        set({ isLoading: false, error: null });
        throw err;
      }
      if (err instanceof Error && err.name === 'TotpRequiredError') {
        // Keep what the user (or the webmail hand-off) supplied so the code
        // step doesn't make them retype the password.
        set({ pendingTotpLogin: { serverUrl: serverUrl.replace(/\/+$/, ''), username, password, webmailUrl: opts?.webmailUrl } });
      }
      const message = err instanceof Error && err.name === 'TotpRequiredError'
        ? 'Two-factor code required'
        : err instanceof AuthenticationError
          ? 'Invalid username or password'
          : err instanceof Error
            ? err.message
            : 'Connection failed';
      set({ isLoading: false, error: message });
      throw err;
    }
  },

  loginWithToken: async (serverUrl, typedToken, opts) => {
    set({ isLoading: true, error: null });
    // Pasted tokens often come with the scheme or surrounding whitespace.
    const token = typedToken.trim().replace(/^Bearer\s+/i, '');
    const base = serverUrl.replace(/\/+$/, '');
    try {
      if (!token || /\s/.test(token)) throw new InvalidTokenError();
      await signIn(set, get, opts, async () => {
        const { session, username, accountId } = await jmapClient.connectWithToken(base, token);
        return { session, serverUrl: base, username, accountId };
      });
      set({ pendingTotpLogin: null });
    } catch (err) {
      set({ isLoading: false, error: isSignInCancelled(err) ? null : err instanceof Error ? err.message : 'Connection failed' });
      throw err;
    }
  },

  loginViaWebmail: async (webmailUrl, opts) => {
    set({ isLoading: true, error: null });
    refuseAddWhenFull(set, opts);
    // Discovery finds the *JMAP* host; a Bulwark webmail is not necessarily
    // served there. Opening `/login?mobile_redirect_uri=…` on a bare Stalwart
    // lands on a 404 or the admin page, so check first and fall back to the
    // server's own OAuth (PKCE) when the webmail is missing.
    const hasWebmail = await probeWebmail(webmailUrl);
    cancelledSignIn(set, opts);
    if (!hasWebmail) {
      // An address whose domain signs in at an external identity provider
      // (a Stalwart OpenID Connect directory): neither a hand-off nor the
      // server's own sign-in page can sign it in (#195).
      const external = opts?.address ? await discoverExternalProvider(webmailUrl, opts.address) : null;
      cancelledSignIn(set, opts);
      if (external) {
        return signInAtExternalProvider(set, get, webmailUrl, external, opts);
      }
      const metadata = await discoverOAuthMetadata(webmailUrl);
      cancelledSignIn(set, opts);
      if (metadata) {
        return get().loginViaOAuth(webmailUrl, opts);
      }
      const message = 'No Bulwark webmail or sign-in service found at this address. Use a password instead.';
      set({ isLoading: false, error: message });
      throw new HandoffError(message);
    }
    let result;
    try {
      result = await runWebmailHandoff(webmailUrl, { addAccount: opts?.addAccount });
      cancelledSignIn(set, opts);
    } catch (err) {
      if (err instanceof HandoffCancelledError) {
        // User closed the browser tab — quiet exit, no error banner.
        set({ isLoading: false, error: null });
        return false;
      }
      if (isSignInCancelled(err)) throw err;
      const message = err instanceof Error ? err.message : 'Sign-in failed';
      set({ isLoading: false, error: message });
      throw err;
    }

    if (result.flow === 'password') {
      // Hand the credentials to the existing password login path so account
      // registration + feature-store wiring all behave identically to a
      // manual sign-in.
      await get().login(result.serverUrl, result.username, result.password, { ...opts, webmailUrl });
      return true;
    }

    // OAuth — the webmail did the dance against Stalwart and handed us a
    // token bundle. Bootstrap the JMAP session with Bearer auth and let
    // ensure/forceRefreshToken keep it alive going forward.
    try {
      await completeOAuthHandoff(set, get, result, { ...opts, webmailUrl });
      return true;
    } catch (err) {
      set({ isLoading: false, error: oauthSignInMessage(err) });
      throw err;
    }
  },

  loginViaOAuth: async (serverUrl, opts) => {
    set({ isLoading: true, error: null });
    refuseAddWhenFull(set, opts);
    const base = serverUrl.replace(/\/+$/, '');
    return signInWithPkce(set, get, base, async () => {
      const metadata = await discoverOAuthMetadata(base);
      if (!metadata) throw new HandoffError('This server does not offer OAuth sign-in');
      return loginWithPkce(base, metadata, { addAccount: opts?.addAccount, clientId: clientIdOf(opts) });
    }, opts);
  },

  loginViaPairing: async (webmailUrl, code, opts) => {
    // A code is good for one redemption. The same link can reach us twice
    // (a deep link re-read on launch, a double tap, a scan racing a paste);
    // the second attempt must not spend a request only to be told "used".
    if (pairingCodesSeen.has(code)) {
      throw new PairingError('used', 'This pairing code was already used on this device', {
        host: hostOfUrl(webmailUrl),
      });
    }
    // With no room for another account the code stays unspent: redeeming it
    // would only buy a sign-in the registry can't keep.
    refuseAddWhenFull(set, opts);
    pairingCodesSeen.add(code);

    set({ isLoading: true, error: null });
    let result: HandoffResult;
    try {
      result = await abortable(redeemPairingCode(webmailUrl, code), opts?.signal);
    } catch (err) {
      // Not redeemed here: the server is the judge of a retry (it answers
      // "used" if the request did get through).
      pairingCodesSeen.delete(code);
      const message = err instanceof Error ? err.message : 'Pairing failed';
      set({ isLoading: false, error: isSignInCancelled(err) ? null : message });
      throw err;
    }

    // The code is spent from here on. A failure to sign in with what it
    // bought needs a new code, which the error says. Two failures keep their
    // own error: a second factor the login screen can still ask for (servers
    // without app passwords hand over the account password, which `login`
    // keeps for that step), and the account limit, which a new code won't fix.
    const serverHost = hostOfUrl(result.serverUrl);
    const connectFailed = (err: unknown): unknown => {
      if (isSignInCancelled(err)) {
        set({ isLoading: false, error: null });
        return err;
      }
      if (err instanceof Error && (err.name === 'TotpRequiredError' || err instanceof AccountLimitError)) {
        // `login` has settled the store already; the OAuth path has not.
        if (get().isLoading) set({ isLoading: false, error: err.message });
        return err;
      }
      const message = err instanceof AuthenticationError
        ? 'Authentication rejected by server'
        : err instanceof Error
          ? err.message
          : 'Pairing sign-in failed';
      const wrapped = new PairingError('connect_failed', `Signed in, but connecting failed: ${message}`, {
        host: serverHost,
        cause: err,
      });
      set({ isLoading: false, error: wrapped.message });
      return wrapped;
    };

    if (result.flow === 'password') {
      // An app password (or, for servers without them, the account
      // password): the normal password sign-in, which also keeps the live
      // account when adding another one fails.
      try {
        await get().login(result.serverUrl, result.username, result.password, { addAccount: opts?.addAccount, signal: opts?.signal, webmailUrl });
      } catch (err) {
        throw connectFailed(err);
      }
      return;
    }

    try {
      await completeOAuthHandoff(set, get, result, { ...opts, webmailUrl });
    } catch (err) {
      throw connectFailed(err);
    }
  },

  logout: async () => {
    // A switch under way must not land after the sign-out, nor put back the
    // account being signed out when it fails.
    beginAccountChange();
    pendingSwitch = null;
    const accountStore = useAccountStore.getState();
    const currentId = get().activeAccountId;

    // Device sync (#34): upload what this device changed and remove the
    // Android account while the credentials are still here. When changes
    // could not be uploaded the user is asked, and may stay signed in.
    if (currentId && !(await releaseDeviceSyncBeforeSignOut([currentId]))) return;
    if (currentId) await flushOwnTagsBeforeSignOut(currentId);

    // Best-effort: revoke this account's JMAP PushSubscription and drop its
    // relay mapping before we lose credentials. Other logged-in accounts'
    // push setups remain untouched. Do not abort logout on failure.
    if (currentId) {
      await teardownPushNotificationsForAccount(currentId).catch(() => undefined);
    } else {
      await teardownPushNotifications().catch(() => undefined);
    }

    // Clear credentials for this account first
    if (currentId) {
      await revokeStoredRefreshToken(currentId);
      await jmapClient.clearAccountCredentials(currentId);
      accountStore.removeAccount(currentId);
      clearVerifiedBrandSenders(currentId);
    } else {
      await jmapClient.logout();
    }

    jmapClient.reset();
    bumpStoreEpoch();
    clearAccountFeatureStores(currentId);
    // Neither the switch below nor a failed one, which puts back the account
    // it left, may bring the signed-out account back.
    set({ serverUrl: null, username: null, session: null, accountId: null, activeAccountId: null });
    // Once the stores let go of the account: a sync still running would add
    // to its offline mail otherwise.
    if (currentId) await forgetRemovedAccount(currentId);

    // Switch to the next remaining account, if any. The registry is read
    // afresh each time: the state taken above still lists the account just
    // removed, and signing out of the last one "switched" to it, which did
    // nothing, and left the app on an empty mail view.
    // Its server did not answer, or refused its stored sign-in: show what is
    // cached for it, as a cold start does. The session retry brings an
    // unreachable one up; a refused one asks for a new sign-in.
    const showCached = (next: AccountEntry, reauth: ReauthTarget | null) => {
      useAccountStore.getState().setActiveAccount(next.id);
      useEmailStore.getState().setActiveAccount(next.id);
      set({
        isAuthenticated: true,
        isLoading: false,
        hasRestoredSession: true,
        serverUrl: next.serverUrl,
        username: next.username,
        session: null,
        accountId: null,
        activeAccountId: next.id,
        client: jmapClient,
        reauth,
      });
    };
    // An account whose sign-in is refused stays for a new sign-in
    // (keepForSignIn) and the next one is tried; it opens only when no
    // other account comes up.
    let refused: { account: AccountEntry; reauth: ReauthTarget | null } | null = null;
    const tried = new Set<string>();
    for (let tries = useAccountStore.getState().accounts.length; tries > 0; tries--) {
      const registry = useAccountStore.getState();
      const next = [registry.getDefaultAccount(), ...registry.accounts]
        .find((a): a is AccountEntry => !!a && !tried.has(a.id));
      if (!next) break;
      tried.add(next.id);
      await get().switchAccount(next.id);
      // Landed, or another switch has begun and decides.
      if (get().activeAccountId === next.id || pendingSwitch) return;
      const after = useAccountStore.getState().getAccountById(next.id);
      if (!after) continue;
      if (after.needsSignIn) {
        refused ??= { account: after, reauth: get().reauth };
        set({ reauth: null });
        continue;
      }
      showCached(after, null);
      return;
    }
    if (refused) {
      showCached(refused.account, refused.reauth);
      return;
    }

    // That was the last account.
    if (useAccountStore.getState().accounts.length === 0) clearDeviceWideAccountData();
    set({
      isAuthenticated: false,
      isLoading: false,
      hasRestoredSession: true,
      error: null,
      serverUrl: null,
      username: null,
      session: null,
      accountId: null,
      activeAccountId: null,
      client: null,
    });
  },

  logoutAll: async (opts) => {
    beginAccountChange();
    pendingSwitch = null;
    const accountStore = useAccountStore.getState();
    const ids = accountStore.accounts.map((a) => a.id);
    // Device sync (#34): as in logout, for every account.
    if (!(await releaseDeviceSyncBeforeSignOut(ids))) return false;
    await Promise.all(ids.map(flushOwnTagsBeforeSignOut));
    await teardownPushNotifications().catch(() => undefined);
    for (const id of ids) await revokeStoredRefreshToken(id);
    await jmapClient.clearAllCredentials(ids);
    // For all of them before anything that takes long, and while they are
    // still registered.
    for (const id of ids) await forgetMailNotifications(id);
    jmapClient.reset();
    clearAllFeatureStores();

    for (const id of ids) accountStore.removeAccount(id);
    for (const id of ids) await forgetAccountData(id, opts?.keepUnsent);

    set({
      isAuthenticated: false,
      isLoading: false,
      hasRestoredSession: true,
      error: null,
      serverUrl: null,
      username: null,
      session: null,
      accountId: null,
      activeAccountId: null,
      client: null,
    });
    return true;
  },

  switchAccount: async (accountId, opts) => {
    // A cold start's restore lands first, so there is an account to put back
    // (see restoreUnderWay). It waits for nothing a switch holds.
    while (restoreUnderWay) await restoreUnderWay;
    const underWay = pendingSwitch;
    if (get().activeAccountId === accountId && !underWay) return;

    const accountStore = useAccountStore.getState();
    const target = accountStore.getAccountById(accountId);
    if (!target) return;

    // Read before this switch overtakes it (see signInSaved).
    const signingIn = signInSaved?.isCurrent() ? signInSaved : null;
    // Once this one's awaits return, a newer account change may own the
    // client and the stores (see beginAccountChange).
    const isCurrent = beginAccountChange();
    // loadAccount overwrites the client's credentials/session; keep the live
    // connection around so a failed switch can put it back instead of
    // leaving the previous account dead until relaunch. With switches under
    // way, that is the account the first of them left; with an add-account
    // sign-in under way, the connection it saved.
    // (A start from the saved session is not live until the server
    // confirmed it: its session in this store stays null till then.)
    const origin: SwitchOrigin = underWay?.origin ?? {
      accountId: get().activeAccountId,
      live: get().session !== null,
      client: signingIn?.client ?? jmapClient.snapshot(),
    };
    let settle!: () => void;
    const mine = { origin, settled: new Promise<void>((resolve) => { settle = resolve; }) };
    pendingSwitch = mine;

    try {
      set({ isLoading: true, error: null });

      // Swap the email-store view to the new account *before* the network
      // round-trip. The previous account's data is tucked into its snapshot;
      // the new account's data (if previously cached) is restored to the
      // top-level fields so the EmailListScreen immediately shows the new
      // account's last-known mail instead of flashing empty. The network
      // refresh below applies incremental updates on top.
      useEmailStore.getState().setActiveAccount(accountId);
      bumpStoreEpoch();

      // Contacts and calendar stores aren't yet per-account, so they still
      // need a reset to avoid showing the previous account's data.
      useContactsStore.getState().reset();
      useCalendarStore.getState().reset();
      // Nor are the filters and the vacation card: a save there would write
      // the previous login's rules, auto-reply and forwarding into this one.
      useFilterStore.getState().clearState();
      useVacationStore.getState().reset();

      if (accountId === origin.accountId) {
        // Back to the account the switches under way left: its session is
        // still in the snapshot taken then, and its server was checked.
        jmapClient.restoreSnapshot(origin.client);
        if (origin.live) {
          if (opts?.deferSync) {
            void waitForNotificationOpen().then(() => {
              if (isCurrent()) refetchFeatureStores(accountId);
            });
          } else {
            refetchFeatureStores(accountId);
          }
        } else if (unconfirmedStart === accountId) {
          void startRevalidation(accountId);
        }
        set({ isLoading: false });
        return;
      }

      // If the load fails, restore the previous active account so we don't
      // leave the user stranded on a half-switched state.
      const restorePrevious = () => {
        jmapClient.restoreSnapshot(origin.client);
        if (origin.accountId) useEmailStore.getState().setActiveAccount(origin.accountId);
        // Its session and server check still hold; without one, the next
        // session resumes the outbox.
        if (origin.accountId && origin.live) resumeOutbox(origin.accountId);
        // A start from the saved session whose check this switch overtook.
        else if (origin.accountId && unconfirmedStart === origin.accountId) {
          void startRevalidation(origin.accountId);
        }
      };

      if (opts?.preferCache && !target.needsSignIn) {
        let fromCache = false;
        try {
          fromCache = await jmapClient.loadAccountFromCache(accountId);
        } catch (err) {
          if (!isCurrent() || err instanceof SessionSupersededError) return;
          fromCache = false;
        }
        if (!isCurrent()) return;
        if (fromCache) {
          accountStore.setActiveAccount(accountId);
          followStoredServer(accountId);
          set({
            isAuthenticated: true,
            isLoading: false,
            hasRestoredSession: true,
            error: null,
            serverUrl: target.serverUrl,
            username: target.username,
            session: null,
            accountId: jmapClient.accountId,
            activeAccountId: accountId,
            client: jmapClient,
            reauth: null,
          });
          unconfirmedStart = accountId;
          const runAfter = async () => {
            if (opts.deferSync) await waitForNotificationOpen();
            if (!isCurrent() || get().activeAccountId !== accountId) return;
            await reloadFeatureStores();
          };
          const reads = runAfter();
          unconfirmedStartReads = { accountId, promise: reads };
          void (opts.deferSync ? waitForNotificationOpen() : Promise.resolve()).then(() => {
            if (!isCurrent() || get().activeAccountId !== accountId || unconfirmedStart !== accountId) return;
            void startRevalidation(accountId, reads);
            void syncAccountDisplayName(accountId);
          });
          return;
        }
      }

      try {
        const ok = await jmapClient.loadAccount(accountId);
        if (!isCurrent()) return;
        if (!ok) {
          // Credentials missing - evict stale entry and surface error
          accountStore.removeAccount(accountId);
          useEmailStore.getState().removeAccount(accountId);
          restorePrevious();
          set({ isLoading: false, error: 'Session expired for this account' });
          await forgetRemovedAccount(accountId);
          return;
        }
      } catch (err) {
        if (!isCurrent() || err instanceof SessionSupersededError) return;
        if (err instanceof AuthenticationError) {
          // Back to the account the switch left, and ask for a new sign-in
          // to this one (see keepForSignIn).
          const reauth = await keepForSignIn(accountId);
          if (!isCurrent()) return;
          restorePrevious();
          set({ isLoading: false, error: null, reauth });
          return;
        }
        // NetworkError or anything else - keep the previous active account
        // intact instead of stranding the user on a half-switched state.
        restorePrevious();
        accountStore.updateAccount(accountId, {
          hasError: true,
          errorMessage: err instanceof Error ? err.message : 'Failed to switch account',
        });
        set({
          isLoading: false,
          error: err instanceof Error ? err.message : 'Failed to switch account',
        });
        return;
      }

      const session = jmapClient.currentSession;
      if (!session) {
        set({ isLoading: false, error: 'Failed to load session' });
        return;
      }
      followStoredServer(accountId);
      await checkServerChange(accountId, session);
      if (!isCurrent()) return;

      accountStore.setActiveAccount(accountId);
      accountStore.updateAccount(accountId, {
        isConnected: true,
        hasError: false,
        errorMessage: undefined,
        needsSignIn: false,
        lastLoginAt: Date.now(),
      });
      applyConnectedState(set, session, target.serverUrl, target.username, accountId);
      if (opts?.deferSync) {
        void waitForNotificationOpen().then(() => {
          if (!isCurrent() || get().activeAccountId !== accountId) return;
          refetchFeatureStores(accountId);
          void syncAccountDisplayName(accountId);
        });
      } else {
        refetchFeatureStores(accountId);
        void syncAccountDisplayName(accountId);
      }
    } finally {
      if (pendingSwitch === mine) pendingSwitch = null;
      settle();
    }
  },

  removeAccount: async (accountId) => {
    if (get().activeAccountId === accountId) {
      await get().logout();
      return;
    }
    const accountStore = useAccountStore.getState();
    if (!accountStore.getAccountById(accountId)) return;
    // Device sync (#34): as in logout.
    if (!(await releaseDeviceSyncBeforeSignOut([accountId]))) return;
    await flushOwnTagsBeforeSignOut(accountId);
    await teardownPushNotificationsForAccount(accountId).catch(() => undefined);
    await revokeStoredRefreshToken(accountId);
    await jmapClient.clearAccountCredentials(accountId).catch(() => undefined);
    useEmailStore.getState().removeAccount(accountId);
    clearViewerCaches();
    clearVerifiedBrandSenders(accountId);
    accountStore.removeAccount(accountId);
    await forgetRemovedAccount(accountId);
  },

  restoreSession: async () => {
    set({ isLoading: true });
    perfMark('restore-start');
    let restored!: () => void;
    const restoring = new Promise<void>((resolve) => { restored = resolve; });
    restoreUnderWay = restoring;
    try {
      // Wait for persisted caches to finish hydrating from AsyncStorage.
      // Otherwise we read empty defaults and bounce the user back to the
      // login screen - and the feature stores don't have their cached data
      // yet when refetchFeatureStores() checks currentMailboxId / loadedRange
      // at the end of this function.
      const accountHydration = waitForHydration(useAccountStore);
      const emailHydration = waitForHydration(useEmailStore);
      const calendarHydration = waitForHydration(useCalendarStore);
      const contactsHydration = waitForHydration(useContactsStore);
      const [, , initialTap] = await Promise.all([
        accountHydration,
        emailHydration,
        peekInitialNotificationTap(),
      ]);
      if (!initialTap) {
        await Promise.all([calendarHydration, contactsHydration]);
      }
      perfMark('restore-hydrated');
      const accountStore = useAccountStore.getState();

      // Legacy migration: if there are no registered accounts but the old
      // single-slot credentials exist, register them before restoring.
      if (accountStore.accounts.length === 0) {
        const legacy = await jmapClient.consumeLegacyCredentials();
        if (legacy) {
          accountStore.addAccount({
            serverUrl: legacy.serverUrl,
            username: legacy.username,
            displayName: legacy.username,
            email: legacy.username,
            lastLoginAt: Date.now(),
            isConnected: false,
            hasError: false,
          });
          const id = generateAccountId(legacy.username, legacy.serverUrl);
          accountStore.setActiveAccount(id);
        }
      }

      if (useAccountStore.persist.hasHydrated()) {
        void clearOtherMailNotifications(useAccountStore.getState().accounts);
      }

      const tapTarget = initialTap?.accountId
        ? accountStore.getAccountById(initialTap.accountId)
        : undefined;
      const target = (tapTarget?.needsSignIn ? undefined : tapTarget) ?? accountStore.getActiveAccount() ?? accountStore.getDefaultAccount();
      if (!target) {
        set({ isLoading: false, hasRestoredSession: true });
        return false;
      }
      const openingTap = initialTap && (!initialTap.accountId || initialTap.accountId === target.id) ? initialTap : null;
      if (initialTap && !openingTap) await Promise.all([calendarHydration, contactsHydration]);

      // The organisation's idle or session limit ran out while the app was
      // closed: sign out instead of restoring (webmail 6e5d8faec).
      const limits = await import('../lib/session-limits');
      const ended = await limits.sessionEndedWhileAway().catch(() => null);
      if (ended) {
        if (await get().logoutAll({ keepUnsent: true })) {
          limits.announceSessionEnd(ended.kind, ended.limits);
          return false;
        }
        // The user chose to stay signed in (device sync had changes it
        // could not upload): the start goes on, and the limit asks again
        // shortly.
        limits.deferSessionEnd();
      }

      // Point the email store at the target account before any await — so
      // the EmailListScreen, which re-renders the moment the persisted state
      // hydrates, sees the right account's cached emails instead of stale
      // data from a previous session.
      useEmailStore.getState().setActiveAccount(target.id);

      // Start from the session saved at the last connect: the cached mail
      // shows without waiting for the server, and a fresh session follows.
      // Not for an account the server refused: only a new sign-in brings it
      // back, and the load below asks for one.
      let fromCache = false;
      if (!target.needsSignIn) {
        try {
          fromCache = await jmapClient.loadAccountFromCache(target.id);
        } catch (err) {
          // A sign-in or sign-out that began meanwhile owns the client.
          if (err instanceof SessionSupersededError) throw err;
          fromCache = false;
        }
      }
      if (fromCache) {
        accountStore.setActiveAccount(target.id);
        followStoredServer(target.id);
        if (openingTap) {
          beginNotificationOpen();
          prefetchNotificationMessage(openingTap);
        }
        // The client serves the saved session, so the reads go out now. The
        // session here stays null until the server confirmed it: what waits
        // for a live one (push setup, the offline sync, the outbox) waits
        // for that, as on a start without the saved session.
        set({
          isAuthenticated: true,
          isLoading: false,
          hasRestoredSession: true,
          error: null,
          serverUrl: target.serverUrl,
          username: target.username,
          session: null,
          accountId: jmapClient.accountId,
          activeAccountId: target.id,
          client: jmapClient,
          reauth: null,
        });
        unconfirmedStart = target.id;
        perfMark('restore-done', { cached: true });
        if (openingTap) {
          const reads = waitForNotificationOpen().then(async () => {
            if (get().activeAccountId !== target.id || !jmapClient.isConnected) return;
            await Promise.all([calendarHydration, contactsHydration]);
            if (get().activeAccountId !== target.id || !jmapClient.isConnected) return;
            await reloadFeatureStores();
          });
          unconfirmedStartReads = { accountId: target.id, promise: reads };
          void waitForNotificationOpen().then(() => {
            if (get().activeAccountId !== target.id || unconfirmedStart !== target.id) return;
            void startRevalidation(target.id, reads);
            void syncAccountDisplayName(target.id);
          });
        } else {
          const reads = reloadFeatureStores();
          unconfirmedStartReads = { accountId: target.id, promise: reads };
          void startRevalidation(target.id, reads);
          void syncAccountDisplayName(target.id);
        }
        return true;
      }

      try {
        const ok = await jmapClient.loadAccount(target.id);
        perfMark('restore-session');
        if (!ok) {
          // No stored credentials (or corrupt) — genuine logout.
          accountStore.removeAccount(target.id);
          useEmailStore.getState().removeAccount(target.id);
          await forgetRemovedAccount(target.id);
          set({ isLoading: false, hasRestoredSession: true });
          return false;
        }
      } catch (err) {
        if (err instanceof NetworkError) {
          // Server unreachable. Keep credentials, mark account offline, and
          // surface the cached UI so the user can still browse persisted
          // mail / contacts / calendar. The login screen would lose their
          // settings without recourse, which is the bug we're fixing here.
          accountStore.setActiveAccount(target.id);
          accountStore.updateAccount(target.id, {
            isConnected: false,
            hasError: true,
            errorMessage: err.message,
          });
          set({
            isAuthenticated: true,
            isLoading: false,
            hasRestoredSession: true,
            error: null,
            serverUrl: target.serverUrl,
            username: target.username,
            session: null,
            accountId: null,
            activeAccountId: target.id,
            client: jmapClient,
          });
          return true;
        }
        if (err instanceof AuthenticationError) {
          // Server reachable but the stored sign-in refused: keep the account
          // and what is cached for it, as for an unreachable server, and ask
          // for a new sign-in (see keepForSignIn).
          const reauth = await keepForSignIn(target.id);
          accountStore.setActiveAccount(target.id);
          set({
            isAuthenticated: true,
            isLoading: false,
            hasRestoredSession: true,
            error: null,
            serverUrl: target.serverUrl,
            username: target.username,
            session: null,
            accountId: null,
            activeAccountId: target.id,
            client: jmapClient,
            reauth,
          });
          return true;
        }
        throw err;
      }

      accountStore.setActiveAccount(target.id);
      accountStore.updateAccount(target.id, {
        isConnected: true,
        hasError: false,
        errorMessage: undefined,
        needsSignIn: false,
      });

      const session = jmapClient.currentSession!;
      followStoredServer(target.id);
      await checkServerChange(target.id, session);
      if (openingTap) {
        beginNotificationOpen();
        prefetchNotificationMessage(openingTap);
      }
      applyConnectedState(set, session, target.serverUrl, target.username, target.id);
      perfMark('restore-done');
      if (openingTap) {
        void waitForNotificationOpen().then(async () => {
          if (get().activeAccountId !== target.id || !jmapClient.isConnected) return;
          await Promise.all([calendarHydration, contactsHydration]);
          if (get().activeAccountId !== target.id || !jmapClient.isConnected) return;
          refetchFeatureStores(target.id);
          void syncAccountDisplayName(target.id);
        });
      } else {
        // Refresh the cached mailbox list + current folder now that the session
        // is live. Feature stores show persisted data immediately; this swaps
        // in fresh data once the network round-trip completes.
        refetchFeatureStores(target.id);
        void syncAccountDisplayName(target.id);
      }
      return true;
    } catch {
      set({ isLoading: false, hasRestoredSession: true });
      return false;
    } finally {
      if (restoreUnderWay === restoring) restoreUnderWay = null;
      restored();
    }
  },

  // Re-attempt session establishment for the currently active account
  // without disturbing UI state on failure. Used by the network-recovery
  // watcher and any explicit "retry" button. Idempotent: returns true if
  // a session is already live.
  retrySession: async () => {
    const { activeAccountId, session } = get();
    if (!activeAccountId) return false;
    if (session) return true;
    // A switch or sign-in under way decides which account comes up; loading
    // this one would take the client from it.
    if (pendingSwitch || signInsUnderWay > 0) return false;
    // And one that begins meanwhile has the client once this load returns.
    const generation = accountChange;
    const isCurrent = () => generation === accountChange;
    const accountStore = useAccountStore.getState();
    const target = accountStore.getAccountById(activeAccountId);
    if (!target) return false;
    // The server refused its sign-in: only a new one brings it back.
    if (target.needsSignIn) return false;
    // A start from the saved session: its check brings the session up, after
    // the reads that start sent. Loading the account beside it checked the
    // server while those reads were still landing. Only a check that ended
    // without network leaves the load below to try.
    if (unconfirmedStart === activeAccountId) {
      const running = revalidation?.accountId === activeAccountId
        ? revalidation.promise
        : startRevalidation(activeAccountId, readsOfStart(activeAccountId));
      await running;
      if (!isCurrent() || get().activeAccountId !== activeAccountId) return false;
      if (get().session) return true;
      if (get().reauth || unconfirmedStart === activeAccountId) return false;
    }
    const startReads = readsOfStart(activeAccountId);
    try {
      const ok = await jmapClient.loadAccount(activeAccountId);
      if (!ok || !isCurrent()) return false;
      accountStore.updateAccount(activeAccountId, {
        isConnected: true,
        hasError: false,
        errorMessage: undefined,
        needsSignIn: false,
      });
      const fresh = jmapClient.currentSession!;
      followStoredServer(activeAccountId);
      if (startReads) {
        // What the start read from the saved session lands before a server
        // that was replaced drops the caches.
        const recorded = await readServerFingerprint(activeAccountId).catch(() => null);
        if (recorded !== sessionFingerprint(fresh)) await startReads;
        if (!isCurrent()) return false;
      }
      await checkServerChange(activeAccountId, fresh);
      if (!isCurrent()) return false;
      applyConnectedState(set, fresh, target.serverUrl, target.username, activeAccountId);
      refetchFeatureStores(activeAccountId);
      return true;
    } catch (err) {
      if (!isCurrent() || err instanceof SessionSupersededError) return false;
      if (err instanceof AuthenticationError) {
        // Now we know the stored sign-in is refused: the account stays on
        // what is cached for it and asks for a new sign-in (keepForSignIn).
        const reauth = await keepForSignIn(activeAccountId);
        if (isCurrent()) set({ isLoading: false, error: null, reauth });
      }
      // NetworkError or anything else: stay where we are.
      return false;
    }
  },

  clearError: () => set({ error: null }),

  requestReauth: async (accountId) => {
    const reauth = await keepForSignIn(accountId);
    if (reauth) set({ reauth });
  },

  signInAgain: async (accountId) => {
    const reauth = await reauthTargetFor(accountId);
    if (reauth) set({ reauth });
  },

  clearReauth: () => set({ reauth: null }),
}));

/**
 * After a start from the saved session: fetch a fresh one, then do what a
 * load from the server does before the account counts as up: follow the
 * server its credentials sign in to, check the server was not replaced, mark
 * the account connected, put the session in this store and resume the
 * outbox. A refused sign-in keeps the account and asks for a new one, as a
 * load refused at start does (keepForSignIn); no network marks the account
 * offline and drops the saved session, as a start without network does, and
 * the session retry brings it up. A switch, sign-in or sign-out that begins
 * meanwhile owns the client and the stores: the client drops a session that
 * arrives after it (its epoch moved), and the stores are left alone.
 *
 * `reads` are the ones the start sent with the saved session. When the
 * server may have been replaced they end before the check, so nothing they
 * bring back lands after it dropped the caches.
 */
async function revalidateRestoredSession(accountId: string, reads?: Promise<void>): Promise<void> {
  const generation = accountChange;
  const isCurrent = () => generation === accountChange
    && useAuthStore.getState().activeAccountId === accountId;
  const before = jmapClient.connectedAccountId;
  let fresh: JMAPSession | null;
  try {
    fresh = await jmapClient.revalidateSession();
  } catch (err) {
    if (!isCurrent() || err instanceof SessionSupersededError) return;
    unconfirmedStart = null;
    if (err instanceof AuthenticationError) {
      const reauth = await keepForSignIn(accountId);
      if (isCurrent()) useAuthStore.setState({ session: null, accountId: null, isLoading: false, error: null, reauth });
      return;
    }
    useAccountStore.getState().updateAccount(accountId, {
      isConnected: false,
      hasError: true,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    useAuthStore.setState({ session: null, accountId: null });
    return;
  }
  if (!fresh || !isCurrent()) return;
  followStoredServer(accountId);
  if (reads) {
    const recorded = await readServerFingerprint(accountId).catch(() => null);
    if (recorded !== sessionFingerprint(fresh)) await reads;
    if (!isCurrent()) return;
  }
  const dropped = await checkServerChange(accountId, fresh);
  // A keep-alive may have read the session again meanwhile.
  const live = jmapClient.currentSession;
  if (!isCurrent() || !live) return;
  unconfirmedStart = null;
  unconfirmedStartReads = null;
  useAccountStore.getState().updateAccount(accountId, {
    isConnected: true,
    hasError: false,
    errorMessage: undefined,
    needsSignIn: false,
  });
  useAuthStore.setState({ session: live, accountId: jmapClient.accountId });
  resumeOutbox(accountId);
  // The reads made from the saved session went to another JMAP account, or
  // into caches the server check has just dropped.
  if (dropped || jmapClient.connectedAccountId !== before) void reloadFeatureStores();
}

// A 401 on a live session (revoked password/token, expired refresh token)
// used to leave the user on a dead session until relaunch: nothing outside
// the login flow handled `AuthenticationError`, and `retrySession` bailed
// because `session` was still the stale object. Drop the session and retry
// once; if the credentials really are dead, `retrySession` evicts the
// account and shows the login screen with "Session expired".
let authFailureInFlight = false;
jmapClient.onAuthFailure(() => {
  if (authFailureInFlight) return;
  const state = useAuthStore.getState();
  if (!state.isAuthenticated || !state.session) return;
  authFailureInFlight = true;
  // The session read next can be another server's: the outbox waits for its check.
  useOutboxStore.getState().suspend();
  useAuthStore.setState({ session: null });
  void state.retrySession().finally(() => {
    authFailureInFlight = false;
  });
});
