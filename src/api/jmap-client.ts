import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
  JMAPSession,
  JMAPMethodCall,
  JMAPRequestBody,
  JMAPResponseBody,
} from './types';
import { CAPABILITIES } from './types';
import { generateAccountId } from '../lib/account-utils';
import { secureFetch, mayFollowRedirect } from '../lib/client-cert';
import { asUtf8Login, basicAuthHeader, inOtherEncoding } from '../lib/basic-auth';
import {
  refreshOAuthAccessToken,
  TransientRefreshError,
  type OAuthTokens,
  type OAuthTokenSource,
} from '../lib/oauth';
import { withNativeRefreshLock } from '../lib/oauth-refresh-lock';
import { FirstTouchGate } from './first-touch-gate';
import { RequestSlots, type RequestPriority } from './request-slots';
import { downloadNameSegment } from './download-name';
import { writeSharedSecret, moveToSharedGroup } from '../lib/ios-push-shared';
import { beginOwnWrite, recordOwnEmailWrites } from './own-writes';

// Refresh OAuth access tokens this many ms before they actually expire so
// in-flight requests don't race the expiry window.
const TOKEN_REFRESH_LEEWAY_MS = 60_000;

// Deadline on response headers for an ordinary JMAP call, and for blob
// transfers (uploads/downloads can legitimately take minutes on cellular).
// Mirrors the webmail's REQUEST_TIMEOUT_MS / blob timeout (#702): iOS suspends
// sockets in the background and hands back dead pooled connections on resume;
// without a deadline a send or save hangs forever.
export const REQUEST_TIMEOUT_MS = 30_000;
export const BLOB_TIMEOUT_MS = 300_000;

// Base back-off per attempt when the server refuses a request for being one
// too many in parallel (maxConcurrentRequests, #780).
export const CONCURRENT_REQUEST_RETRY_DELAYS_MS = [200, 400, 800];

/** The wait before replay `attempt` of a refused request: its base plus up to as much jitter. */
export function concurrentRequestBackOff(attempt: number): Promise<void> {
  const base = CONCURRENT_REQUEST_RETRY_DELAYS_MS[attempt];
  return new Promise((r) => setTimeout(r, base + Math.random() * base));
}

// Delay before the single transient-network retry of an idempotent request.
const TRANSIENT_RETRY_DELAY_MS = 1000;

// After the token endpoint refused the refresh token: how long to wait for
// the tokens of another process that spent it a moment earlier (the Android
// push handler, the iOS notification extension) to land in storage.
export const STORED_TOKENS_GRACE_MS = 1500;

const LEGACY_CREDENTIALS_KEY = 'jmap_credentials';
const CREDENTIALS_PREFIX = 'jmap_credentials__';

// SecureStore keys: letters, digits, ".", "-", "_" only - no "@" or "/".
// Ids that differ only in other characters share this key, so the key an
// account's sign-in is under comes from storedCredentialsKey.
export function credentialsKey(accountId: string): string {
  return CREDENTIALS_PREFIX + accountId.replace(/[^a-zA-Z0-9._-]/g, '_');
}

/** A key no other id has: each other character as its code point. */
function distinctCredentialsKey(accountId: string): string {
  const id = accountId.replace(/[^a-zA-Z0-9.-]/gu, (c) => `_${c.codePointAt(0)!.toString(16)}_`);
  return `${CREDENTIALS_PREFIX}id-${id}`;
}

export function possibleCredentialsKeys(accountId: string): string[] {
  return [credentialsKey(accountId), distinctCredentialsKey(accountId)];
}

/** Whether `stored`, found under `accountId`'s credentialsKey, is the sign-in of another id with that key. */
function isOfAnotherAccount(stored: string, accountId: string): boolean {
  try {
    const { username, serverUrl } = JSON.parse(stored) as Partial<StoredCredentials>;
    if (!username || !serverUrl) return false;
    const id = generateAccountId(username, serverUrl);
    return id !== accountId && credentialsKey(id) === credentialsKey(accountId);
  } catch {
    return false;
  }
}

/**
 * The stored sign-in of an account and the key it is under, or would be
 * stored under. That is its credentialsKey, except for an account that
 * signed in while another one had that key: it gets a key of its own and
 * stays there.
 */
async function findStoredSignIn(accountId: string): Promise<{ key: string; stored: string | null }> {
  const usual = credentialsKey(accountId);
  const stored = await SecureStore.getItemAsync(usual);
  if (stored && !isOfAnotherAccount(stored, accountId)) return { key: usual, stored };
  const distinct = distinctCredentialsKey(accountId);
  const own = await SecureStore.getItemAsync(distinct);
  if (own || stored) return { key: distinct, stored: own || null };
  return { key: usual, stored: null };
}

/**
 * The SecureStore key the sign-in of `accountId` is under. An item the device
 * can't decrypt any more makes the read throw; that still leaves the key to
 * write a new sign-in over it, or to delete it.
 */
export async function storedCredentialsKey(accountId: string): Promise<string> {
  try {
    return await readCredentialsKey(accountId);
  } catch {
    return credentialsKey(accountId);
  }
}

/** {@link storedCredentialsKey}, but throws when the sign-in can't be read. */
export async function readCredentialsKey(accountId: string): Promise<string> {
  return (await findStoredSignIn(accountId)).key;
}

async function writeCredentials(accountId: string, credentials: StoredCredentials): Promise<void> {
  const value = JSON.stringify(credentials);
  await writeSharedSecret(await storedCredentialsKey(accountId), value);
}

// The session document from the account's last connect (URLs, account ids,
// capabilities; no secrets). Start-up uses it to show the account without
// waiting for the network, then fetches a fresh one (revalidateSession).
const SESSION_CACHE_PREFIX = 'jmap_session_cache__';

function sessionCacheKey(accountId: string): string {
  return SESSION_CACHE_PREFIX + accountId;
}

interface CachedSession {
  serverUrl: string;
  session: JMAPSession;
}

export interface StoredCredentials {
  serverUrl: string;
  username: string;
  password: string;
  accessToken?: string;
  // OAuth-only — present when credentials came in via the webmail handoff
  // OAuth path rather than password auth. The token endpoint and client id
  // are needed for refresh; without them the access token would just expire.
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint?: string;
  clientId?: string;
  tokenSource?: OAuthTokenSource;
  // The OIDC id token of a browser sign-in, for ending the provider's
  // session at sign-out (lib/oauth-native endProviderSession).
  idToken?: string;
  // The admin's own client id at the provider (OAuthTokens.adminClient).
  adminClient?: boolean;
  // How a password sign-in with characters outside ASCII is sent
  // (lib/basic-auth BasicLogin).
  basicUtf8?: boolean;
}

/**
 * The login a request belongs to. It is taken together with the request's
 * address and gives the request its Authorization header (authHeaderFor).
 */
export type RequestLogin = Pick<StoredCredentials, 'serverUrl' | 'username'>;

function rateLimitKey(login: RequestLogin | null): string {
  return login ? `${login.serverUrl} ${login.username}` : '';
}

/**
 * RFC 8620 §3.6.1 limit error naming the server's parallel-request ceiling.
 * Stalwart refuses the surplus of a burst with 400 jmap:error:limit /
 * maxConcurrentRequests BEFORE any method runs, so the request is safe to
 * replay - even a /set.
 */
export function isConcurrentRequestRefusal(status: number, body: string): boolean {
  if (status !== 400) return false;
  try {
    const parsed = JSON.parse(body) as { type?: unknown; limit?: unknown } | null;
    return (
      parsed?.type === 'urn:ietf:params:jmap:error:limit' &&
      parsed?.limit === 'maxConcurrentRequests'
    );
  } catch {
    return false;
  }
}

/**
 * Seconds or HTTP-date `Retry-After`, capped at 5 minutes, defaulting to 60 s
 * when missing or unparseable (an HTTP-date used to turn into `NaN` ms).
 */
export function parseRetryAfter(header: string | null): number {
  if (!header) return 60_000;
  const seconds = Number(header);
  if (!Number.isNaN(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 300_000);
  }
  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    const ms = date - Date.now();
    return ms > 0 ? Math.min(ms, 300_000) : 60_000;
  }
  return 60_000;
}

const READ_ONLY_METHOD = /\/(?:get|query|changes|queryChanges|parse)$|^Core\/echo$/;

// Whether a batch must not be sent again after the connection failed without
// an answer. The server may already have acted on it, so only batches made of
// read methods are replayed (webmail isReplaySafeRequest): a retried /set,
// /copy, /import or submission would be done twice - one Send delivering two
// messages, one move or delete applied on top of its own result.
function hasNonIdempotentMethod(methodCalls: ReadonlyArray<JMAPMethodCall>): boolean {
  return methodCalls.length === 0 || methodCalls.some(([name]) => !READ_ONLY_METHOD.test(name));
}

function fetchSessionDescribes(session: unknown): session is JMAPSession {
  if (!session || typeof session !== 'object') return false;
  const s = session as Partial<JMAPSession>;
  return typeof s.apiUrl === 'string';
}

/**
 * `url` with the scheme and host lowercased and a default port dropped, so a
 * response's final URL can be compared with the requested one.
 */
