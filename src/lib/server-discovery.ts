// Turn an email address into a JMAP server URL so the sign-in flow doesn't
// have to open with a "Server URL" field nobody knows the answer to.
//
// The probe is deliberately cheap and short-lived: a GET of
// `<base>/.well-known/jmap` against a handful of conventional hosts, all in
// parallel, with a hard deadline. Discovery is an optimisation — if it comes
// back empty the caller falls through to asking for the server by hand, so a
// slow or hostile network must never be worse than typing it in.

import { fetchWithoutForeignRedirect, getClientCert, secureFetch } from './client-cert';
import { signalWithTimeout } from './sign-in-abort';
import { dnsHost, orderSrv, queryMx, querySrv } from './dns-records';
import { toAsciiDomain } from './idn';

export const DISCOVERY_TIMEOUT_MS = 2500;

const SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;

/** Loopback, the Android emulator's host alias, RFC 1918 ranges and `.local`. */
export function isLocalHost(url: string): boolean {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#:]+)/i.exec(url);
  const host = (m ? m[1] : '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '10.0.2.2') return true;
  if (host.endsWith('.local') || host.endsWith('.localhost')) return true;
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** True when a normalised server URL uses plain http. */
export function isCleartextUrl(url: string): boolean {
  return /^http:\/\//i.test(url);
}
const EMAIL_RE = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/;

/**
 * Accept what people actually type — `mail.example.com`, `example.com/`,
 * `https://mail.example.com/.well-known/jmap`, `…/jmap/session` — and return
 * the base URL the JMAP client expects, or null if it can't be one.
 */
export function normalizeServerUrl(input: string): string | null {
  let value = input.trim();
  if (!value) return null;

  const scheme = SCHEME_RE.exec(value);
  if (scheme) {
    const protocol = scheme[1].toLowerCase();
    if (protocol !== 'http' && protocol !== 'https') return null;
    value = `${protocol}://${value.slice(scheme[0].length)}`;
  } else {
    value = `https://${value}`;
  }

  // Basic credentials travel in every request. Cleartext is only acceptable
  // for a server on the developer's own machine / LAN; on a public host it
  // would fail opaquely on Android anyway (no cleartext traffic allowed) and
  // leak the password on iOS.
  if (/^http:\/\//i.test(value) && !isLocalHost(value)) return null;

  // Someone pasting the endpoint they found in the webmail's settings gets the
  // same result as someone typing the address they use in the browser. Only
  // the session or API suffix goes, so a base path prefix survives (#971).
  value = value
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/(?:jmap\/session|\.well-known\/jmap|jmap)$/i, '')
    .replace(/\/+$/, '');

  const host = value.slice(value.indexOf('://') + 3).split('/')[0];
  if (!host || /[\s@]/.test(host)) return null;

  let hostname = host.split(':')[0].toLowerCase();
  if (!hostname) return null;
  // An internationalized host goes on the wire in its ASCII form (#1100).
  if (/[^\x00-\x7f]/.test(hostname)) {
    const ascii = toAsciiDomain(hostname);
    if (!ascii) return null;
    const schemeEnd = value.indexOf('://') + 3;
    value = value.slice(0, schemeEnd) + ascii + value.slice(schemeEnd + hostname.length);
    hostname = ascii;
  }
  if (!hostname.includes('.') && hostname !== 'localhost') return null;

  return value;
}

/**
 * The domain of an address in its ASCII form (`jörg@bücher.de` ->
 * `xn--bcher-kva.de`), which is what discovery probes and the server knows.
 * Show it with toUnicodeDomain.
 */
export function emailDomain(email: string): string | null {
  const match = EMAIL_RE.exec(email.trim());
  if (!match) return null;
  return toAsciiDomain(match[1]) ?? match[1].toLowerCase();
}

export function isEmailAddress(value: string): boolean {
  return emailDomain(value) !== null;
}

/** Providers people try first. None of them offers JMAP (webmail lib/auth/mail-server-address.ts). */
const UNSUPPORTED_PROVIDERS: Record<string, string> = {
  'gmail.com': 'Gmail',
  'googlemail.com': 'Gmail',
  'outlook.com': 'Outlook.com',
  'hotmail.com': 'Outlook.com',
  'live.com': 'Outlook.com',
  'msn.com': 'Outlook.com',
  'icloud.com': 'iCloud Mail',
  'me.com': 'iCloud Mail',
  'mac.com': 'iCloud Mail',
};

/** The provider's name when this domain belongs to one that Bulwark can't reach, else null. */
export function unsupportedProvider(domain: string | null | undefined): string | null {
  const d = (domain ?? '').toLowerCase().replace(/\.$/, '');
  if (!d) return null;
  if (UNSUPPORTED_PROVIDERS[d]) return UNSUPPORTED_PROVIDERS[d];
  // Country variants: hotmail.de, outlook.fr, live.co.uk, googlemail.co.uk.
  const label = d.split('.')[0];
  if (label === 'hotmail' || label === 'outlook' || label === 'live') return 'Outlook.com';
  if (label === 'googlemail') return 'Gmail';
  return null;
}

function hostOf(url: string): string {
  return url.slice(url.indexOf('://') + 3).split('/')[0].split(':')[0].toLowerCase();
}

/**
 * Hosts worth probing for `domain`, most likely first. The order is also the
 * tie-break order when several respond.
 */
export function serverCandidates(domain: string): string[] {
  return [`https://${domain}`, `https://mail.${domain}`, `https://webmail.${domain}`];
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve) => {
    if (signal?.aborted) {
      resolve(fallback);
      return;
    }
    const finish = (value: T) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(fallback);
    const timer = setTimeout(() => finish(fallback), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(finish).catch(() => finish(fallback));
  });
}

function looksLikeSession(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  return 'capabilities' in body || 'apiUrl' in body || 'primaryAccounts' in body;
}

const SESSION_PATH_RE = /\/(?:jmap\/session|\.well-known\/jmap|jmap)\/?(?:[?#].*)?$/i;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

function originOf(url: string): string {
  const m = /^(https?:\/\/[^/?#]+)/i.exec(url);
  return m ? m[1].toLowerCase().replace(/^(https:\/\/.+):443$/, '$1') : '';
}

/**
 * The server to save when the probe of `tried` was answered at `finalUrl`.
 * A name that only redirects to the mail server (`mail.<second domain>`) is
 * not the server: every later request would take the redirect, which may
 * drop the Authorization header on its way to another host (#95).
 */
function serverBehind(tried: string, finalUrl: string | undefined): string {
  if (!finalUrl) return tried;
  const origin = originOf(finalUrl);
  if (!origin || origin === originOf(tried)) return tried;
  // A session path keeps the base path in front of it (#971); any other
  // path says nothing about where the server's root is.
  return normalizeServerUrl(SESSION_PATH_RE.test(finalUrl) ? finalUrl : origin) ?? tried;
}

const MAX_FOREIGN_HOPS = 3;

/**
 * The JMAP server that answers at `baseUrl`, or null when none does: `baseUrl`
 * itself, or the server its redirects lead to.
 *
 * A 401 counts as a hit � an unauthenticated probe of Stalwart's session
 * endpoint is *supposed* to be rejected, and that rejection is proof the
 * endpoint is there. A 200, on the other hand, has to actually contain a
 * session document: a captive portal or a catch-all web server will happily
 * answer 200 with HTML for any path we ask for.
 */
export async function resolveJmapServer(
  baseUrl: string,
  timeoutMs: number = DISCOVERY_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | null> {
  // Gives up at the deadline, or when the user cancels the sign-in.
  const deadline = signalWithTimeout(signal, timeoutMs);

  const ask = async (base: string, hops: number): Promise<string | null> => {
    // With a client certificate the redirects are taken here one by one: the
    // server at their end may be the one that asks for it.
    const probe = (await getClientCert()) ? fetchWithoutForeignRedirect : secureFetch;
    const response = await probe(`${base}/.well-known/jmap`, {
      headers: { Accept: 'application/json' },
      // Neither the names nor the DNS answers are trusted yet.
      credentials: 'omit',
      signal: deadline.signal,
    });
    // The request didn't follow a redirect to another host, so the probe takes
    // that step itself. It carries no credentials.
    if (REDIRECT_STATUSES.includes(response.status)) {
      // `//host/path` names a host without a scheme: it is asked over https.
      const location = (response.headers?.get('location') ?? '').replace(/^\/\//, 'https://');
      const next = /^https:\/\//i.test(location) ? serverBehind(base, location) : base;
      return hops > 0 && next !== base ? ask(next, hops - 1) : null;
    }
    const found = serverBehind(base, response.url);
    if (response.status === 401) return found;
    if (response.status !== 200) return null;
    return looksLikeSession(await response.json()) ? found : null;
  };
  const request = ask(baseUrl, MAX_FOREIGN_HOPS).catch(() => null);

  try {
    // The abort signal doesn't reach the native client-certificate path, so
    // race the whole thing rather than trusting the request to give up.
    return await withTimeout(request, timeoutMs, null, signal);
  } finally {
    deadline.done();
  }
}

/** True when `baseUrl` looks like a JMAP server. */
export async function probeJmapServer(
  baseUrl: string,
  timeoutMs: number = DISCOVERY_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await resolveJmapServer(baseUrl, timeoutMs, signal)) !== null;
}

export interface DiscoveryOptions {
  /** Servers of already-registered accounts, trusted without a probe. */
  knownServerUrls?: string[];
  timeoutMs?: number;
  /** The sign-in screen's Cancel: discovery stops and finds nothing. */
  signal?: AbortSignal;
}

/**
 * Best guess at the mail server for `email`, or null if nothing answered in
 * time. Callers treat null as "ask the user".
 */
export async function discoverServerForEmail(
  email: string,
  options: DiscoveryOptions = {},
): Promise<DiscoveryResult | null> {
  const domain = emailDomain(email);
  if (!domain || options.signal?.aborted) return null;

  // A server we're already signed in to for this domain needs no probe, and
  // covers the common case of adding a second account on the same host.
  const known = (options.knownServerUrls ?? [])
    .map(normalizeServerUrl)
    .filter((url): url is string => url !== null);
  const alreadyKnown = known.find((url) => {
    const host = hostOf(url);
    return host === domain || host.endsWith(`.${domain}`);
  });
  if (alreadyKnown) return report({ url: alreadyKnown, source: 'known', needsConfirmation: false });

  const deadline = Date.now() + (options.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
  const left = () => Math.max(0, deadline - Date.now());
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const { signal } = controller;
  options.signal?.addEventListener('abort', cancel, { once: true });
  const candidates = serverCandidates(domain);
  const zone = dnsHost(domain);
  const lookup = zone && !/\.(local|localhost)$/.test(zone) ? zone : null;
  const inside = (host: string) => host === zone || host.endsWith(`.${zone}`);

  async function probe(host: string, source: 'srv' | 'mx', port = 443): Promise<DiscoveryResult | null> {
    if (!left() || signal.aborted) return null;
    const base = `https://${host}${port === 443 ? '' : ':' + port}`;
    const url = await resolveJmapServer(base, left(), signal);
    if (!url || !url.startsWith('https://')) return null;
    const finalHost = dnsHost(hostOf(url));
    if (!finalHost) return null;
    return { url, source, needsConfirmation: !inside(host) || !inside(finalHost) };
  }

  async function search(): Promise<DiscoveryResult | null> {
    if (!left()) return null;
    const srv = lookup ? querySrv(`_jmap._tcp.${lookup}`, left(), signal) : Promise.resolve([]);
    const names = Promise.all(candidates.map(url => resolveJmapServer(url, left(), signal)))
      .then((urls): DiscoveryResult | null => {
        const url = urls.find(Boolean);
        return url ? { url, source: 'name', needsConfirmation: false } : null;
      });

    // An unanswered DNS lookup must never hold up a successful conventional search.
    const first = await Promise.race([srv, names]);
    if (first && !Array.isArray(first)) return first;
    const records = first ?? await srv;
    const unavailable = records.length === 1 && records[0].target === '.';
    const probes = orderSrv(records, Math.random, 4).map(({ target, port }) => ({
      local: inside(target), result: probe(target, 'srv', port),
    }));
    // All probes are running. Await only those that can still change the winner.
    for (const { local, result } of probes) {
      if (!local) continue;
      const hit = await result;
      if (hit && !hit.needsConfirmation) return hit;
    }
    const name = await names;
    if (name) return name;
    for (const { result } of probes) {
      const hit = await result;
      if (hit) return hit;
    }
    if (!lookup || unavailable || !left() || signal.aborted) return null;
    const mx = await queryMx(lookup, left(), signal);
    const hosts = mx.sort((a, b) => a.preference - b.preference).slice(0, 2);
    const results = hosts.map(({ exchange }) => probe(exchange, 'mx'));
    for (const result of results) {
      const hit = await result;
      if (hit) return hit;
    }
    return null;
  }

  try {
    const result = await search();
    return signal.aborted || !result ? null : report(result);
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    cancel();
  }
}

export interface DiscoveryResult {
  url: string;
  source: 'known' | 'srv' | 'name' | 'mx';
  needsConfirmation: boolean;
}

function report(result: DiscoveryResult): DiscoveryResult {
  if (__DEV__) console.log('[DEBUG:auth] discovery', result.source);
  return result;
}
