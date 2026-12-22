// Direct OAuth 2.0 / OIDC authorization-code + PKCE login against the mail
// server's own authorization server (Stalwart's built-in OAuth, Keycloak,
// Authentik…), for deployments where no Bulwark webmail lives at the JMAP
// origin and the browser hand-off therefore has nothing to open.
//
// Mirrors the webmail's client-side PKCE flow (`lib/oauth/discovery.ts`,
// `lib/oauth/pkce.ts`, login page `handleOAuthLogin`): discover the metadata
// document, open the authorization endpoint in the system browser with a
// S256 challenge, receive the code on `bulwarkmobile://auth/callback`, and
// exchange it at the token endpoint. The resulting bundle is the same shape
// the hand-off produces, so `connectWithOAuth` and the refresh path apply.

import * as WebBrowser from 'expo-web-browser';
import { fetchWithoutForeignRedirect, followedOnlyAllowedRedirects, mayFollowRedirect, secureFetch } from './client-cert';
import { HANDOFF_REDIRECT_URI, HandoffError, HandoffCancelledError, isLoopbackHttp, providerErrorLine, type OAuthTokens } from './oauth';
import {
  forgetLoginClient,
  generateCodeChallenge,
  generateCodeVerifier,
  resolveLoginClient,
  STALWART_ACCOUNT_SCOPES,
  DEFAULT_CLIENT_ID,
  MOBILE_CLIENT_ID,
  REGISTERED_LOGOUT_REDIRECT_URI,
  REGISTERED_REDIRECT_URI,
  type LoginClient,
} from './totp-login';
import { randomHex } from './random';
import { NetworkError } from '../api/jmap-client';

export interface OAuthMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  end_session_endpoint?: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  prompt_values_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
}

function withoutTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * RFC 9207: whether a callback's `iss` matches the issuer the sign-in was sent
 * to. Another issuer is refused, and a missing one is refused when `required`
 * (the provider advertised `authorization_response_iss_parameter_supported`).
 */
export function callbackIssuerAccepted(iss: unknown, expected: unknown, required: boolean): boolean {
  if (iss === undefined || iss === null || iss === '') return !required;
  if (typeof iss !== 'string') return false;
  if (typeof expected !== 'string' || !expected) return false;
  return withoutTrailingSlashes(iss) === withoutTrailingSlashes(expected);
}

function sameIssuer(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && withoutTrailingSlashes(a) === withoutTrailingSlashes(b);
}

const DISCOVERY_TIMEOUT_MS = 8_000;

function withTimeout(ms: number): { signal?: AbortSignal; done: () => void } {
  if (typeof AbortController === 'undefined') return { done: () => undefined };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

function hostName(url: string): string {
  return (/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url)?.[1] ?? '').toLowerCase().replace(/:\d+$/, '');
}

function sameHost(a: string, b: string): boolean {
  const ha = hostName(a);
  const hb = hostName(b);
  return !!ha && !!hb && (ha === hb || ha.endsWith(`.${hb}`) || hb.endsWith(`.${ha}`));
}

/**
 * RFC 8414 / OIDC discovery on the mail server origin. Returns null when the
 * server advertises no authorization server (plain Stalwart without OAuth,
 * or a non-Stalwart JMAP server). The document decides where registration,
 * the sign-in page and the code exchange go, so one reached through a
 * redirect to another host doesn't count.
 */
export async function discoverOAuthMetadata(serverUrl: string): Promise<OAuthMetadata | null> {
  const base = serverUrl.replace(/\/+$/, '');
  const urls = [
    `${base}/.well-known/oauth-authorization-server`,
    `${base}/.well-known/openid-configuration`,
  ];
  for (const url of urls) {
    const t = withTimeout(DISCOVERY_TIMEOUT_MS);
    try {
      const res = await fetchWithoutForeignRedirect(url, { headers: { Accept: 'application/json' }, signal: t.signal });
      if (!res.ok) continue;
      // Where no fetch could be told not to follow (see client-cert), the
      // answer's url says whether it came from elsewhere.
      if (res.url && !followedOnlyAllowedRedirects(res) && !mayFollowRedirect(url, res.url)) continue;
      const data = (await res.json()) as Partial<OAuthMetadata>;
      if (
        typeof data.authorization_endpoint === 'string' &&
        typeof data.token_endpoint === 'string' &&
        /^https?:\/\//i.test(data.authorization_endpoint) &&
        /^https?:\/\//i.test(data.token_endpoint)
      ) {
        return data as OAuthMetadata;
      }
    } catch {
      // try the next document
    } finally {
      t.done();
    }
  }
  return null;
}