function canonicalUrl(url: string): string {
  const m = /^(https?):\/\/([^/?#]+)(.*)$/i.exec(url);
  if (!m) return url;
  const scheme = m[1].toLowerCase();
  const host = m[2].toLowerCase().replace(scheme === 'https' ? /:443$/ : /:80$/, '');
  return `${scheme}://${host}${m[3]}`;
}

// Shared response helpers live in ./jmap-result (dependency-free) and are
// re-exported here for convenience.
export {
  JMAPMethodError, requireMethodResult, assertSetResult, batched, ScheduleTooLateError, SubmissionQuotaError,
  parseHoldLimit,
} from './jmap-result';

/**
 * Stalwart advertises `maxDelayedSend` as a fixed 30 days, while its MTA
 * rejects any hold beyond the `futureRelease` limit, 7 days by default.
 */
const STALWART_ADVERTISED_MAX_DELAYED_SEND = 30 * 24 * 60 * 60;
const STALWART_DEFAULT_MAX_HOLD = 7 * 24 * 60 * 60;

export class JMAPClient {
  private session: JMAPSession | null = null;
  private credentials: StoredCredentials | null = null;
  private _accountId: string | null = null;
  /**
   * Bumped whenever the client is handed to another account (a load, a
   * sign-in, a snapshot put back, a reset). Account changes can overlap, and
   * a load or sign-in whose session arrives after a newer one began must not
   * install it (see SessionSupersededError).
   */
  private sessionEpoch = 0;
  /**
   * The local account id the session was loaded or signed in for, which
   * keys its saved session document (rememberSession). Null while no
   * session is up.
   */
  private sessionCacheId: string | null = null;
  private firstTouchGate = new FirstTouchGate();
  // API requests and session fetches in flight, kept within the server's
  // maxConcurrentRequests (#172). A refusal that still comes - another
  // process of the app, a request of the webmail - is replayed.
  // The limit outlives the session: requests still waiting when it is
  // dropped (a session check or reload under way) would otherwise all go out
  // at once and get refused.
  private requestSlots = new RequestSlots(() => {
    if (this.session) this.concurrencyLimit = this.coreCapability?.maxConcurrentRequests;
    return this.concurrencyLimit;
  });
  private concurrencyLimit: number | undefined;
  /** When the rate limit of a login on its server ends (rateLimitKey). */
  private rateLimits = new Map<string, number>();
  private authFailureListeners = new Set<(err: AuthenticationError) => void>();
  private rateLimitListeners = new Set<(retryAfterMs: number) => void>();
  private tokenRefreshListeners = new Set<() => void>();
  private serverStatusListeners = new Set<(problem: ServerProblem | null, accountId: string | null) => void>();
  /** Hold limits learned from rejected scheduled sends, per server (seconds). */
  private learnedHoldLimits = new Map<string, number>();

  get accountId(): string {
    if (!this._accountId) {
      throw new Error('Not authenticated - call connect() first');
    }
    return this._accountId;
  }

  /**
   * The primary account id while a session is up; null before one is (a
   * cold start shows the mail view persisted from the last session first)
   * and while another account loads. For code that runs at render or in
   * selectors; API calls use `accountId`, which throws.
   */
  get connectedAccountId(): string | null {
    return this._accountId;
  }

  get currentSession(): JMAPSession | null {
    return this.session;
  }

  get username(): string | null {
    return this.credentials?.username ?? null;
  }

  get serverUrl(): string | null {
    return this.credentials?.serverUrl ?? null;
  }

  // True when the session authenticates with a Bearer token (OAuth handoff or
  // token login) rather than a username/password. Used by the security screen
  // to hide password/TOTP management, which only applies to password accounts.
  get usesBearerAuth(): boolean {
    return !!this.credentials?.accessToken;
  }

  /**
   * Whether requests are signed in with `password` itself: not with a token,
   * nor with an app password, which QR pairing hands out.
   */
  signsInWith(password: string): boolean {
    return !!this.credentials && !this.credentials.accessToken && this.credentials.password === password;
  }

  // A pasted access token, as opposed to an OAuth bundle (which always names
  // the token endpoint it renews at).
  get usesPastedToken(): boolean {
    return !!this.credentials?.accessToken && !this.credentials.tokenEndpoint;
  }

  /** The OAuth client the session's tokens were issued to (null without a bundle). */
  get oauthClientId(): string | null {
    return (this.credentials?.accessToken && this.credentials.clientId) || null;
  }

  get isConnected(): boolean {
    return this.session !== null && this._accountId !== null;
  }

  // ── Lifecycle hooks ───────────────────────────────────
  // The auth store subscribes to auth failures so a revoked token/password
  // leads back to the login screen instead of a dead session; the offline
  // banner subscribes to rate-limit windows; the live-update layer recreates
  // the SSE stream whenever the bearer token rotates.

  onAuthFailure(listener: (err: AuthenticationError) => void): () => void {
    this.authFailureListeners.add(listener);
    return () => this.authFailureListeners.delete(listener);
  }

  onRateLimit(listener: (retryAfterMs: number) => void): () => void {
    this.rateLimitListeners.add(listener);
    return () => this.rateLimitListeners.delete(listener);
  }

  onTokenRefresh(listener: () => void): () => void {
    this.tokenRefreshListeners.add(listener);
    return () => this.tokenRefreshListeners.delete(listener);
  }

  /**
   * How each request went: a `ServerProblem`, or null for an answer from the
   * server, with the app's id of the account it was for. The server status
   * banner (#167) listens.
   */
  onServerStatus(listener: (problem: ServerProblem | null, accountId: string | null) => void): () => void {
    this.serverStatusListeners.add(listener);
    return () => this.serverStatusListeners.delete(listener);
  }

  private notifyServerStatus(accountId: string | null, problem: ServerProblem | null): void {
    for (const l of this.serverStatusListeners) {
      try { l(problem, accountId); } catch { /* listener errors must not mask the request */ }
    }
  }

  private notifyAuthFailure(err: AuthenticationError): void {
    for (const l of this.authFailureListeners) {
      try { l(err); } catch { /* listener errors must not mask the request */ }
    }
  }

  /** Whether the server limits `login` right now; the one held now by default. */
  isRateLimited(login: RequestLogin | null = this.login): boolean {
    return this.rateLimitRemainingMs(login) > 0;
  }

  rateLimitRemainingMs(login: RequestLogin | null = this.login): number {
    return Math.max(0, (this.rateLimits.get(rateLimitKey(login)) ?? 0) - Date.now());
  }

  private setRateLimited(login: RequestLogin | null, retryAfterMs: number): void {
    this.rateLimits.set(rateLimitKey(login), Date.now() + retryAfterMs);
    for (const l of this.rateLimitListeners) {
      try { l(retryAfterMs); } catch { /* ignore */ }
    }
  }

  // ── Authentication ────────────────────────────────────

  /** The login the client holds now, for a request that starts here. */
  get login(): RequestLogin | null {
    if (!this.credentials) return null;
    const { serverUrl, username } = this.credentials;
    return { serverUrl, username };
  }

  /** Whether the client still holds `login`; renewed tokens don't change that. */
  private holds(login: RequestLogin | null): boolean {
    const now = this.credentials;
    if (!login || !now) return !login && !now;
    return now.serverUrl === login.serverUrl && now.username === login.username;
  }

  /** Throw SessionSupersededError when the client went on to another login. */
  private assertLogin(login: RequestLogin | null): void {
    if (!this.holds(login)) throw new SessionSupersededError();
  }

  /**
   * The Authorization header for a request started in `login`. Throws
   * SessionSupersededError when the client holds another login.
   */
  authHeaderFor(login: RequestLogin | null): string {
    this.assertLogin(login);
    return this.authHeader;
  }

  // Public so blob upload/download helpers (which can't go through the JMAP
  // request body) can fetch the same Authorization header the rest of the
  // client uses. The value is recomputed each access and never cached. For an
  // address read from the session in the same step, otherwise authHeaderFor.
  get authHeader(): string {
    if (!this.credentials) throw new Error('No credentials');
    if (this.credentials.accessToken) {
      return `Bearer ${this.credentials.accessToken}`;
    }
    return basicAuthHeader(this.credentials);
  }

  /**
   * Password login. When the server answers 402 "MFA code required" and no
   * `totp` was supplied, throws `TotpRequiredError` so the UI can ask for a
   * code. With a code, Stalwart 0.16+ no longer accepts the legacy
   * `password$totp` Basic convention, so the structured login endpoint is used
   * to obtain OAuth tokens (see `connectWithTotp`).
   */
  async connect(
    serverUrl: string,
    username: string,
    password: string,
    totp?: string,
    /** Cancels the token requests of a TOTP sign-in (the sign-in screen's Cancel). */
    signal?: AbortSignal,
  ): Promise<JMAPSession> {
    const baseUrl = serverUrl.replace(/\/+$/, '');
    const epoch = this.detachSession();
    if (totp) {
      return this.connectWithTotp(baseUrl, username, password, totp, epoch, signal);
    }
    this.credentials = asUtf8Login<StoredCredentials>({ serverUrl: baseUrl, username, password });

    const fetched = await this.fetchSession(baseUrl);
    this.assertCurrentSession(epoch);
    // Still this sign-in's, in the encoding the server took.
    const credentials: StoredCredentials = this.credentials!;
    const session = this.rewriteSessionUrls(fetched, baseUrl);
    this.session = session;
    this._accountId = this.resolveAccountId(session);
    this.firstTouchGate.reset();

    const accountId = generateAccountId(username, baseUrl);
    this.sessionCacheId = accountId;
    this.rememberSession();
    await writeCredentials(accountId, credentials);

    return session;
  }

  /**
   * TOTP login through Stalwart's structured auth endpoint (`/api/auth` with a
   * separate `mfaToken`, then `/auth/token` with PKCE). The resulting bundle is
   * persisted as an OAuth account so the normal refresh path keeps it alive.
   * Falls back to the legacy `password$totp` Basic convention when the server
   * predates the structured endpoint (404).
   */
  private async connectWithTotp(
    baseUrl: string,
    username: string,
    password: string,
    totp: string,
    epoch: number,
    signal?: AbortSignal,
  ): Promise<JMAPSession> {
    const { exchangePasswordForTokens, LoginEndpointMissingError } = await import('../lib/totp-login');
    let tokens: OAuthTokens;
    try {
      tokens = await exchangePasswordForTokens(baseUrl, username, password, totp, { signal });
    } catch (err) {
      if (err instanceof LoginEndpointMissingError) {
        this.assertCurrentSession(epoch);
        // Pre-0.16 Stalwart: TOTP rides along in the Basic password.
        return this.connect(baseUrl, username, `${password}$${totp}`);
      }
      throw err;
    }
    // Signing in again would take the client back from a newer account change.
    this.assertCurrentSession(epoch);
    const { session } = await this.connectWithOAuth(baseUrl, tokens, username);
    return session;
  }

  /**
   * Access-token login (an API token the user pasted, e.g. from Fastmail).
   * The token is the whole credential: it names the account, so the username
   * comes from the session, and with no refresh token it lasts until the
   * provider expires or revokes it.
   */
  async connectWithToken(
    serverUrl: string,
    accessToken: string,
  ): Promise<{ session: JMAPSession; username: string; accountId: string }> {
    const baseUrl = serverUrl.replace(/\/+$/, '');
    const epoch = this.detachSession();
    this.credentials = { serverUrl: baseUrl, username: '', password: '', accessToken };

    let fetched: JMAPSession;
    try {
      fetched = await this.fetchSession(baseUrl);
    } catch (err) {
      // A newer account change owns the credentials now.
      this.assertCurrentSession(epoch);
      this.credentials = null;
      if (err instanceof AuthenticationError || (err instanceof Error && /^Session discovery failed: 403\b/.test(err.message))) {
        throw new InvalidTokenError();
      }
      throw err;
    }
    this.assertCurrentSession(epoch);
    const session = this.rewriteSessionUrls(fetched, baseUrl);
    this.session = session;
    this._accountId = this.resolveAccountId(session);
    this.firstTouchGate.reset();

    const username = session.username;
    if (!username) {
      this.reset();
      throw new Error('The server did not name the account');
    }
    const credentials: StoredCredentials = { ...this.credentials!, username };
    this.credentials = credentials;

    const accountId = generateAccountId(username, baseUrl);
    this.sessionCacheId = accountId;
    this.rememberSession();
    await writeCredentials(accountId, credentials);

    return { session, username, accountId };
  }

  // OAuth login via webmail handoff. The webmail did the OAuth dance against
  // Stalwart and handed us a complete token bundle. We persist the bundle
  // so subsequent launches can refresh without prompting the user again.
  // `preferredUsername` (the address the user typed) wins over the session's
  // `username`, which for OIDC logins may be a bare `preferred_username`.
  async connectWithOAuth(
    serverUrl: string,
    tokens: OAuthTokens,
    preferredUsername?: string,
  ): Promise<{ session: JMAPSession; username: string; accountId: string }> {
    const baseUrl = serverUrl.replace(/\/+$/, '');
    const epoch = this.detachSession();
    this.credentials = {
      serverUrl: baseUrl,
      username: '',
      password: '',
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      tokenEndpoint: tokens.tokenEndpoint,
      clientId: tokens.clientId,
      tokenSource: tokens.source,
      ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
      ...(tokens.adminClient ? { adminClient: true } : {}),
    };

    const fetched = await this.fetchSession(baseUrl);
    this.assertCurrentSession(epoch);
    const session = this.rewriteSessionUrls(fetched, baseUrl);
    this.session = session;
    this._accountId = this.resolveAccountId(session);
    this.firstTouchGate.reset();

    // The JMAP session document carries the authenticated user's identifier
    // — use it as the username so per-account storage keys are stable across
    // restarts and OAuth re-logins.
    const username =
      preferredUsername || session.username || tokens.accessToken.slice(0, 8);
    // Still this sign-in's, possibly with tokens refreshed during the fetch.
    const credentials: StoredCredentials = { ...this.credentials!, username };
    this.credentials = credentials;

    const accountId = generateAccountId(username, baseUrl);
    this.sessionCacheId = accountId;
    this.rememberSession();
    await writeCredentials(accountId, credentials);

    return { session, username, accountId };
  }

  /**
   * Keep refreshed tokens with the account they were refreshed for
   * (`refreshed`). The client may serve another account by the time the
   * token endpoint answers (a switch while the account being left
   * refreshed): the tokens then go to that account's stored credentials, if
   * it still has any, and never into the ones in use. They used to, and were
   * saved under the other account, which then signed in as this one.
   */
  private async persistRefreshedTokens(refreshed: StoredCredentials, next: OAuthTokens): Promise<void> {
    const accountId = generateAccountId(refreshed.username, refreshed.serverUrl);
    const current = this.credentials;
    const inUse = !!current
      && generateAccountId(current.username, current.serverUrl) === accountId;
    let base: StoredCredentials;
    if (inUse && current) {
      base = current;
    } else {
      // Signed out meanwhile: nothing to keep.
      const stored = await this.getStoredCredentials(accountId);
      if (!stored) return;
      base = stored;
    }
    if (base.accessToken === next.accessToken) return;
    const updated: StoredCredentials = {
      ...base,
      accessToken: next.accessToken,
      // Some IdPs rotate refresh tokens; others reuse. Fall back to the
      // existing one when the response omits it.
      refreshToken: next.refreshToken ?? base.refreshToken,
      expiresAt: next.expiresAt,
      tokenEndpoint: next.tokenEndpoint,
      clientId: next.clientId,
      idToken: next.idToken ?? base.idToken,
    };
    if (inUse) this.credentials = updated;
    await writeCredentials(accountId, updated);
    if (!inUse) return;
    for (const l of this.tokenRefreshListeners) {
      try { l(); } catch { /* ignore */ }
    }
  }

  /**
   * Take the stored OAuth tokens when they are newer than the ones in memory:
   * on iOS the notification extension refreshes them too and writes the new
   * bundle back. True when the in-memory tokens changed.
   */
  private async adoptStoredTokens(): Promise<boolean> {
    const current = this.credentials;
    if (!current?.accessToken || !current.refreshToken) return false;
    const accountId = generateAccountId(current.username, current.serverUrl);
    const stored = await this.getStoredCredentials(accountId).catch(() => null);
    // Another account may have been opened meanwhile.
    if (this.credentials !== current) return false;
    if (!stored?.accessToken || stored.accessToken === current.accessToken) return false;
    const isNewer =
      (stored.expiresAt ?? 0) > (current.expiresAt ?? 0)
      || (
        stored.refreshToken !== current.refreshToken
        && (stored.expiresAt ?? 0) > Date.now() + TOKEN_REFRESH_LEEWAY_MS
      );
    if (!isNewer) return false;
    this.credentials = {
      ...current,
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken ?? current.refreshToken,
      expiresAt: stored.expiresAt,
    };
    for (const l of this.tokenRefreshListeners) {
      try { l(); } catch { /* ignore */ }
    }
    return true;
  }

  private currentOAuthTokens(): { credentials: StoredCredentials; tokens: OAuthTokens } | null {
    const credentials = this.credentials;
    if (
      !credentials?.accessToken ||
      !credentials.refreshToken ||
      !credentials.tokenEndpoint ||
      !credentials.clientId
    ) {
      return null;
    }
    return {
      credentials,
      tokens: {
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        expiresAt: credentials.expiresAt,
        tokenEndpoint: credentials.tokenEndpoint,
        clientId: credentials.clientId,
        source: credentials.tokenSource,
      },
    };
  }

  /** OAuth bundle stored for `accountId` (null for password accounts). */
  async getStoredOAuthTokens(accountId: string): Promise<OAuthTokens | null> {
    const creds = await this.getStoredCredentials(accountId);
    if (!creds?.accessToken || !creds.refreshToken || !creds.tokenEndpoint || !creds.clientId) return null;
    return {
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
      tokenEndpoint: creds.tokenEndpoint,
      clientId: creds.clientId,
      source: creds.tokenSource,
      ...(creds.idToken ? { idToken: creds.idToken } : {}),
      ...(creds.adminClient ? { adminClient: true } : {}),
    };
  }

  // Proactive refresh: when the access token is about to expire, swap it for
  // a fresh one. Quiet no-op for password credentials. Public so long-lived
  // consumers of `authHeader` (SSE stream, file downloads) can make sure the
  // header they capture is not about to expire.
  async ensureFreshToken(): Promise<void> {
    const initial = this.currentOAuthTokens();
    if (!initial) return;
    const { expiresAt } = initial.tokens;
    if (expiresAt == null) return;
    if (expiresAt - Date.now() > TOKEN_REFRESH_LEEWAY_MS) return;
    const lockKey = await storedCredentialsKey(generateAccountId(initial.credentials.username, initial.credentials.serverUrl));
    await withNativeRefreshLock(lockKey, async () => {
      // Another process may have refreshed already (the iOS notification
      // extension, the Android push handler); use its tokens rather than spend
      // a refresh token the server has replaced.
      await this.adoptStoredTokens();
      // Read again whatever that returned: another caller may have taken the
      // stored tokens while this one waited, and the copy read above is then
      // spent. Stalwart revokes the whole sign-in when a refresh token two
      // rotations old comes back.
      const current = this.currentOAuthTokens();
      if (!current || !this.holds(initial.credentials) || current.tokens.expiresAt == null) return;
      if (current.tokens.expiresAt - Date.now() > TOKEN_REFRESH_LEEWAY_MS) return;
      try {
        const next = await refreshOAuthAccessToken(current.tokens);
        await this.persistRefreshedTokens(current.credentials, next);
      } catch {
        // Surface as AuthenticationError on the next 401; refresh may be
        // temporarily failing (network) and the reactive retry path catches it.
      }
    });
  }

  // Reactive refresh after a 401. Returns true if a fresh token was obtained
  // so the caller can retry the original request. A transient token-endpoint
  // failure (offline, 5xx, 429) is rethrown as a NetworkError so callers keep
  // the account instead of evicting it (webmail 1.7.6 "keep the session when
  // the auth server is briefly unreachable"). `login` is the one the refused
  // request was sent for: when the client holds another one, nothing is
  // refreshed and this throws SessionSupersededError.
  async forceRefreshToken(login: RequestLogin | null = this.login): Promise<boolean> {
    this.assertLogin(login);
    const refused = this.currentOAuthTokens();
    if (!refused) return false;
    const lockKey = await storedCredentialsKey(generateAccountId(refused.credentials.username, refused.credentials.serverUrl));
    return withNativeRefreshLock(lockKey, async () => {
      // A newer token in storage (refreshed by the iOS notification extension
      // or Android native push) is worth a retry before refreshing again.
      if (await this.adoptStoredTokens()) return true;
      this.assertLogin(login);
      const current = this.currentOAuthTokens();
      if (!current) return false;
      // Another caller took newer tokens while this one waited: retry with them.
      if (current.tokens.accessToken !== refused.tokens.accessToken) return true;
      try {
        const next = await refreshOAuthAccessToken(current.tokens);
        await this.persistRefreshedTokens(current.credentials, next);
        return true;
      } catch (err) {
        if (err instanceof TransientRefreshError) {
          throw new RefreshUnavailableError(err.message);
        }
        // Refused: another process may have just spent this refresh token on
        // a server that rotates them. Its tokens are about to be stored; take
        // them rather than end the session.
        await new Promise((r) => setTimeout(r, STORED_TOKENS_GRACE_MS));
        this.assertLogin(login);
        return this.adoptStoredTokens();
      }
    });
  }

  /**
   * After a successful password change the stored credential must follow,
   * otherwise the next request gets a 401 and the next launch evicts the
   * account. No-op for bearer sessions. `login` is the one whose password was
   * changed; when the client holds another one, only the stored credential of
   * `login` changes.
   */
  async updatePassword(newPassword: string, login: RequestLogin | null = this.login): Promise<void> {
    if (login && !this.holds(login)) {
      const id = generateAccountId(login.username, login.serverUrl);
      const stored = await this.getStoredCredentials(id);
      if (!stored || stored.accessToken) return;
      await this.setStoredCredentials(id, asUtf8Login({ ...stored, password: newPassword }));
      return;
    }
    if (!this.credentials || this.credentials.accessToken) return;
    this.credentials = asUtf8Login({ ...this.credentials, password: newPassword });
    const accountId = generateAccountId(
      this.credentials.username,
      this.credentials.serverUrl,
    );
    await writeCredentials(accountId, this.credentials);
  }

  // Legacy single-slot restore - kept for backward-compat tests. New code
  // should use loadAccount(accountId) driven by the account registry.
  async restoreSession(): Promise<boolean> {
    const stored = await SecureStore.getItemAsync(LEGACY_CREDENTIALS_KEY);
    if (!stored) return false;

    try {
      const creds: StoredCredentials = JSON.parse(stored);
      this.credentials = creds;
      this.session = this.rewriteSessionUrls(
        await this.fetchSession(creds.serverUrl),
        creds.serverUrl,
      );
      this._accountId = this.resolveAccountId(this.session);
      this.firstTouchGate.reset();
      return true;
    } catch {
      await this.logout();
      return false;
    }
  }

  async loadAccount(accountId: string): Promise<boolean> {
    const epoch = this.detachSession();
    const { key, stored } = await findStoredSignIn(accountId);
    // A newer load may have put its credentials in by now.
    this.assertCurrentSession(epoch);
    if (!stored) return false;
    // iOS: credentials saved before the notification extension existed move
    // to the keychain group it can read (a no-op elsewhere and afterwards).
    void moveToSharedGroup(key).catch(() => undefined);

    let creds: StoredCredentials;
    try {
      creds = JSON.parse(stored);
    } catch {
      // Corrupt entry — credentials can't be used. Caller should evict.
      return false;
    }

    // Errors past this point propagate so callers can distinguish
    // unrecoverable (AuthenticationError) from transient (NetworkError) and
    // avoid clearing credentials when the server is just unreachable.
    this.credentials = creds;
    this.firstTouchGate.reset();
    let fetched: JMAPSession;
    try {
      fetched = await this.fetchSession(creds.serverUrl);
    } catch (err) {
      // The client belongs to a newer account change, which may be up.
      this.assertCurrentSession(epoch);
      // Don't leave a half-populated client behind; the caller needs to know
      // the session is unavailable. Credentials stay in memory so a retry
      // after the network comes back doesn't need a re-login.
      this.session = null;
      this._accountId = null;
      if (err instanceof AuthenticationError) throw err;
      if (err instanceof NetworkError) throw err;
      // Anything else is treated as transport-level. Wrapping rather than
      // rethrowing the raw fetch error gives callers a single check.
      throw new NetworkError(
        err instanceof Error ? err.message : 'Server unreachable',
      );
    }
    this.assertCurrentSession(epoch);
    const session = this.rewriteSessionUrls(fetched, creds.serverUrl);
    this.session = session;
    this._accountId = this.resolveAccountId(session);
    this.sessionCacheId = accountId;
    this.rememberSession();
    return true;
  }

  /**
   * Serve no account until the next session is up. The app's stores switch
   * to the account being signed in first, and the old session would carry
   * the new credentials once they are swapped in: a request in between (an
   * outbox replay, a refresh) would reach the previous account. Callers that
   * switch keep a snapshot() to put it back on failure. Resolves to the new
   * epoch, which the load or sign-in checks once its session arrives.
   */
  private detachSession(): number {
    this.session = null;
    this._accountId = null;
    this.sessionCacheId = null;
    this.sessionEpoch += 1;
    return this.sessionEpoch;
  }

  /**
   * Throw SessionSupersededError when the client was handed to another
   * account since `epoch`. Account changes overlap (B tapped, then C before
   * B's session is up): the older one's session must not replace the newer
   * one's, nor sit under its credentials.
   */
  private assertCurrentSession(epoch: number): void {
    if (epoch !== this.sessionEpoch) throw new SessionSupersededError();
  }

  /**
   * Start-up without a network round trip: the account's credentials and the
   * session document saved at its last connect. Returns false when either is
   * missing (or the saved one is for another server); the caller then uses
   * loadAccount. A wrong password or revoked token surfaces on the first
   * request (401, onAuthFailure) or in revalidateSession. Like loadAccount it
   * hands the client to the account at once, and throws
   * SessionSupersededError when another account change began while the saved
   * session was read: that one owns the client.
   */
  async loadAccountFromCache(accountId: string): Promise<boolean> {
    const epoch = this.detachSession();
    const [{ key, stored }, cachedRaw] = await Promise.all([
      findStoredSignIn(accountId),
      AsyncStorage.getItem(sessionCacheKey(accountId)).catch(() => null),
    ]);
    this.assertCurrentSession(epoch);
    if (!stored || !cachedRaw) return false;
    let creds: StoredCredentials;
    let cached: CachedSession;
    try {
      creds = JSON.parse(stored);
      cached = JSON.parse(cachedRaw);
    } catch {
      return false;
    }
    if (!cached?.session?.apiUrl || cached.serverUrl !== creds.serverUrl) return false;
    let accountIdInSession: string;
    try {
      accountIdInSession = this.resolveAccountId(cached.session);
    } catch {
      return false;
    }
    // As in loadAccount: iOS credentials saved before the notification
    // extension existed move to the keychain group it can read.
    void moveToSharedGroup(key).catch(() => undefined);
    this.credentials = creds;
    this.firstTouchGate.reset();
    this.session = cached.session;
    this._accountId = accountIdInSession;
    this.sessionCacheId = accountId;
    return true;
  }

  /**
   * Fetch a fresh session document for the account the client holds now,
   * after a start from the saved one. Resolves null when the client was
   * handed to another account meanwhile (a switch, sign-in, sign-out or a
   * snapshot put back: the session epoch moved), and the result is dropped.
   * On a failure the saved session goes, as loadAccount leaves none behind,
   * and the error is thrown: AuthenticationError for refused credentials,
   * anything else for a server that could not be reached.
   */
  async revalidateSession(): Promise<JMAPSession | null> {
    const creds = this.credentials;
    if (!creds || !this.session) return null;
    const epoch = this.sessionEpoch;
    let fresh: JMAPSession;
    let accountIdInSession: string;
    try {
      fresh = this.rewriteSessionUrls(await this.fetchSession(creds.serverUrl), creds.serverUrl);
      if (epoch !== this.sessionEpoch) return null;
      accountIdInSession = this.resolveAccountId(fresh);
    } catch (err) {
      if (epoch !== this.sessionEpoch) return null;
      this.session = null;
      this._accountId = null;
      throw err;
    }
    this.session = fresh;
    this._accountId = accountIdInSession;
    this.rememberSession();
    return fresh;
  }

  /**
   * Save the live session document for the next start, under the local
   * account id the session was loaded for (the registry's, which for an
   * account signed in before ports were part of ids is username@host).
   */
  private rememberSession(): void {
    if (!this.session || !this.credentials) return;
    const accountId = this.sessionCacheId
      ?? generateAccountId(this.credentials.username, this.credentials.serverUrl);
    const entry: CachedSession = { serverUrl: this.credentials.serverUrl, session: this.session };
    void AsyncStorage.setItem(sessionCacheKey(accountId), JSON.stringify(entry)).catch(() => undefined);
  }

  /**
   * Snapshot of the live connection so a failed "add account" / switch can put
   * the previous account back without a network round-trip.
   */
  snapshot(): ClientSnapshot {
    return {
      session: this.session,
      credentials: this.credentials,
      accountId: this._accountId,
      sessionCacheId: this.sessionCacheId,
    };
  }

  restoreSnapshot(snap: ClientSnapshot): void {
    this.sessionEpoch += 1;
    this.session = snap.session;
    this.credentials = snap.credentials;
    this._accountId = snap.accountId;
    this.sessionCacheId = snap.sessionCacheId ?? null;
    this.firstTouchGate.reset();
  }

  async clearAccountCredentials(accountId: string): Promise<void> {
    await SecureStore.deleteItemAsync(await storedCredentialsKey(accountId));
    await AsyncStorage.removeItem(sessionCacheKey(accountId)).catch(() => undefined);
  }

  async clearAllCredentials(accountIds: string[]): Promise<void> {
    await Promise.all([
      SecureStore.deleteItemAsync(LEGACY_CREDENTIALS_KEY),
      ...accountIds.map(async (id) => SecureStore.deleteItemAsync(await storedCredentialsKey(id))),
      ...accountIds.map((id) => AsyncStorage.removeItem(sessionCacheKey(id)).catch(() => undefined)),
    ]);
  }

  // One-time migration: if an old single-slot credential exists, return its
  // contents so the caller can register it in the account registry.
  async consumeLegacyCredentials(): Promise<StoredCredentials | null> {
    const stored = await SecureStore.getItemAsync(LEGACY_CREDENTIALS_KEY);
    if (!stored) return null;
    try {
      const creds: StoredCredentials = JSON.parse(stored);
      // Re-save under the per-account key before dropping the legacy entry
      const accountId = generateAccountId(creds.username, creds.serverUrl);
      await writeSharedSecret(await storedCredentialsKey(accountId), stored);
      await SecureStore.deleteItemAsync(LEGACY_CREDENTIALS_KEY);
      return creds;
    } catch {
      await SecureStore.deleteItemAsync(LEGACY_CREDENTIALS_KEY);
      return null;
    }
  }

  // Rewrite session URLs to share the origin the client connected with.
  // JMAP servers often self-report localhost/container-internal hostnames in
  // apiUrl/downloadUrl/etc. that are unreachable from mobile clients (e.g.
  // the Android emulator can't resolve the host's "localhost"), and some
  // deployments advertise relative URLs (`/jmap/`) which `fetch` can't use.
  //
  // Splits via plain string indexing rather than `new URL()` because RN's
  // URL polyfill mutates inputs (appends trailing slashes, normalises
  // characters) and would corrupt the RFC 6570 templates {accountId}/{blobId}
  // before the caller has a chance to substitute values into them.
  //
  // A URL on another HTTPS origin than the server's own apiUrl is one it
  // deliberately hosts elsewhere (Fastmail serves downloads from a separate
  // domain) and is kept; everything else moves onto the origin we connected to.
  private rewriteSessionUrls(session: JMAPSession, serverUrl: string): JMAPSession {
    const serverOrigin = extractOrigin(serverUrl);
    const reportedOrigin = session.apiUrl ? extractOrigin(session.apiUrl) : null;
    const rewrite = (url: string | undefined): string | undefined =>
      rewriteSessionUrl(url, serverOrigin);
    const rewriteHosted = (url: string | undefined): string | undefined => {
      const origin = url ? extractOrigin(url) : null;
      const hostedElsewhere = !!origin && !!reportedOrigin && origin !== reportedOrigin && /^https:/i.test(origin);
      return hostedElsewhere ? url : rewrite(url);
    };
    return {
      ...session,
      apiUrl: rewrite(session.apiUrl) ?? session.apiUrl,
      downloadUrl: rewriteHosted(session.downloadUrl) ?? session.downloadUrl,
      uploadUrl: rewriteHosted(session.uploadUrl) ?? session.uploadUrl,
      eventSourceUrl: rewriteHosted(session.eventSourceUrl) ?? session.eventSourceUrl,
    };
  }

  // Reset in-memory state without touching persisted credentials (used on
  // account switch so the active account's stored creds remain available).
  reset(): void {
    this.sessionEpoch += 1;
    this.session = null;
    this.credentials = null;
    this._accountId = null;
    this.sessionCacheId = null;
    this.firstTouchGate.reset();
    this.rateLimits.clear();
  }

  async logout(): Promise<void> {
    const currentAccountId = this.credentials
      ? generateAccountId(this.credentials.username, this.credentials.serverUrl)
      : null;
    this.reset();
    await SecureStore.deleteItemAsync(LEGACY_CREDENTIALS_KEY);
    if (currentAccountId) {
      await SecureStore.deleteItemAsync(await storedCredentialsKey(currentAccountId));
      await AsyncStorage.removeItem(sessionCacheKey(currentAccountId)).catch(() => undefined);
    }
  }

  // ── Transport ─────────────────────────────────────────

  /**
   * `secureFetch` with a deadline on the response headers. The abort reason is
   * tracked separately so a caller-supplied signal (cancelled upload) can be
   * told apart from "we gave up".
   */
  private async timedFetch(
    url: string,
    init: RequestInit | undefined,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const external = init?.signal ?? undefined;
    if (controller && external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', () => controller.abort(), { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller?.abort();
    }, timeoutMs);
    try {
      return await secureFetch(url, { ...init, ...(controller ? { signal: controller.signal } : {}), timeoutMs });
    } catch (error) {
      if (timedOut) throw new RequestTimeoutError(timeoutMs);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Authenticated fetch shared by the API, session and blob paths: proactive
   * token refresh, deadline, one transient retry for idempotent requests,
   * reactive refresh on 401, rate-limit bookkeeping on 429. Returns the
   * response for the caller to interpret; throws `NetworkError` /
   * `RequestTimeoutError` / `RateLimitError`.
   *
   * `login` is the one `url` belongs to; without it, the one held now. Once
   * the client holds another login the request ends in SessionSupersededError.
   * An answer that is already there still reaches the caller, except a 401.
   */
  async authenticatedFetch(
    url: string,
    init?: RequestInit,
    opts?: { timeoutMs?: number; idempotent?: boolean; login?: RequestLogin | null },
  ): Promise<Response> {
    const login = opts?.login === undefined ? this.login : opts.login;
    this.assertLogin(login);
    if (this.isRateLimited(login)) {
      throw new RateLimitError(this.rateLimitRemainingMs(login));
    }
    const accountId = login ? generateAccountId(login.username, login.serverUrl) : null;
    let response: Response;
    try {
      response = await this.sendAuthenticated(url, login, init, opts);
    } catch (err) {
      // A request the caller cancelled says nothing about the server, nor
      // does a download that outran its own longer timeout.
      if (!init?.signal?.aborted) {
        if (err instanceof RefreshUnavailableError) this.notifyServerStatus(accountId, 'sign_in_failing');
        else if (err instanceof RateLimitError) this.notifyServerStatus(accountId, 'rate_limited');
        else if (err instanceof NetworkError) this.notifyServerStatus(accountId, 'unreachable');
        else if (err instanceof RequestTimeoutError && !opts?.timeoutMs) this.notifyServerStatus(accountId, 'unreachable');
      }
      throw err;
    }
    // A 401 left after the refresh is the sign-in refused, which the auth
    // failure path reports.
    if (response.status >= 500) this.notifyServerStatus(accountId, 'server_error');
    else if (response.status !== 401) this.notifyServerStatus(accountId, null);
    return response;
  }

  private async sendAuthenticated(
    url: string,
    login: RequestLogin | null,
    init?: RequestInit,
    opts?: { timeoutMs?: number; idempotent?: boolean },
  ): Promise<Response> {
    const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const idempotent = opts?.idempotent ?? true;

    await this.ensureFreshToken();
    // Called outside the try blocks: a login that is gone is not a dropped
    // connection to try again after.
    const withAuth = (): RequestInit => ({
      ...init,
      headers: { ...(init?.headers as Record<string, string> | undefined), Authorization: this.authHeaderFor(login) },
    });

    let response: Response;
    const sentAs = this.credentials;
    const first = withAuth();
    try {
      response = await this.timedFetch(url, first, timeoutMs);
    } catch (error) {
      if (error instanceof RequestTimeoutError) throw error;
      if (!idempotent || (error as Error)?.name === 'AbortError') {
        throw toNetworkError(error);
      }
      // Transient proxy/connection blip: one retry after a short pause.
      await new Promise((r) => setTimeout(r, TRANSIENT_RETRY_DELAY_MS));
      const again = withAuth();
      try {
        response = await this.timedFetch(url, again, timeoutMs);
      } catch (retryError) {
        if (retryError instanceof RequestTimeoutError) throw retryError;
        throw toNetworkError(retryError);
      }
    }

    if (response.status === 401 && (await this.forceRefreshToken(login))) {
      const renewed = withAuth();
      try {
        response = await this.timedFetch(url, renewed, timeoutMs);
      } catch (error) {
        if (error instanceof RequestTimeoutError) throw error;
        throw toNetworkError(error);
      }
    }

    if (response.status === 401) this.assertLogin(login);

    const otherwise = response.status === 401 && sentAs && !sentAs.accessToken ? inOtherEncoding(sentAs) : null;
    if (otherwise) {
      const headers = { ...first.headers, Authorization: basicAuthHeader(otherwise) };
      let answer: Response;
      try {
        answer = await this.timedFetch(url, { ...first, headers }, timeoutMs);
      } catch (error) {
        if (error instanceof RequestTimeoutError) throw error;
        throw toNetworkError(error);
      }
      if (answer.status === 401) {
        this.assertLogin(login);
      } else {
        response = answer;
        // Neither a rate limit nor a failing server says the sign-in was taken.
        if (answer.status !== 429 && answer.status < 500) this.keepEncoding(otherwise);
      }
    }

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'));
      this.setRateLimited(login, retryAfterMs);
      throw new RateLimitError(retryAfterMs);
    }

    return response;
  }

  /** Send the password as in `accepted` from now on, here and after the next start. */
  private keepEncoding(accepted: StoredCredentials): void {
    const { basicUtf8 } = accepted;
    const same = (creds: StoredCredentials | null) => !!creds && !creds.accessToken
      && creds.serverUrl === accepted.serverUrl && creds.username === accepted.username
      && creds.password === accepted.password;
    if (this.credentials && same(this.credentials)) this.credentials = { ...this.credentials, basicUtf8 };
    const id = generateAccountId(accepted.username, accepted.serverUrl);
    void this.getStoredCredentials(id)
      // A sign-in under way stores its own.
      .then((stored) => (stored && same(stored) ? this.setStoredCredentials(id, { ...stored, basicUtf8 }) : undefined))
      .catch(() => undefined);
  }

  // ── Session Discovery ─────────────────────────────────

  private async fetchSession(baseUrl: string): Promise<JMAPSession> {
    const login = this.login;
    // Stalwart's discovery endpoint /.well-known/jmap 307-redirects to
    // /jmap/session. On iOS, NSURLSession drops the Authorization header when
    // it auto-follows that redirect, so the app receives an unauthenticated,
    // empty-accounts session. Request the session endpoint directly so the
    // header stays attached; fall back to the standard well-known path for
    // servers that don't serve /jmap/session (#39).
    const primary = `${baseUrl}/jmap/session`;
    const fallback = `${baseUrl}/.well-known/jmap`;
    let requested = primary;
    // The session GET counts against maxConcurrentRequests like an API call:
    // in the burst of a launch Stalwart refuses it with the same 400 limit
    // error, before doing anything, so it is replayed the way postRequest
    // replays a refused POST (#172). Any other answer is returned as it came.
    const getSessionDoc = async (url: string): Promise<Response> => {
      for (let attempt = 0; ; attempt++) {
        const r = await this.requestSlots.run(() =>
          this.authenticatedFetch(url, { headers: { Accept: 'application/json' } }, { login }));
        if (r.status !== 400 || attempt >= CONCURRENT_REQUEST_RETRY_DELAYS_MS.length) return r;
        // Only the status of another 400 is read below, so its body may be spent here.
        if (!isConcurrentRequestRefusal(r.status, await readBodyText(r))) return r;
        await concurrentRequestBackOff(attempt);
      }
    };
    const fetchSessionDoc = async () => {
      const r = await getSessionDoc(primary);
      if (r.status !== 404) return r;
      requested = fallback;
      return getSessionDoc(fallback);
    };
    let response = await fetchSessionDoc();

    const statusAccountId = login ? generateAccountId(login.username, login.serverUrl) : null;
    try {
      // A redirect the platform followed may have dropped the Authorization
      // header (iOS NSURLSession does; OkHttp does for another scheme, host or
      // port). The server then answers 401, or - Stalwart - 200 with an empty
      // session, although the credentials are fine. RN's fetch never sets
      // `response.redirected`, so also compare the final URL with the one
      // requested, and refetch it with the header (webmail #892).
      const finalUrl = canonicalUrl((response as { url?: string }).url || requested);
      const redirected =
        Boolean((response as { redirected?: boolean }).redirected) || finalUrl !== canonicalUrl(requested);
      let refetched = false;
      const refetchRedirected = async (): Promise<Response> => {
        // Credentials only follow a redirect within the same host (or its
        // https upgrade), the rule secureFetch applies. Anything else fails as
        // a discovery error, not an auth one, so a stored account survives it.
        if (!mayFollowRedirect(canonicalUrl(requested), finalUrl)) {
          throw new Error(`Session discovery failed: redirected to ${finalUrl}`);
        }
        refetched = true;
        return getSessionDoc(finalUrl);
      };
      if (redirected && response.status === 401) {
        response = await refetchRedirected();
      }

      if (response.status === 401) {
        throw new AuthenticationError('Invalid credentials');
      }
      if (response.status === 402) {
        // Stalwart answers 402 with a problem+json whose title names the
        // missing factor ("TOTP code required" / "MFA code required").
        let title = '';
        try {
          const body = (await response.json()) as { title?: string; detail?: string };
          title = `${body?.title ?? ''} ${body?.detail ?? ''}`.toLowerCase();
        } catch {
          // fall through - treat any 402 as an MFA challenge
        }
        if (!title || namesSecondFactor(title)) {
          throw new TotpRequiredError();
        }
      }
      if (!response.ok) {
        throw new Error(`Session discovery failed: ${response.status} ${response.statusText}`);
      }

      let session = await readSessionDocument(response);

      // Stalwart 307-redirects /.well-known/jmap to /jmap/session and answers
      // the header-less redirected request with a 200 empty session.
      const redirectedEmpty =
        redirected &&
        !refetched &&
        (!session?.accounts || Object.keys(session.accounts).length === 0) &&
        !session?.username;
      if (redirectedEmpty) {
        response = await refetchRedirected();
        if (response.status === 401) throw new AuthenticationError('Invalid credentials');
        if (!response.ok) {
          throw new Error(`Session discovery failed: ${response.status} ${response.statusText}`);
        }
        session = await readSessionDocument(response);
      }

      if (!fetchSessionDescribes(session)) {
        throw new Error('Session discovery failed: response is not a JMAP session');
      }
      // Stalwart answers 200 with an empty session (no accounts) for missing or
      // invalid credentials rather than a 401. Surface that as an auth failure
      // so the user sees "Invalid credentials" instead of "No account found".
      const hasAccount =
        Object.keys(session.primaryAccounts ?? {}).length > 0 ||
        Object.keys(session.accounts ?? {}).length > 0;
      if (!hasAccount) {
        throw new AuthenticationError('Invalid credentials');
      }
      return session;
    } catch (err) {
      // A 200 HTML sign-in page or invalid session payload cleared serverStatus
      // inside authenticatedFetch; restore unreachable so the banner appears (#172).
      if (
        !(err instanceof AuthenticationError)
        && !(err instanceof TotpRequiredError)
        && !(err instanceof SessionSupersededError)
      ) {
        this.notifyServerStatus(statusAccountId, 'unreachable');
      }
      throw err;
    }
  }

  private resolveAccountId(session: JMAPSession): string {
    // Try mail account first, then any personal account
    const mailAccountId = session.primaryAccounts?.[CAPABILITIES.MAIL];
    if (mailAccountId) return mailAccountId;

    const coreAccountId = session.primaryAccounts?.[CAPABILITIES.CORE];
    if (coreAccountId) return coreAccountId;

    // Fall back to first account
    const accountIds = Object.keys(session.accounts ?? {});
    if (accountIds.length > 0) return accountIds[0];

    throw new Error('No account found in JMAP session');
  }

  /**
   * Re-read the session document (capabilities, shared accounts,
   * eventSourceUrl) without disturbing credentials. Used by the keep-alive
   * and after a basic-auth 401 that may just be a stale session.
   */
  async refreshSession(): Promise<JMAPSession> {
    if (!this.credentials) throw new Error('No credentials');
    const epoch = this.sessionEpoch;
    const baseUrl = this.credentials.serverUrl;
    const fetched = await this.fetchSession(baseUrl);
    this.assertCurrentSession(epoch);
    const session = this.rewriteSessionUrls(fetched, baseUrl);
    this.session = session;
    this._accountId = this.resolveAccountId(session);
    this.rememberSession();
    return session;
  }

  /**
   * Cheap liveness probe (`Core/echo`). Resolves true when the server answered,
   * false on transport failure. Used by the foreground keep-alive.
   */
  async ping(): Promise<boolean> {
    if (!this.session) return false;
    try {
      await this.request([['Core/echo', { ping: Date.now() }, 'ping']], [CAPABILITIES.CORE]);
      return true;
    } catch (err) {
      if (err instanceof AuthenticationError) throw err;
      return false;
    }
  }

  // ── API Request ───────────────────────────────────────

  async request(
    methodCalls: JMAPMethodCall[],
    using?: string[],
    opts?: { priority?: RequestPriority },
  ): Promise<JMAPResponseBody> {
    if (!this.session) throw new Error('Not connected');
    // Log the states our own mail writes move between, so the mail store can
    // recognise their push echo (see api/own-writes).
    const settled = beginOwnWrite(methodCalls);
    try {
      const response = await this.postRequest(methodCalls, using, opts?.priority ?? 'normal');
      recordOwnEmailWrites(this.serverUrl ?? '', methodCalls, response.methodResponses);
      return response;
    } finally {
      settled();
    }
  }

  private async postRequest(
    methodCalls: JMAPMethodCall[],
    using?: string[],
    priority: RequestPriority = 'normal',
  ): Promise<JMAPResponseBody> {
    if (!this.session) throw new Error('Not connected');

    const body: JMAPRequestBody = {
      using: using ?? [CAPABILITIES.CORE, CAPABILITIES.MAIL],
      methodCalls,
    };
    const serialized = JSON.stringify(body);
    const apiUrl = this.session.apiUrl;
    const login = this.login;
    const idempotent = !hasNonIdempotentMethod(methodCalls);

    for (let attempt = 0; ; attempt++) {
      // The slot is taken inside the gate: a request the gate holds back
      // must not hold one while the request it waits for needs one. It is
      // kept until the answer is read, as the server works until then.
      const { response, responseText } = await this.firstTouchGate.run(methodCalls, () =>
        this.requestSlots.run(async () => {
          const r = await this.authenticatedFetch(
            apiUrl,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: serialized,
            },
            { idempotent, login },
          );
          return { response: r, responseText: r.status === 401 ? '' : await readBodyText(r) };
        }, priority),
      );

      if (response.status === 401 || refusesWithoutCode(response.status, responseText)) {
        this.assertLogin(login);
        const err = new AuthenticationError('Session expired');
        this.notifyAuthFailure(err);
        throw err;
      }

      if (!response.ok) {
        // Stalwart caps parallel API requests per user (maxConcurrentRequests,
        // default 4). One push event fans out into several refreshes at once,
        // so the ceiling is reached in ordinary use. The refusal comes before
        // any method runs, so back off briefly and replay (#780).
        if (
          attempt < CONCURRENT_REQUEST_RETRY_DELAYS_MS.length &&
          isConcurrentRequestRefusal(response.status, responseText)
        ) {
          await concurrentRequestBackOff(attempt);
          continue;
        }
        const detail = responseText ? ` - ${responseText.substring(0, 200)}` : '';
        throw new Error(`JMAP request failed: ${response.status}${detail}`);
      }

      try {
        return JSON.parse(responseText) as JMAPResponseBody;
      } catch {
        throw new Error('Invalid JSON response from server');
      }
    }
  }

  // ── Capability Check ──────────────────────────────────

  hasCapability(urn: string): boolean {
    return Boolean(this.session?.capabilities?.[urn]);
  }

  /**
   * True when `urn` is advertised for the account (RFC 8620 §2
   * `accountCapabilities`) or, as a fallback, at session level. Stalwart puts
   * its extension capabilities (`urn:stalwart:jmap`, filenode, …) only under
   * the account, so a session-level check alone is wrong for those.
   */
  hasAccountCapability(urn: string, accountId?: string): boolean {
    const id = accountId ?? this._accountId;
    if (!id) return this.hasCapability(urn);
    const account = this.session?.accounts?.[id];
    if (account?.accountCapabilities && urn in account.accountCapabilities) return true;
    return this.hasCapability(urn);
  }

  /**
   * The value of a capability for an account (RFC 8620 §2
   * `accountCapabilities`), falling back to the session-level object. RFC
   * 8621 puts the mail and submission limits (`maxSizeAttachmentsPerEmail`,
   * `maxDelayedSend`, `submissionExtensions`) under the account; Stalwart
   * advertises an empty `{}` for them at session level.
   */
  getAccountCapability(urn: string, accountId?: string): unknown {
    const id = accountId ?? this._accountId;
    const accountCaps = id ? this.session?.accounts?.[id]?.accountCapabilities : undefined;
    if (accountCaps && urn in accountCaps) return accountCaps[urn];
    return this.session?.capabilities?.[urn];
  }

  private get coreCapability():
    | { maxObjectsInGet?: number; maxObjectsInSet?: number; maxCallsInRequest?: number; maxSizeUpload?: number; maxSizeRequest?: number; maxConcurrentRequests?: number }
    | undefined {
    return this.session?.capabilities?.[CAPABILITIES.CORE] as
      | { maxObjectsInGet?: number; maxObjectsInSet?: number; maxCallsInRequest?: number; maxSizeUpload?: number; maxSizeRequest?: number; maxConcurrentRequests?: number }
      | undefined;
  }

  getMaxObjectsInGet(): number {
    return this.coreCapability?.maxObjectsInGet || 500;
  }

  getMaxObjectsInSet(): number {
    return this.coreCapability?.maxObjectsInSet || 500;
  }

  getMaxCallsInRequest(): number {
    return this.coreCapability?.maxCallsInRequest || 16;
  }

  /** Server-advertised upload ceiling in bytes (0 = unknown / unlimited). */
  getMaxSizeUpload(): number {
    const max = this.coreCapability?.maxSizeUpload;
    return typeof max === 'number' && max > 0 ? max : 0;
  }

  /** Per-message attachment total ceiling in bytes (0 = unknown). */
  getMaxSizeAttachmentsPerEmail(accountId?: string): number {
    const mail = this.getAccountCapability(CAPABILITIES.MAIL, accountId) as
      | { maxSizeAttachmentsPerEmail?: number }
      | undefined;
    const max = mail?.maxSizeAttachmentsPerEmail;
    return typeof max === 'number' && max > 0 ? max : 0;
  }

  // ── Shared / group accounts ───────────────────────────
  // A JMAP session lists every account the credentials can reach: the user's
  // own, plus any shared/group accounts (Stalwart "group accounts") they are a
  // member of. Non-personal accounts are the shared mailboxes.

  /**
   * Mail-capable accounts other than the primary one. Stalwart doesn't always
   * populate `accountCapabilities` on shared accounts, so an account counts as
   * mail-capable when it advertises the mail capability OR is non-personal —
   * the same rule the webmail's getSharedAccounts() applies.
   */
  getSharedMailAccounts(): { id: string; name: string }[] {
    if (!this.session || !this._accountId) return [];
    const primaryId = this._accountId;
    const out: { id: string; name: string }[] = [];
    for (const [id, info] of Object.entries(this.session.accounts ?? {})) {
      if (id === primaryId) continue;
      const advertisesMail = info.accountCapabilities
        ? CAPABILITIES.MAIL in info.accountCapabilities
        : false;
      if (!advertisesMail && info.isPersonal) continue;
      out.push({ id, name: info.name || id });
    }
    return out;
  }

  getAccountName(accountId: string): string | undefined {
    return this.session?.accounts?.[accountId]?.name;
  }

  /**
   * Primary account for a capability (RFC 8620 `primaryAccounts`), falling
   * back to the mail primary. Contacts/calendars can live in a different
   * account than mail on some servers.
   */
  getPrimaryAccountId(capability: string): string {
    const id = this.session?.primaryAccounts?.[capability];
    return id || this.accountId;
  }

  // ── Scheduled send (FUTURERELEASE) ────────────────────
  // The JMAP submission capability advertises `maxDelayedSend` (max hold in
  // seconds) and a `submissionExtensions` map; FUTURERELEASE support is what
  // lets us defer delivery via the SMTP HOLDFOR parameter. Both are account
  // capabilities (RFC 8621 §1.3.2) - Stalwart only advertises them in
  // `accountCapabilities`, so a session-level read found nothing and turned
  // scheduled send, the undo-send delay and the Scheduled view off (#57).
  // Mirrors the webmail implementation so behaviour stays in sync.

  /**
   * The account whose submission capability applies to a send from
   * `accountId` (default: the primary). An account that doesn't advertise
   * submission itself falls back to the session's primary submission account.
   */
  private submissionAccountId(accountId?: string): string | undefined {
    const id = accountId ?? this._accountId ?? undefined;
    if (id && this.session?.accounts?.[id]?.accountCapabilities?.[CAPABILITIES.SUBMISSION]) return id;
    return this.session?.primaryAccounts?.[CAPABILITIES.SUBMISSION] || id;
  }

  /**
   * Every account whose scheduled sends this session can see: the primary
   * submission account plus each shared/group account that advertises
   * submission itself. A send from a shared identity is held in that
   * account, so a lookup in the primary one alone never found it (webmail
   * #874).
   */
  getSubmissionAccountIds(): string[] {
    const ids: string[] = [];
    const primary = this.submissionAccountId();
    if (primary) ids.push(primary);
    for (const [id, account] of Object.entries(this.session?.accounts ?? {})) {
      if (!ids.includes(id) && account?.accountCapabilities?.[CAPABILITIES.SUBMISSION]) ids.push(id);
    }
    return ids;
  }

  private submissionCapability(accountId?: string):
    | { maxDelayedSend?: number; submissionExtensions?: unknown }
    | undefined {
    return this.getAccountCapability(CAPABILITIES.SUBMISSION, this.submissionAccountId(accountId)) as
      | { maxDelayedSend?: number; submissionExtensions?: unknown }
      | undefined;
  }

  /**
   * The longest hold (seconds) a send from `accountId` may ask for. On
   * Stalwart the advertised 30 days counts as the 7 its MTA accepts, and a
   * limit learned from a rejection wins over both (webmail parity).
   */
  getMaxDelayedSend(accountId?: string): number {
    const max = this.submissionCapability(accountId)?.maxDelayedSend;
    if (typeof max !== 'number' || max <= 0) return 0;
    const learned = this.serverUrl ? this.learnedHoldLimits.get(this.serverUrl) : undefined;
    if (learned !== undefined) return Math.min(max, learned);
    if (
      max === STALWART_ADVERTISED_MAX_DELAYED_SEND &&
      this.hasAccountCapability('urn:stalwart:jmap', this.submissionAccountId(accountId))
    ) {
      return STALWART_DEFAULT_MAX_HOLD;
    }
    return max;
  }

  /**
   * The latest time a send from `accountId` can be held until, or undefined
   * when it can't be held. Caps the "Pick date & time" pickers.
   */
  latestHoldDate(accountId?: string, now = Date.now()): Date | undefined {
    if (!this.hasDelayedSend(accountId)) return undefined;
    return new Date(now + this.getMaxDelayedSend(accountId) * 1000);
  }

  /**
   * Remember the hold limit a rejected submission named, so the pickers only
   * offer times the server accepts for the rest of the session.
   */
  learnHoldLimit(seconds: number): void {
    if (this.serverUrl && seconds > 0) this.learnedHoldLimits.set(this.serverUrl, seconds);
  }

  /**
   * The HOLDFOR for the undo-send delay: none when the account can't hold
   * mail, and never longer than the server allows.
   */
  undoSendHold(delaySeconds: number, accountId?: string): number | undefined {
    if (delaySeconds <= 0 || !this.hasDelayedSend(accountId)) return undefined;
    return Math.min(delaySeconds, this.getMaxDelayedSend(accountId));
  }

  hasDelayedSend(accountId?: string): boolean {
    const cap = this.submissionCapability(accountId);
    if (!cap) return false;
    const ext = cap.submissionExtensions;
    // submissionExtensions is a map of extension name → params. FUTURERELEASE
    // (RFC 4865) is the SMTP extension that backs deferred delivery.
    const hasFutureRelease =
      !!ext &&
      typeof ext === 'object' &&
      Object.keys(ext as Record<string, unknown>).some(
        (k) => k.toUpperCase() === 'FUTURERELEASE',
      );
    return hasFutureRelease && this.getMaxDelayedSend(accountId) > 0;
  }

  // ── Stored credentials (per-account) ──────────────────
  // Exposed so the unified-inbox aggregator can read another account's
  // credentials without disturbing this client's live session, and persist a
  // refreshed OAuth token back to secure storage.

  async getStoredCredentials(accountId: string): Promise<StoredCredentials | null> {
    const { stored } = await findStoredSignIn(accountId);
    if (!stored) return null;
    try {
      return JSON.parse(stored) as StoredCredentials;
    } catch {
      return null;
    }
  }

  async setStoredCredentials(accountId: string, creds: StoredCredentials): Promise<void> {
    await writeCredentials(accountId, creds);
  }

  // ── Blob Download ─────────────────────────────────────

  // Expand the RFC 6570 level-1 template the JMAP server advertises.
  // `accountId` targets a shared/group account, whose blobs aren't reachable
  // through the user's own account id.
  getBlobDownloadUrl(blobId: string, name?: string, type?: string, accountId?: string): string {
    if (!this.session?.downloadUrl) {
      throw new Error('Download URL not available - not connected');
    }
    return this.session.downloadUrl
      .replace('{accountId}', encodeURIComponent(accountId ?? this.accountId))
      .replace('{blobId}', encodeURIComponent(blobId))
      .replace('{name}', encodeURIComponent(downloadNameSegment(name)))
      .replace('{type}', encodeURIComponent(type || 'application/octet-stream'));
  }

  async fetchBlobArrayBuffer(
    blobId: string,
    name?: string,
    type?: string,
    accountId?: string,
  ): Promise<ArrayBuffer> {
    const url = this.getBlobDownloadUrl(blobId, name, type, accountId);
    const response = await this.authenticatedFetch(url, undefined, {
      timeoutMs: BLOB_TIMEOUT_MS,
    });
    if (response.status === 401) {
      const err = new AuthenticationError('Session expired');
      this.notifyAuthFailure(err);
      throw err;
    }
    if (!response.ok) throw new Error(`Failed to fetch blob: ${response.status}`);
    return response.arrayBuffer();
  }
}

export interface ClientSnapshot {
  session: JMAPSession | null;
  credentials: StoredCredentials | null;
  accountId: string | null;
  /** The local account id the session's saved document is kept under. */
  sessionCacheId?: string | null;
}

// ── Second factor ────────────────────────────────────────

function namesSecondFactor(title: string): boolean {
  return /totp|mfa|factor/i.test(title);
}

/**
 * Stalwart's answer to a password without its code, 402 "MFA code required":
 * the account got two-factor sign-in after this session began, here or
 * elsewhere. Only a new sign-in, which asks for the code, helps.
 */
function refusesWithoutCode(status: number, body: string): boolean {
  if (status !== 402) return false;
  try {
    const { title, detail } = JSON.parse(body) as { title?: string; detail?: string };
    return namesSecondFactor(`${title ?? ''} ${detail ?? ''}`);
  } catch {
    return false;
  }
}

// ── URL helpers ──────────────────────────────────────────

export function extractOrigin(url: string): string | null {
  const m = url.match(/^(https?:\/\/[^/?#]+)/i);
  return m ? m[1] : null;
}

/**
 * Rebase a session URL onto the origin the client connected with. Relative
 * URLs (`/jmap/`) get the origin prefixed; absolute ones have their origin
 * swapped. Pure string work so `{accountId}`/`{blobId}` templates survive.
 */
export function rewriteSessionUrl(
  url: string | undefined,
  serverOrigin: string | null,
): string | undefined {
  if (!url || !serverOrigin) return url;
  const origin = extractOrigin(url);
  if (!origin) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url; // non-http scheme: leave it
    return serverOrigin + (url.startsWith('/') ? url : '/' + url);
  }
  if (origin === serverOrigin) return url;
  return serverOrigin + url.slice(origin.length);
}

/**
 * The session document of a 200. A body that isn't JSON is a sign-in page or
 * proxy in front of the server (a VPN-only server reached without the VPN),
 * which is a connection problem, not "JSON Parse error".
 */
async function readSessionDocument(response: Response): Promise<JMAPSession> {
  try {
    return (await response.json()) as JMAPSession;
  } catch {
    throw new NetworkError(
      'Session discovery failed: the server answered with something other than JMAP, such as a sign-in page of a proxy or VPN',
    );
  }
}

async function readBodyText(response: Response): Promise<string> {
  try {
    if (typeof response.text === 'function') return await response.text();
    if (typeof response.json === 'function') return JSON.stringify(await response.json());
  } catch {
    // fall through
  }
  return '';
}

function toNetworkError(error: unknown): NetworkError {
  if (error instanceof NetworkError) return error;
  return new NetworkError(
    error instanceof Error && error.message ? error.message : 'Network request failed',
  );
}

// ── Error Classes ─────────────────────────────────────────

export class AuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthenticationError';
  }
}

// The server refused a pasted access token (wrong, expired or revoked).
export class InvalidTokenError extends Error {
  constructor() {
    super('Invalid access token');
    this.name = 'InvalidTokenError';
  }
}

// The server wants a second factor before it will hand out a session.
export class TotpRequiredError extends AuthenticationError {
  constructor() {
    super('TOTP_REQUIRED');
    this.name = 'TotpRequiredError';
  }
}

// A load or sign-in whose session arrived after a newer account change took
// the client over (see JMAPClient.assertCurrentSession). Its session was not
// installed; the caller leaves the client and the stores to the newer change.
// Also a request whose login the client no longer holds (see authHeaderFor).
// The server took nothing from it, so lib/network-error counts it like a lost
// connection and what it was to change waits for its own login.
export class SessionSupersededError extends Error {
  constructor() {
    super('Another account was opened before this one finished loading');
    this.name = 'SessionSupersededError';
  }
}

// Server unreachable / transient transport failure. Callers should keep
// stored credentials and surface an offline state rather than logging out.
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

/**
 * The access token has run out and the token endpoint did not renew it (429,
 * 5xx, no answer, or a wait after one of those). A `NetworkError`, so callers
 * keep the account; the server status banner tells it apart.
 */
export class RefreshUnavailableError extends NetworkError {
  // Keeps the name 'NetworkError': several callers match on the name.
}

/** Why requests to the active account's server are failing (#167). */
export type ServerProblem = 'unreachable' | 'server_error' | 'rate_limited' | 'sign_in_failing';

// No response headers within the deadline. The request may have reached the
// server (a send may have gone out), so callers must not blindly retry.
export class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'RequestTimeoutError';
  }
}

export class RateLimitError extends Error {
  retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('Rate limited by server');
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

// Singleton instance
export const jmapClient = new JMAPClient();
