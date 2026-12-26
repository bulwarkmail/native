// Bridge to the native BulwarkClientCert module. Wraps the alias pick / get /
// clear flow and exposes a `secureFetch` that mirrors the global `fetch` API
// closely enough that callers can swap them out.
//
// Android (BulwarkClientCertModule.kt) picks a certificate from the system's
// KeyChain; iOS (plugins/ios-client-cert) imports a .p12 file into the app's
// keychain. Both have the same methods. The certificate belongs to the server
// it was picked for: both modules present it to that host only, and requests
// to any other host don't go through them. Where the module is missing (web,
// tests), or when the user has not picked a cert, we fall straight back to
// the global `fetch` so we don't pay any bridge overhead.

/** The picked certificate's name, and the only host that gets it. */
export interface ClientCert {
  alias: string;
  host: string;
}

type Native = {
  getSelection(): Promise<ClientCert | null>;
  pickAlias(host: string | null): Promise<string | null>;
  clearAlias(): Promise<void>;
  fetchSecure(request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    bodyBase64: string | null;
    timeoutMs: number;
  }): Promise<{
    status: number;
    statusText: string;
    headers: Record<string, string>;
    bodyBase64: string;
  }>;
};

// Lazy-loaded so unit tests (which run in plain Node) don't have to parse the
// `react-native` entry point. We resolve the module on first access; the
// result is cached by the require cache.
let nativeProbed = false;
let nativeModule: Native | null = null;

/** The client-certificate module react-native offers, on any platform that has one. */
export function clientCertModuleOf(rn: { NativeModules: Record<string, unknown> }): Native | null {
  return (rn.NativeModules.BulwarkClientCert as Native | undefined) ?? null;
}

function getNative(): Native | null {
  if (nativeProbed) return nativeModule;
  nativeProbed = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as { NativeModules: Record<string, unknown> };
    nativeModule = clientCertModuleOf(rn);
  } catch {
    nativeModule = null;
  }
  return nativeModule;
}

// Cached so the hot path can short-circuit without a bridge round-trip.
let cached: ClientCert | null | undefined;

export function isClientCertSupported(): boolean {
  return getNative() != null;
}

/** The picked certificate and its server, or null. */
export async function getClientCert(): Promise<ClientCert | null> {
  const native = getNative();
  if (!native) return null;
  if (cached !== undefined) return cached;
  cached = await native.getSelection();
  return cached;
}

/** The name of the certificate `url`'s server gets, or null when it gets none. */
export function clientCertAliasFor(cert: ClientCert | null, url: string | null): string | null {
  if (!cert || !url) return null;
  return hostOnly(originOf(url)) === cert.host.toLowerCase() ? cert.alias : null;
}

/** The certificate as the screens name it: with the server it goes to. */
export function clientCertLabel(cert: ClientCert): string {
  return `${cert.alias} (${cert.host})`;
}

export async function getClientCertAlias(url: string): Promise<string | null> {
  return clientCertAliasFor(await getClientCert(), url);
}

/** Lets the user pick a certificate for the server at `url`. Null when they cancel. */
export async function pickClientCert(url: string): Promise<ClientCert | null> {
  const native = getNative();
  if (!native) throw new Error('Client certificates are not available on this device');
  const host = hostOnly(originOf(url));
  const alias = await native.pickAlias(host);
  // Cancelling keeps the one picked before.
  if (alias === null) return null;
  cached = { alias, host };
  return cached;
}

export async function clearClientCert(): Promise<void> {
  const native = getNative();
  if (!native) return;
  await native.clearAlias();
  cached = null;
}

// ── secureFetch ───────────────────────────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return globalThis.btoa ? globalThis.btoa(bin) : btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = globalThis.atob ? globalThis.atob(b64) : atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function bodyToBase64(body: BodyInit | null | undefined): Promise<string | null> {
  if (body == null) return null;
  if (typeof body === 'string') {
    // UTF-8 encode then base64.
    const encoder = new TextEncoder();
    return bytesToBase64(encoder.encode(body));
  }
  if (body instanceof ArrayBuffer) {
    return bytesToBase64(new Uint8Array(body));
  }
  if (ArrayBuffer.isView(body)) {
    const view = body as ArrayBufferView;
    return bytesToBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  }
  // Blob / FormData / URLSearchParams / ReadableStream are not used in the
  // current code paths. If they appear, the caller should pre-serialize.
  throw new Error(`secureFetch: unsupported body type ${(body as object).constructor?.name}`);
}