function originOf(url: string): string | null {
  return /^(https?:\/\/[^/?#]+)/i.exec(url)?.[1] ?? null;
}

/**
 * The identity provider that signs `address` in, when it is not the mail
 * server itself (#195). Stalwart answers `GET /api/discover/<address>` with
 * the metadata of whoever signs that address in: itself, or the external
 * provider of an OpenID Connect directory, which Stalwart only accepts tokens
 * from and does not broker a sign-in to. Lite and Stalwart's WebUI ask the
 * same (webmail lib/auth/lite-oauth.ts).
 *
 * Returns null when the server has no such endpoint (not Stalwart), the
 * answer is unusable, or the provider is the server itself: the server's own
 * metadata then covers the sign-in. Stalwart names its own endpoints
 * relative, with the address it is configured with, or with one only its own
 * metadata document confirms (behind a reverse proxy). An external provider's
 * endpoints must be https: the code and verifier go there. The server decides
 * where the user types their password, so it is only asked over https too.
 */
export async function discoverExternalProvider(serverUrl: string, address: string): Promise<OAuthMetadata | null> {
  const origin = originOf(serverUrl);
  const account = address.trim();
  if (!origin || !account) return null;
  if (!/^https:\/\//i.test(origin) && !isLoopbackHttp(origin)) return null;
  const url = `${origin}/api/discover/${encodeURIComponent(account)}`;
  const t = withTimeout(DISCOVERY_TIMEOUT_MS);
  let doc: Partial<Record<keyof OAuthMetadata, unknown>>;
  try {
    const res = await fetchWithoutForeignRedirect(url, { headers: { Accept: 'application/json' }, signal: t.signal });
    if (!res.ok) return null;
    if (res.url && !followedOnlyAllowedRedirects(res) && !mayFollowRedirect(url, res.url)) return null;
    const data = (await res.json()) as unknown;
    if (!data || typeof data !== 'object') return null;
    doc = data as typeof doc;
  } catch {
    return null;
  } finally {
    t.done();
  }

  const { authorization_endpoint: authorization, token_endpoint: token } = doc;
  if (typeof authorization !== 'string' || typeof token !== 'string') return null;
  if (!/^https?:\/\//i.test(authorization)) return null; // relative: the server itself
  // The exact host: `auth.example.com` is not the server `example.com`.
  if (hostName(authorization) === hostName(origin)) return null;
  if (!/^https:\/\//i.test(authorization) || !/^https:\/\//i.test(token)) return null;
  const own = await discoverOAuthMetadata(origin);
  if (own?.authorization_endpoint === authorization) return null;

  const optional = (value: unknown): string | undefined =>
    typeof value === 'string' && /^https:\/\//i.test(value) ? value : undefined;
  const scopes = Array.isArray(doc.scopes_supported)
    ? doc.scopes_supported.filter((s): s is string => typeof s === 'string')
    : undefined;
  const prompts = Array.isArray(doc.prompt_values_supported)
    ? doc.prompt_values_supported.filter((s): s is string => typeof s === 'string')
    : undefined;
  return {
    ...(typeof doc.issuer === 'string' && doc.issuer ? { issuer: doc.issuer } : {}),
    authorization_endpoint: authorization,
    token_endpoint: token,
    ...(optional(doc.revocation_endpoint) ? { revocation_endpoint: optional(doc.revocation_endpoint) } : {}),
    ...(optional(doc.end_session_endpoint) ? { end_session_endpoint: optional(doc.end_session_endpoint) } : {}),
    ...(scopes ? { scopes_supported: scopes } : {}),
    ...(prompts ? { prompt_values_supported: prompts } : {}),
    // Without it, a callback that lacks the promised `iss` would pass (RFC 9207).
    ...(doc.authorization_response_iss_parameter_supported === true
      ? { authorization_response_iss_parameter_supported: true }
      : {}),
  };
}

const HTML_ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

function decodeAttribute(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return HTML_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** The `content` of `<meta name="oauth-client-id">` in an HTML page, or null. */
export function parseOAuthClientIdMeta(html: string): string | null {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\bname\s*=\s*(["'])oauth-client-id\1/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const value = decodeAttribute(content?.[1] ?? content?.[2] ?? '').trim();
    return value || null;
  }
  return null;
}

/**
 * The client id a Bulwark Lite served by Stalwart signs in with (#195).
 * Stalwart writes the Application's client id into Lite's page as
 * `<meta name="oauth-client-id">` and answers every path under the mount with
 * that page. The external provider already knows this client and Stalwart
 * already accepts its tokens; the admin only adds the app's redirect URI to
 * it. Null when the page is not Lite's, names no client, or came from
 * another host.
 */
export async function readWebmailClientId(webmailUrl: string): Promise<string | null> {
  const url = `${webmailUrl.replace(/\/+$/, '')}/`;
  if (!/^https?:\/\//i.test(url)) return null;
  const t = withTimeout(DISCOVERY_TIMEOUT_MS);
  try {
    const res = await fetchWithoutForeignRedirect(url, { headers: { Accept: 'text/html' }, signal: t.signal });
    if (!res.ok) return null;
    if (res.url && !followedOnlyAllowedRedirects(res) && !mayFollowRedirect(url, res.url)) return null;
    if (!/html/i.test(res.headers.get('content-type') ?? '')) return null;
    return parseOAuthClientIdMeta(await res.text());
  } catch {
    return null;
  } finally {
    t.done();
  }
}

// Where Bulwark Lite is usually mounted, tried at the server's origin when the
// address the app has is not Lite's own (#195): with only an email address,
// server discovery finds the origin and not Lite's mount.
const WEBMAIL_PATHS = ['/webmail', '/mail'];

/**
 * The client id from Lite's page at `webmailUrl`, else at the usual mounts
 * at its origin. The first one that names a client wins, in that order.
 */
export async function findWebmailClientId(webmailUrl: string): Promise<string | null> {
  const given = webmailUrl.replace(/\/+$/, '');
  const origin = originOf(given);
  const urls = [given, ...(origin ? WEBMAIL_PATHS.map((path) => `${origin}${path}`) : [])];
  const unique = urls.filter((url, i) => urls.indexOf(url) === i);
  const found = await Promise.all(unique.map(readWebmailClientId));
  return found.find((id) => id !== null) ?? null;
}

/**
 * Is a Bulwark webmail serving the given origin? The hand-off opens
 * `${origin}/login?mobile_redirect_uri=…`, which only works when it is.
 */
export async function probeWebmail(serverUrl: string): Promise<boolean> {
  const base = serverUrl.replace(/\/+$/, '');
  const t = withTimeout(DISCOVERY_TIMEOUT_MS);
  try {
    const res = await secureFetch(`${base}/api/config`, { headers: { Accept: 'application/json' }, signal: t.signal });
    if (!res.ok) return false;
    const type = res.headers.get('content-type') ?? '';
    if (!/json/i.test(type)) return false;
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return !!data && typeof data === 'object';
  } catch {
    return false;
  } finally {
    t.done();
  }
}

function parseCallbackParams(url: string): URLSearchParams {
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  const query = q >= 0 ? url.slice(q + 1, h > q ? h : undefined) : '';
  const params = new URLSearchParams(query);
  if (h >= 0) {
    for (const [k, v] of new URLSearchParams(url.slice(h + 1))) {
      if (!params.has(k)) params.set(k, v);
    }
  }
  return params;
}

// Adding an account must not quietly reuse the identity provider's session
// of the account that is already signed in (webmail 5771a213). Ask for the
// account picker, or for a fresh login where the server says it has no
// picker (Keycloak advertises only none/login/consent).
function addAccountPrompt(metadata: OAuthMetadata): string {
  const supported = metadata.prompt_values_supported;
  if (supported?.length && !supported.includes('select_account') && supported.includes('login')) return 'login';
  return 'select_account';
}

const DATA_SCOPE_PREFIX = 'urn:ietf:params:oauth:scope:';

/**
 * Scopes to ask for (webmail lib/oauth/scopes.ts). A provider that
 * advertises OAuth data scopes is Stalwart: 1.0 gives a client it doesn't
 * treat as first-party only what these name, and refuses a scope it doesn't
 * list (`email`, `profile`) with `invalid_scope`. For such a provider the
 * scopes it doesn't list are dropped and every data scope it lists is added,
 * with the account-settings scopes 1.0.3 lists (STALWART_ACCOUNT_SCOPES);
 * any other provider gets the usual OIDC set.
 */
export function pkceScopes(metadata: OAuthMetadata): string {
  const wanted = ['openid', 'email', 'profile', 'offline_access'];
  const supported = metadata.scopes_supported;
  if (!supported?.length) return wanted.join(' ');
  const kept = wanted.filter((s) => supported.includes(s));
  const data = supported.filter((s) => typeof s === 'string' && s.startsWith(DATA_SCOPE_PREFIX));
  const account = STALWART_ACCOUNT_SCOPES.filter((s) => supported.includes(s));
  if (data.length) return [...new Set([...kept, ...data, ...account])].join(' ');
  return kept.join(' ') || supported.join(' ');
}

/**
 * The client the browser sign-in uses. When the server is its own
 * authorization server (Stalwart), the same check as the password sign-in
 * decides: 0.16 takes `bulwark-webmail` on `bulwarkmobile://`, 1.0 knows no
 * such client and gets one the app registers. Stalwart may name its
 * endpoints on the public address it is configured with rather than the one
 * the user typed; it still lists its data scopes, and the client is
 * registered where its metadata says. An external identity provider keeps
 * the webmail's client id.
 */
async function pkceClient(serverUrl: string, metadata: OAuthMetadata): Promise<LoginClient> {
  const onServer = sameHost(metadata.authorization_endpoint, serverUrl) && sameHost(metadata.token_endpoint, serverUrl);
  const stalwart = !!metadata.scopes_supported?.some((s) => typeof s === 'string' && s.startsWith(DATA_SCOPE_PREFIX));
  if (onServer || stalwart) {
    try {
      return await resolveLoginClient(serverUrl, {
        registrationEndpoint: registrationEndpoint(metadata),
        scope: pkceScopes(metadata),
        scopesSupported: metadata.scopes_supported ?? null,
      });
    } catch (err) {
      // Unreachable: say so, rather than let the browser show the server
      // refusing a client it doesn't know.
      if (err instanceof NetworkError) throw err;
      // A refused registration or a redirect away: the browser shows what
      // the server says about the default client.
    }
  }
  return { clientId: DEFAULT_CLIENT_ID, redirectUri: HANDOFF_REDIRECT_URI, scope: pkceScopes(metadata) };
}

function registrationEndpoint(metadata: OAuthMetadata): string | undefined {
  if (metadata.registration_endpoint && /^https?:\/\//i.test(metadata.registration_endpoint)) {
    return metadata.registration_endpoint;
  }
  const issuer = metadata.issuer ? /^(https?:\/\/[^/?#]+)/i.exec(metadata.issuer)?.[1] : undefined;
  return issuer ? `${issuer}/auth/register` : undefined;
}

/** The `error` code of an OAuth error answer (RFC 6749 section 5.2), or null. */
export function oauthErrorCode(body: string): string | null {
  try {
    const code = (JSON.parse(body) as { error?: unknown }).error;
    return typeof code === 'string' && /^[\w.-]{1,64}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * What a catch-all logs of an error: its message, except a JSON parser's,
 * which quotes the text it read (a token answer, or a request body that
 * carries a code).
 */
export function loggableError(error: unknown): string {
  if (error instanceof SyntaxError) return 'Not valid JSON';
  return error instanceof Error ? error.message : 'Unknown error';
}

/**
 * Run the authorization-code + PKCE flow in the system browser. Throws
 * `HandoffCancelledError` when the user closes the browser. With `addAccount`
 * the provider is asked to pick or sign in another account, and iOS runs the
 * session without the browser's cookies so the current one can't carry over.
 */
export async function loginWithPkce(
  serverUrl: string,
  metadata: OAuthMetadata,
  opts?: { clientId?: string; scopes?: string; redirectUri?: string; addAccount?: boolean },
): Promise<OAuthTokens> {
  const client: LoginClient = opts?.clientId
    ? { clientId: opts.clientId, redirectUri: opts.redirectUri ?? HANDOFF_REDIRECT_URI, scope: pkceScopes(metadata) }
    : await pkceClient(serverUrl, metadata);
  const { clientId, redirectUri } = client;
  const verifier = generateCodeVerifier();
  const challenge = generateCodeChallenge(verifier);
  const state = randomHex(16);
  // What the client check asked for, so a client that allows only some
  // scopes isn't asked for more. The webmail's client is the default for
  // any provider (0.16 doesn't check scopes), so it gets the provider's.
  const scope = opts?.scopes ?? (clientId === DEFAULT_CLIENT_ID ? pkceScopes(metadata) : client.scope);

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  if (opts?.addAccount) params.set('prompt', addAccountPrompt(metadata));
  const authUrl = `${metadata.authorization_endpoint}${metadata.authorization_endpoint.includes('?') ? '&' : '?'}${params.toString()}`;

  const result = await WebBrowser.openAuthSessionAsync(
    authUrl,
    redirectUri,
    opts?.addAccount ? { preferEphemeralSession: true } : undefined,
  );
  if (result.type === 'cancel' || result.type === 'dismiss') throw new HandoffCancelledError();
  if (result.type !== 'success' || !result.url) throw new HandoffError(`Sign-in failed: ${result.type}`);

  const cb = parseCallbackParams(result.url);
  for (const param of ['code', 'state', 'iss'] as const) {
    if (cb.getAll(param).length > 1) throw new HandoffError(`Duplicate ${param} parameter in sign-in response`);
  }
  // Only a callback with this sign-in's state counts, an error too.
  if (cb.get('state') !== state) throw new HandoffError('State mismatch');
  if (
    !callbackIssuerAccepted(
      cb.get('iss'),
      metadata.issuer,
      metadata.authorization_response_iss_parameter_supported === true,
    )
  ) {
    throw new HandoffError('Sign-in response issuer mismatch');
  }
  const err = cb.get('error');
  if (err) {
    // A remembered client the server no longer takes: the next try asks again.
    if (!opts?.clientId && (err === 'invalid_client' || err === 'invalid_scope')) forgetLoginClient(serverUrl);
    throw new HandoffError(providerErrorLine(cb.get('error_description') || err));
  }
  const code = cb.get('code');
  if (!code) throw new HandoffError('Sign-in response missing authorization code');

  if (!sameHost(metadata.token_endpoint, serverUrl) && !/^https:\/\//i.test(metadata.token_endpoint)) {
    throw new HandoffError('Token endpoint is not trusted');
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  // The code and verifier follow a redirect only within the token endpoint's
  // own host, which may be an identity provider's rather than the server's.
  let response: Response;
  try {
    response = await fetchWithoutForeignRedirect(metadata.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
    });
  } catch (e) {
    throw new HandoffError(`Could not reach the token endpoint: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!response.ok) {
    const raw = await response.text().catch(() => '');
    const code = oauthErrorCode(raw);
    throw new HandoffError(`Token exchange failed: ${response.status}${code ? ` (${code})` : ''}`);
  }
  let data: {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    id_token?: string;
  };
  try {
    data = (await response.json()) as typeof data;
  } catch (e) {
    throw new HandoffError(`Token response parse failed: ${loggableError(e)}`);
  }
  if (!data.access_token) throw new HandoffError('Token response missing access_token');
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    tokenEndpoint: metadata.token_endpoint,
    clientId,
    source: 'native',
    ...(opts?.clientId && opts.clientId !== DEFAULT_CLIENT_ID ? { adminClient: true } : {}),
    ...(typeof metadata.issuer === 'string' && metadata.issuer ? { issuer: metadata.issuer } : {}),
    // Kept for ending the provider's session at sign-out (endProviderSession).
    ...(typeof data.id_token === 'string' && data.id_token ? { idToken: data.id_token } : {}),
  };
}

/**
 * The provider's logout URL for a sign-out (OIDC RP-Initiated Logout 1.0;
 * webmail lib/oauth/end-session.ts buildEndSessionUrl), or null when the
 * provider advertises no end_session_endpoint or an unusable one.
 *
 * `client_id` always goes along, `id_token_hint` when the sign-in's id token
 * was kept. The browser carries the id token there, so the endpoint must be
 * https, or on the mail server's own host, which the app already talks to in
 * the clear when the user chose that. `post_logout_redirect_uri` is sent only
 * for a client the app registered itself, with that URI on file: a provider
 * refuses the whole logout for one it does not have.
 */
export function buildEndSessionUrl(
  serverUrl: string,
  metadata: Pick<OAuthMetadata, 'end_session_endpoint'>,
  tokens: Pick<OAuthTokens, 'clientId' | 'idToken' | 'adminClient'>,
): { url: string; returnUrl: string } | null {
  const endpoint = metadata.end_session_endpoint;
  if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(endpoint)) return null;
  if (!/^https:\/\//i.test(endpoint) && !sameHost(endpoint, serverUrl)) return null;
  const registered = !tokens.adminClient && tokens.clientId !== DEFAULT_CLIENT_ID && tokens.clientId !== MOBILE_CLIENT_ID;
  const params = new URLSearchParams({ client_id: tokens.clientId });
  if (tokens.idToken) params.set('id_token_hint', tokens.idToken);
  if (registered) params.set('post_logout_redirect_uri', REGISTERED_LOGOUT_REDIRECT_URI);
  return {
    url: `${endpoint}${endpoint.includes('?') ? '&' : '?'}${params.toString()}`,
    // The browser session closes when the provider sends it back to the app.
    returnUrl: registered ? REGISTERED_LOGOUT_REDIRECT_URI : REGISTERED_REDIRECT_URI,
  };
}

// Whether the server's own provider issued a browser sign-in's tokens. Other
// sources keep going there as before.
function issuedBy(metadata: OAuthMetadata, tokens: OAuthTokens): boolean {
  if (tokens.issuer && !sameIssuer(metadata.issuer, tokens.issuer)) return false;
  return tokens.source !== 'native' || !tokens.tokenEndpoint || tokens.tokenEndpoint === metadata.token_endpoint;
}

/**
 * The provider that issued an account's tokens, for revoking them and ending
 * its session: the server's own, or the external provider of a Stalwart
 * OpenID Connect directory that signs the account's address in (#195). Null
 * when neither has the token endpoint the tokens came from, so a provider's
 * refresh token and id token never go to another one's endpoints.
 */
async function issuingProvider(serverUrl: string, tokens: OAuthTokens, address?: string): Promise<OAuthMetadata | null> {
  const own = await discoverOAuthMetadata(serverUrl);
  if (own && issuedBy(own, tokens)) return own;
  if (tokens.source !== 'native' || !address) return null;
  const external = await discoverExternalProvider(serverUrl, address);
  if (!external || !issuedBy(external, tokens)) return null;
  // Stalwart 1.2 leaves the revocation endpoint out of its answer; the
  // provider's own metadata, at its issuer, names it.
  if (external.revocation_endpoint || !external.issuer || !/^https:\/\//i.test(external.issuer)) return external;
  const issuer = await discoverOAuthMetadata(external.issuer);
  const revocation = issuer?.token_endpoint === external.token_endpoint ? issuer.revocation_endpoint : undefined;
  return revocation && /^https:\/\//i.test(revocation) ? { ...external, revocation_endpoint: revocation } : external;
}

let endSessionQueue: Promise<void> = Promise.resolve();

/**
 * End the identity provider's own login session at sign-out, best effort.
 * Revoking the refresh token ends the app's grant, but the session the
 * provider keeps in the browser stays, and the next browser sign-in would go
 * through without asking (webmail #905). Only a browser sign-in left one
 * (source 'native'); the password and TOTP sign-ins and the webmail's
 * hand-off and pairing did not, or own it. Opens the logout page in the
 * auth browser session, one at a time. Never throws and is not awaited by
 * the sign-out.
 */
export function endProviderSession(serverUrl: string, tokens: OAuthTokens, address?: string): Promise<void> {
  if (tokens.source !== 'native') return Promise.resolve();
  const run = async () => {
    try {
      const metadata = await issuingProvider(serverUrl, tokens, address);
      const target = metadata ? buildEndSessionUrl(serverUrl, metadata, tokens) : null;
      if (!target) return;
      await WebBrowser.openAuthSessionAsync(target.url, target.returnUrl);
    } catch {
      // never block or fail a sign-out
    }
  };
  endSessionQueue = endSessionQueue.then(run, run);
  return endSessionQueue;
}

/**
 * Best-effort RFC 7009 revocation of a refresh token on sign-out. Never
 * throws; the caller is already dropping the credentials.
 */
export async function revokeRefreshToken(serverUrl: string, tokens: OAuthTokens, address?: string): Promise<void> {
  if (!tokens.refreshToken) return;
  try {
    const metadata = await issuingProvider(serverUrl, tokens, address);
    const endpoint = metadata?.revocation_endpoint;
    if (!endpoint || !/^https?:\/\//i.test(endpoint)) return;
    const body = new URLSearchParams({
      token: tokens.refreshToken,
      token_type_hint: 'refresh_token',
      client_id: tokens.clientId,
    });
    await fetchWithoutForeignRedirect(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch {
    // ignore
  }
}