function flattenHeaders(input: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const [k, v] of input) out[k] = v;
    return out;
  }
  if (typeof Headers !== 'undefined' && input instanceof Headers) {
    input.forEach((v, k) => { out[k] = v; });
    return out;
  }
  return { ...(input as Record<string, string>) };
}

/**
 * The native module's answer in the shape of a `Response`, with what the
 * callers of `secureFetch` read. React Native builds neither a Blob nor a
 * Response from bytes: `new Blob([bytes])` throws, and a Response over an
 * ArrayBuffer decodes its text byte by byte instead of as UTF-8.
 */
function buildResponse(raw: {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyBase64: string;
}, url: string, redirected: boolean): Response {
  const bytes = raw.bodyBase64 ? base64ToBytes(raw.bodyBase64) : new Uint8Array(0);
  const text = async () => new TextDecoder('utf-8').decode(bytes);
  return {
    status: raw.status,
    statusText: raw.statusText,
    ok: raw.status >= 200 && raw.status < 300,
    headers: new Headers(raw.headers),
    url,
    redirected,
    text,
    json: async () => JSON.parse(await text()) as unknown,
    arrayBuffer: async () => bytes.slice().buffer,
  } as Response;
}

/**
 * Drop-in replacement for `fetch` that routes through the native client when
 * the user has selected a client certificate for this server. When there is
 * none (or no native module), it just calls the platform `fetch` and the
 * caller pays no bridge overhead.
 */
export interface SecureFetchInit extends RequestInit {
  /** Native-path deadline (ms); blob transfers pass a longer one. */
  timeoutMs?: number;
}

const MAX_REDIRECTS = 5;

// Android's fetch reports the URL as OkHttp normalised it, without a default
// port: `https://h:443` and `https://h` are the same origin.
function originOf(url: string): string {
  const m = /^(https?):\/\/([^/?#]+)/i.exec(url);
  if (!m) return '';
  const scheme = m[1].toLowerCase();
  const host = m[2].toLowerCase().replace(scheme === 'https' ? /:443$/ : /:80$/, '');
  return `${scheme}://${host}`;
}

function hostOnly(origin: string): string {
  return origin.replace(/^https?:\/\//, '').replace(/:\d+$/, '');
}

/**
 * May the Authorization header (and the original method + body) follow a
 * redirect to `target`? Only within the same host, or an http→https upgrade
 * of it - the same rule the webmail's Stalwart passthrough applies.
 */
export function mayFollowRedirect(from: string, target: string): boolean {
  const a = originOf(from);
  const b = originOf(target);
  if (!a || !b) return false;
  if (a === b) return true;
  return hostOnly(a) === hostOnly(b) && a.startsWith('http://') && b.startsWith('https://');
}

function resolveRedirect(base: string, location: string): string {
  if (/^https?:\/\//i.test(location)) return location;
  // `//host/path` keeps the scheme and names another host.
  if (location.startsWith('//')) return base.slice(0, base.indexOf(':') + 1) + location;
  const origin = originOf(base);
  if (location.startsWith('/')) return origin + location;
  const path = base.slice(origin.length).replace(/[?#].*$/, '');
  const dir = path.slice(0, path.lastIndexOf('/') + 1) || '/';
  return origin + dir + location;
}

export async function secureFetch(
  url: string,
  init?: SecureFetchInit,
): Promise<Response> {
  const native = getNative();
  if (!native) return fetch(url, init);
  const alias = await getClientCertAlias(url);
  if (!alias) return fetch(url, init);

  const method = init?.method ?? 'GET';
  const headers = flattenHeaders(init?.headers);
  const bodyBase64 = await bodyToBase64(init?.body);
  // Force Content-Length to come from the body bytes - some servers (Stalwart
  // behind nginx in particular) reject chunked uploads when an explicit
  // length isn't provided alongside the bytes.
  if (bodyBase64 != null) {
    const decoded = base64ToBytes(bodyBase64);
    headers['Content-Length'] = String(decoded.byteLength);
  }
  const timeoutMs = init?.timeoutMs ?? 30_000;

  // Redirects are handled here rather than by HttpURLConnection, which would
  // turn a POST into a GET on 301/302 (Stalwart answers a GET /jmap/ with a
  // 404 problem+json, #627) and re-send the Authorization header to a
  // foreign host. Same host / https upgrade keeps method, body and header;
  // anything else is returned to the caller as the 3xx it is.
  let currentUrl = url;
  for (let hop = 0; ; hop++) {
    let raw: Awaited<ReturnType<typeof native.fetchSecure>>;
    try {
      raw = await native.fetchSecure({ url: currentUrl, method, headers, bodyBase64, timeoutMs });
    } catch (err) {
      // Surface as a TypeError to mimic fetch's network-error contract; keep
      // the original message for diagnostics.
      const msg = err instanceof Error ? err.message : String(err);
      throw new TypeError(`secureFetch failed: ${msg}`);
    }
    const status = raw.status;
    const location = raw.headers?.Location ?? raw.headers?.location;
    if (
      (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
      location &&
      hop < MAX_REDIRECTS
    ) {
      const next = resolveRedirect(currentUrl, location);
      if (mayFollowRedirect(currentUrl, next)) {
        currentUrl = next;
        continue;
      }
    }
    return buildResponse(raw, currentUrl, currentUrl !== url);
  }
}

// ── fetchWithoutForeignRedirect ──────────────────────────────

type ManualFetch = (url: string, init: RequestInit) => Promise<Response>;

// undefined: not looked up yet; null: not available (unit tests in Node).
let manualFetch: ManualFetch | null | undefined;

// React Native's own fetch (whatwg-fetch over XMLHttpRequest) can't be told
// not to follow redirects: OkHttp and NSURLSession follow them, a 307/308
// with the original method and body, OkHttp even from https to http. Expo's
// fetch takes `redirect: 'manual'` and hands the 3xx back.
function getManualFetch(): ManualFetch | null {
  if (manualFetch !== undefined) return manualFetch;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo/fetch') as { fetch?: unknown };
    manualFetch = typeof mod.fetch === 'function' ? (mod.fetch as ManualFetch) : null;
  } catch {
    manualFetch = null;
  }
  return manualFetch;
}

/** Test hook: the fetch that honours `redirect: 'manual'` (Expo's on a device). */
export function setManualFetchForTests(impl: ManualFetch | null | undefined): void {
  manualFetch = impl;
}

/**
 * `secureFetch` for requests that carry a secret in the body (a password, a
 * PKCE verifier, an authorization code): they follow a redirect only within
 * the same host or an http→https upgrade of it, as `secureFetch`'s native
 * path does; any other 3xx comes back to the caller unfollowed. Where no
 * fetch can be told so (Node, or Expo's missing), it falls back to the
 * platform fetch, and the caller still checks `response.url` afterwards.
 */
// Answers that came through a fetch told not to follow redirects: every hop
// was ours to allow, so their `url` needs no second look. The platform's own
// normalising of it (punycode hosts) would otherwise read as another host.
const redirectChecked = new WeakSet<object>();

/** Whether `response` came through a path that followed only allowed redirects. */
export function followedOnlyAllowedRedirects(response: Response): boolean {
  return redirectChecked.has(response);
}

export async function fetchWithoutForeignRedirect(
  url: string,
  init?: SecureFetchInit,
): Promise<Response> {
  const native = getNative();
  if (native && (await getClientCertAlias(url))) {
    const response = await secureFetch(url, init);
    redirectChecked.add(response);
    return response;
  }
  const manual = getManualFetch();
  const doFetch: ManualFetch = manual ?? ((u, i) => fetch(u, i));
  const { timeoutMs: _timeoutMs, ...rest } = init ?? {};
  let currentUrl = url;
  for (let hop = 0; ; hop++) {
    const response = await doFetch(currentUrl, { ...rest, redirect: 'manual' });
    const status = response.status;
    const location = response.headers?.get?.('location');
    if (
      (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
      location &&
      hop < MAX_REDIRECTS
    ) {
      const next = resolveRedirect(currentUrl, location);
      if (mayFollowRedirect(currentUrl, next)) {
        currentUrl = next;
        continue;
      }
    }
    if (manual) redirectChecked.add(response);
    return response;
  }
}
