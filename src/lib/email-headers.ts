// Header-derived metadata for the reader: SPF/DKIM/DMARC results, spam
// scores, mailing-list headers and read-receipt requests. Port of the
// webmail's `lib/email-headers.ts` plus the header lookups the viewer did
// inline; RN gets raw `headers` (RFC 8621 §4.1.3, an array of {name, value})
// from Email/get instead of the webmail's pre-parsed fields.

import type { Email, Identity } from '../api/types';
import { parseUnsubscribeUrls, type UnsubscribeUrls } from './unsubscribe';
import { resolveReplyFrom } from './reply-identity';
import { trustedAuthservIds } from './trusted-authserv';

/**
 * The identity a received message was addressed to (exact or `+tag`), for
 * the "via <identity>" badge and as the MDN sender. Falls back to the first
 * identity.
 */
export function findReceivingIdentity(
  identities: Identity[],
  email: Pick<Email, 'to' | 'cc' | 'bcc'>,
): Identity | undefined {
  if (identities.length === 0) return undefined;
  const resolved = resolveReplyFrom(identities, {
    to: email.to ?? undefined, cc: email.cc ?? undefined, bcc: email.bcc ?? undefined,
  });
  if (resolved && !resolved.overrideEmail) {
    return identities.find((i) => i.id === resolved.identityId) ?? identities[0];
  }
  return identities[0];
}

export type SpfResult = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror';
export type DkimResult = 'pass' | 'fail' | 'policy' | 'neutral' | 'temperror' | 'permerror';
export type DmarcResult = 'pass' | 'fail' | 'none';
export type DmarcPolicy = 'reject' | 'quarantine' | 'none';

export interface SpfEntry {
  result: SpfResult;
  identity?: 'mailfrom' | 'helo';
  domain?: string;
}

export interface DkimEntry {
  result: DkimResult;
  domain?: string;
  selector?: string;
}

export interface AuthenticationResults {
  spf?: { result: SpfResult; identity?: SpfEntry['identity']; domain?: string; all?: SpfEntry[] };
  /** The first signature's result; `all` lists every one when there are several. */
  dkim?: DkimEntry & { all?: DkimEntry[] };
  dmarc?: { result: DmarcResult; domain?: string; policy?: DmarcPolicy };
  iprev?: { result: 'pass' | 'fail'; ip?: string };
}

type HeaderList = Email['headers'];

/** All values of a header, case-insensitively, in message order. */
export function headerValues(headers: HeaderList, name: string): string[] {
  if (!headers) return [];
  const needle = name.toLowerCase();
  return headers.filter((h) => h.name.toLowerCase() === needle).map((h) => h.value.trim());
}

/** First value of a header, case-insensitively. */
export function headerValue(headers: HeaderList, name: string): string | undefined {
  return headerValues(headers, name)[0];
}

/** Collapse the header array to a name → value(s) record (first-seen casing). */
export function headersToRecord(headers: HeaderList): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const canonical = new Map<string, string>();
  for (const h of headers ?? []) {
    const key = canonical.get(h.name.toLowerCase()) ?? h.name;
    canonical.set(h.name.toLowerCase(), key);
    const value = h.value.trim();
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  }
  return out;
}

/**
 * Severity ranking for SPF results. Higher = more severe / more actionable.
 * A hard `fail` is a definitive policy violation and must outrank ambiguous
 * states like `temperror`.
 */
const SPF_SEVERITY: Record<SpfResult, number> = {
  fail: 6,
  softfail: 5,
  permerror: 4,
  temperror: 3,
  neutral: 2,
  none: 1,
  pass: 0,
};

/**
 * Whether the authentication results indicate the visible From identity can't
 * be trusted (i.e. the message is likely spoofed). Used to suppress UI that
 * would otherwise imply the message legitimately came from one of the user's
 * own identities (e.g. the "via <identity>" badge).
 */
export function isAuthenticationSpoofed(auth?: AuthenticationResults): boolean {
  if (!auth) return false;
  // DMARC aligns the visible From with SPF/DKIM, so a DMARC fail is the
  // strongest single spoofing signal.
  if (auth.dmarc?.result === 'fail') return true;
  // Otherwise a hard SPF fail with no valid DKIM signature means the sender
  // isn't authorized for the envelope domain.
  if (auth.spf?.result === 'fail' && !hasDkimPass(auth)) return true;
  return false;
}

function hasDkimPass(auth: AuthenticationResults): boolean {
  return auth.dkim?.result === 'pass' || !!auth.dkim?.all?.some((entry) => entry.result === 'pass');
}

function domainOf(address: string): string | undefined {
  const domain = address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase().replace(/\.$/, '');
  return /^[^\s<>@]+\.[^\s<>@]+$/.test(domain) ? domain : undefined;
}

/**
 * The original envelope domain of a Sender Rewriting Scheme address, or
 * undefined when `address` isn't one. A forwarder rewrites
 * `user@orig.example` to `SRS0=hash=tt=orig.example=user@forwarder`, and a
 * second forwarder to `SRS1=hash=forwarder==hash=tt=orig.example=user@...`.
 * Only the leading fields are split off: the local part may contain `=`
 * (webmail lib/email-headers.ts, #1542).
 */
export function srsOriginalDomain(address: string): string | undefined {
  const at = address.lastIndexOf('@');
  if (at < 0) return undefined;
  const fields = address.slice(0, at).split('=');
  const tag = fields[0].toUpperCase();
  // SRS0: tag, hash, timestamp, domain, local part...
  // SRS1: tag, hash, first forwarder, '', hash, timestamp, domain, local part...
  const index = tag === 'SRS0' ? 3 : tag === 'SRS1' && fields[3] === '' ? 6 : -1;
  if (index < 0 || fields.length <= index + 1) return undefined;
  return domainOf(`@${fields[index]}`);
}

/**
 * Whether `candidate` is the From domain or a parent/child of it: the
 * relaxed alignment DMARC applies, without a public-suffix list.
 */
function alignedWith(fromDomain: string, candidate: string | undefined): boolean {
  const other = candidate ? domainOf(`@${candidate}`) : undefined;
  if (!other) return false;
  return other === fromDomain || other.endsWith(`.${fromDomain}`) || fromDomain.endsWith(`.${other}`);
}

/**
 * An SPF pass for the MAIL FROM identity whose domain aligns with the From
 * domain. Any sender can pass SPF for a domain of their own and still write
 * someone else's address in From; only an aligned pass says anything about
 * the visible sender. A HELO pass never does.
 */
function hasAlignedSpfPass(auth: AuthenticationResults, fromDomain: string): boolean {
  // With one SPF result there is no `all` list, and its identity is checked
  // too: `spf=pass smtp.helo=<From domain>` alone used to count.
  const entries = auth.spf?.all ?? (auth.spf ? [auth.spf] : []);
  return entries.some((entry) => entry.identity === 'mailfrom' && entry.result === 'pass' && alignedWith(fromDomain, entry.domain));
}

/** A DKIM pass for a signing domain that aligns with the From domain. */
function hasAlignedDkimPass(auth: AuthenticationResults, fromDomain: string): boolean {
  const entries = auth.dkim?.all ?? (auth.dkim ? [auth.dkim] : []);
  return entries.some((entry) => entry.result === 'pass' && alignedWith(fromDomain, entry.domain));
}

/**
 * Whether the receiving server's checks tie the message to the visible From
 * domain: an aligned DMARC, SPF or DKIM pass. Shared by the sender
 * verification notice and the calendar invitation trust assessment.
 */
export function hasAlignedAuthenticationPass(auth: AuthenticationResults | undefined, fromEmail: string | undefined): boolean {
  if (!auth || !fromEmail) return false;
  const domain = domainOf(fromEmail);
  if (!domain) return false;
  return auth.dmarc?.result === 'pass' || hasAlignedSpfPass(auth, domain) || hasAlignedDkimPass(auth, domain);
}

export interface SenderVerification {
  /**
   * `failed`: the message fails the From domain's checks (see
   * isAuthenticationSpoofed). `unverified`: no SPF or DKIM pass ties the
   * message to the domain in From.
   */
  status: 'failed' | 'unverified';
  /** Domain of the visible From address. */
  domain: string;
  /** Envelope (MAIL FROM) host, when it differs from `domain`. */
  sentFrom?: string;
}

/**
 * Whether the receiving server's checks back the visible From domain.
 * Returns null when they do, or when there are no results to judge by.
 *
 * DMARC alone can't answer this: mail-auth (Stalwart) only checks alignment
 * once SPF or DKIM passes, so a message that passes neither reports
 * `dmarc=none` even when the From domain publishes a policy. That is the
 * plainest kind of forgery, so it gets its own verdict here.
 */
export function getSenderVerification(
  auth: AuthenticationResults | undefined,
  fromEmail: string | undefined,
): SenderVerification | null {
  if (!auth || !fromEmail || (!auth.spf && !auth.dkim && !auth.dmarc)) return null;
  const domain = domainOf(fromEmail);
  if (!domain) return null;

  // Name the sender by a passing DKIM signature first: it survives
  // forwarding, where the envelope is the forwarder's. Otherwise use the
  // MAIL FROM identity (a HELO pass proves nothing about who wrote the
  // message), decoding an SRS rewrite back to the original envelope domain.
  const dkimPass = (auth.dkim?.all ?? (auth.dkim ? [auth.dkim] : []))
    .find((entry) => entry.result === 'pass' && entry.domain);
  const mailFrom = auth.spf?.all?.find((entry) => entry.identity === 'mailfrom');
  const envelope = mailFrom?.domain ?? auth.spf?.domain;
  const senderDomain = dkimPass?.domain
    ? domainOf(`@${dkimPass.domain}`)
    : envelope ? srsOriginalDomain(envelope) ?? domainOf(envelope) : undefined;
  const sentFrom = senderDomain && senderDomain !== domain ? senderDomain : undefined;

  if (isAuthenticationSpoofed(auth)) return { status: 'failed', domain, sentFrom };
  // Only a pass that aligns with the From domain counts: `spf=pass` for the
  // sender's own envelope domain under someone else's From is the forgery
  // this notice exists for, and a DKIM signature by a third domain is no
  // better.
  if (hasAlignedAuthenticationPass(auth, fromEmail)) return null;
  return { status: 'unverified', domain, sentFrom };
}

type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string;

/** The badge label and the sentence the reader shows for a sender check (webmail email-viewer.tsx). */
export function describeSenderVerification(
  verification: SenderVerification,
  t: Translate,
): { label: string; message: string } {
  const { status, domain, sentFrom } = verification;
  if (status === 'failed') {
    return {
      label: t('email_viewer.sender_check.failed_label', 'Sender check failed'),
      message: sentFrom
        ? t('email_viewer.sender_check.failed_sent_from', "This message claims to be from {domain}, but it was sent from {host} and failed {domain}'s sender checks. It may be forged.", { domain, host: sentFrom })
        : t('email_viewer.sender_check.failed', "This message claims to be from {domain}, but it failed that domain's sender checks. It may be forged.", { domain }),
    };
  }
  return {
    label: t('email_viewer.sender_check.unverified_label', 'Unverified sender'),
    message: sentFrom
      ? t('email_viewer.sender_check.unverified_sent_from', 'This message claims to be from {domain}, but it was sent from {host} and has no valid signature from {domain}.', { domain, host: sentFrom })
      : t('email_viewer.sender_check.unverified', "This message claims to be from {domain}, but nothing confirms that. It has no valid signature from {domain} and didn't come from a server {domain} authorizes.", { domain }),
  };
}

/**
 * The sender check for a message straight from its raw headers, for views
 * that don't hold the parsed header info (the body view's trust gate).
 */
export function senderVerificationOf(email: Pick<Email, 'headers' | 'from'> & { keywords?: Record<string, boolean> | null }): SenderVerification | null {
  if (!email.headers || isImportedMessage(email)) return null;
  if (!authenticationResultsOnReceipt(email.headers)) return null;
  const values = headerValues(email.headers, 'Authentication-Results');
  if (values.length === 0) return null;
  return getSenderVerification(parseAuthenticationResults(values), email.from?.[0]?.email);
}

/**
 * The list fetch asks for the Authentication-Results and Received headers by
 * these properties, so list rows and collapsed conversation cards only act on
 * results written on receipt (webmail #1439, #1740, #1841).
 */
export const LIST_AUTH_RESULTS_PROPERTY = 'header:Authentication-Results:all';
export const LIST_RECEIVED_PROPERTY = 'header:Received:all';

/**
 * The sender check for a message as the list or the reader holds it: from
 * the full headers when they are there, else from the list properties. Null
 * when the checks back the From, the results weren't written on receipt, the
 * message was imported, or there is nothing to judge by.
 */
export function senderWarningOf(email: Pick<Email, 'headers' | 'from'> & { keywords?: Record<string, boolean> | null }): SenderVerification | null {
  if (isImportedMessage(email)) return null;
  if (email.headers) return senderVerificationOf(email);
  const rawAuth = (email as { [LIST_AUTH_RESULTS_PROPERTY]?: unknown })[LIST_AUTH_RESULTS_PROPERTY];
  const rawReceived = (email as { [LIST_RECEIVED_PROPERTY]?: unknown })[LIST_RECEIVED_PROPERTY];
  if (!Array.isArray(rawAuth) || !Array.isArray(rawReceived)) return null;
  const values = rawAuth.filter((value): value is string => typeof value === 'string');
  const received = rawReceived.filter((value): value is string => typeof value === 'string');
  if (values.length === 0 || !topAuthenticationResultsOnReceipt(received, values)) return null;
  return getSenderVerification(parseAuthenticationResults(values), email.from?.[0]?.email);
}

interface ResInfo {
  method: string;
  result: string;
  props: Record<string, string>;
}

/**
 * Split one Authentication-Results header into its `;`-separated parts
 * (RFC 8601), dropping comments. A `;` inside a quoted string or a comment
 * does not split: both can carry sender-chosen text such as the envelope
 * address.
 */
function splitResinfo(header: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < header.length; i++) {
    const c = header[i];
    if (c === '\\' && (quoted || depth > 0)) {
      if (depth === 0) current += c + (header[i + 1] ?? '');
      i++;
      continue;
    }
    if (quoted) {
      current += c;
      if (c === '"') quoted = false;
      continue;
    }
    if (c === '(') {
      depth++;
      continue;
    }
    if (depth > 0) {
      if (c === ')' && --depth === 0) current += ' ';
      continue;
    }
    if (c === '"') quoted = true;
    if (c === ';') {
      parts.push(current);
      current = '';
      continue;
    }
    current += c;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

const METHOD_RE = /^([a-z0-9][a-z0-9_-]*)(?:\/\d+)?\s*=\s*([a-z]+)(?=\s|$)/i;
const PROP_RE = /\s*([^\s=]+)\s*=\s*("(?:[^"\\]|\\.)*"|\S*)/y;

/**
 * Read one resinfo: the method must open the part, so a `dmarc=pass` that
 * appears inside a property value (say an envelope local part in
 * `smtp.mailfrom=`) is never taken for a result.
 */
function parseResinfo(part: string): ResInfo | null {
  const match = METHOD_RE.exec(part);
  if (!match) return null;
  const props: Record<string, string> = {};
  const rest = part.slice(match[0].length);
  PROP_RE.lastIndex = 0;
  let prop: RegExpExecArray | null;
  while ((prop = PROP_RE.exec(rest)) !== null && prop[0].length > 0) {
    const key = prop[1].toLowerCase();
    let value = prop[2];
    if (value.startsWith('"')) value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    if (!(key in props)) props[key] = value;
  }
  return { method: match[1].toLowerCase(), result: match[2].toLowerCase(), props };
}

function parseResinfos(header: string): ResInfo[] {
  return splitResinfo(header)
    .map(parseResinfo)
    .filter((info): info is ResInfo => info !== null);
}

/** The domain of a DKIM identity (`header.i`): `@domain` or `user@domain`. */
function identityDomain(identity: string | undefined): string | undefined {
  const at = identity?.lastIndexOf('@') ?? -1;
  return identity && at >= 0 && at < identity.length - 1 ? identity.slice(at + 1) : undefined;
}

const DMARC_SEVERITY: Record<string, number> = {
  fail: 3,
  permerror: 2,
  temperror: 2,
  none: 1,
  pass: 0,
};

/**
 * Parse Authentication-Results headers into SPF, DKIM, DMARC and iprev
 * results (port of the webmail's parser, 8f7124c87).
 *
 * Pass the headers in message order. The topmost one is the receiving
 * server's own; anything below it may have been written by the sender, so
 * DKIM, DMARC and iprev come from the topmost header only, and the others
 * can only escalate SPF to a failure, never supply a pass. A method counts
 * only where it opens a `;`-separated part, so `dkim=pass` written into a
 * comment or an envelope address is not a result.
 */
export function parseAuthenticationResults(headers: string | readonly string[]): AuthenticationResults {
  const results: AuthenticationResults = {};
  const list = typeof headers === 'string' ? [headers] : headers;
  const perHeader = list.map(parseResinfos);
  const own = perHeader[0] ?? [];
  const foreign = perHeader.slice(1).flat();

  // A single header can carry more than one SPF result when the server
  // evaluates multiple identities (HELO and MAIL FROM). Collect them all so a
  // hard fail on any identity isn't softened to an ambiguous state recorded
  // for another one.
  const severity = (r: string) => SPF_SEVERITY[r as SpfResult] ?? -1;
  const isFailure = (r: string) => severity(r) >= SPF_SEVERITY.temperror;
  const toSpfEntry = (info: ResInfo): SpfEntry => {
    const identity = info.props['smtp.mailfrom'] !== undefined
      ? 'mailfrom'
      : info.props['smtp.helo'] !== undefined ? 'helo' : undefined;
    return {
      result: info.result as SpfResult,
      identity,
      domain: identity ? info.props[`smtp.${identity}`] || undefined : undefined,
    };
  };
  const spfResults: SpfEntry[] = [
    ...own.filter((info) => info.method === 'spf').map(toSpfEntry),
    ...foreign.filter((info) => info.method === 'spf').map(toSpfEntry).filter((e) => isFailure(e.result)),
  ];
  if (spfResults.length > 0) {
    // MAIL FROM is the primary SPF identity. Another identity (HELO) may only
    // escalate the headline to a genuine failure state - a HELO `none` or
    // `neutral` must not downgrade a MAIL FROM `pass`.
    let primary = spfResults.find((e) => e.identity === 'mailfrom') ?? spfResults[0];
    for (const cur of spfResults) {
      if (isFailure(cur.result) && severity(cur.result) > severity(primary.result)) {
        primary = cur;
      }
    }
    results.spf = {
      result: primary.result,
      ...(primary.identity ? { identity: primary.identity } : {}),
      domain: primary.domain,
      ...(spfResults.length > 1 ? { all: spfResults } : {}),
    };
  }

  // A message can carry several signatures (the author's domain and the
  // sending service's). The first one stays the headline; keep them all so
  // a pass further down still counts.
  const dkimResults: DkimEntry[] = own
    .filter((info) => info.method === 'dkim')
    .map((info) => ({
      result: info.result as DkimResult,
      // Some receivers name the signature only by its identity (`header.i`,
      // `@domain` or `user@domain`, RFC 8601 2.7.1); its domain is the signer's.
      domain: info.props['header.d'] ?? identityDomain(info.props['header.i']),
      selector: info.props['header.s'],
    }));
  if (dkimResults.length > 0) {
    results.dkim = {
      ...dkimResults[0],
      ...(dkimResults.length > 1 ? { all: dkimResults } : {}),
    };
  }

  // One DMARC verdict per message; should a header carry several, the most
  // severe stands.
  const dmarc = own
    .filter((info) => info.method === 'dmarc')
    .reduce<ResInfo | undefined>(
      (worst, info) => (!worst || (DMARC_SEVERITY[info.result] ?? -1) > (DMARC_SEVERITY[worst.result] ?? -1) ? info : worst),
      undefined,
    );
  if (dmarc) {
    results.dmarc = {
      result: dmarc.result as DmarcResult,
      domain: dmarc.props['header.from'],
      policy: dmarc.props['policy.dmarc'] as DmarcPolicy | undefined,
    };
  }

  const iprev = own.find((info) => info.method === 'iprev');
  if (iprev) {
    results.iprev = {
      result: iprev.result as 'pass' | 'fail',
      ip: iprev.props['policy.iprev'],
    };
  }

  return results;
}

/** Parse a spam score from X-Spam-Result / X-Spam-Status / X-Spam-Score. */
export function parseSpamScore(header: string): { score: number; status: string } | null {
  // X-Spam-Status: "No, score=-0.25" / Stalwart X-Spam-Result: "ham, score=-0.25"
  const statusMatch = header.match(/^(Yes|No|spam|ham),?\s+score=([-\d.]+)/i);
  if (statusMatch) {
    return {
      status: statusMatch[1].toLowerCase(),
      score: parseFloat(statusMatch[2]),
    };
  }

  const scoreMatch = header.match(/score[=:]?\s*([-\d.]+)/i);
  if (scoreMatch) {
    const score = parseFloat(scoreMatch[1]);
    return {
      score,
      status: score > 5 ? 'spam' : 'ham',
    };
  }

  return null;
}

const SUBMISSION_PROTOCOL_RE = /\bwith\s+(?:UTF8)?(?:E?SMTP|LMTP)S?A\b/i;

/**
 * The host a Received line names as Stalwart's: Stalwart writes
 * `by <hostname> (Stalwart SMTP) with ... id ...` for incoming SMTP/LMTP.
 * Lower case, without a trailing dot.
 */
const STALWART_RECEIVED_RE = /\bby\s+([^\s;()]+)\s+\(Stalwart SMTP\)\s+with\s+[a-z0-9]+\s+id\s+[a-z0-9]+\s*(?:;[^;]*)?$/i;

function stalwartReceivedHost(value: string): string | undefined {
  const host = STALWART_RECEIVED_RE.exec(value)?.[1];
  return host ? host.toLowerCase().replace(/\.$/, '') : undefined;
}

/**
 * The authserv-id an Authentication-Results header opens with (RFC 8601 2.2),
 * lower case and without a version. Undefined when it opens with a result.
 */
export function authservId(value: string | undefined): string | undefined {
  const first = value ? splitResinfo(value)[0] : undefined;
  if (!first || METHOD_RE.test(first)) return undefined;
  const id = first.split(/\s+/)[0].replace(/^"(.*)"$/, '$1').toLowerCase().replace(/\.$/, '');
  return id && !id.includes('=') ? id : undefined;
}

function receivedByAuthservHost(received: string, results: string | undefined): boolean {
  if (SUBMISSION_PROTOCOL_RE.test(received)) return false;
  const host = stalwartReceivedHost(received);
  return host !== undefined && host === authservId(results);
}

function withoutComments(value: string): string {
  const out: string[] = [];
  const opened: number[] = [];
  for (const ch of value) {
    if (ch === '(') {
      opened.push(out.length);
      out.push(ch);
    } else if (ch === ')' && opened.length > 0) {
      out.length = opened.pop() as number;
      out.push(' ');
    } else {
      out.push(ch);
    }
  }
  return out.join('');
}

function receivedClauses(value: string): { from: boolean; by?: string } {
  const end = value.lastIndexOf(';');
  const text = withoutComments(end >= 0 ? value.slice(0, end) : value);
  const by = /(?:^|\s)by\s+([^\s;]+)/i.exec(text)?.[1];
  return {
    from: /^\s*from\s/i.test(text),
    by: by ? by.toLowerCase().replace(/\.$/, '') : undefined,
  };
}

function trustedHop(received: string, trusted: ReadonlySet<string>, ownHost: string | undefined): boolean {
  if (SUBMISSION_PROTOCOL_RE.test(received)) return false;
  const stalwart = stalwartReceivedHost(received);
  if (stalwart !== undefined && (stalwart === ownHost || trusted.has(stalwart))) return true;
  const { from, by } = receivedClauses(received);
  if (!from) return true;
  return by !== undefined && trusted.has(by);
}

function trustedReceipt(received: string, trusted: ReadonlySet<string>): boolean {
  if (SUBMISSION_PROTOCOL_RE.test(received)) return false;
  const { from, by } = receivedClauses(received);
  return from && by !== undefined && trusted.has(by);
}

function resultsOnReceipt(above: readonly string[], results: string, trusted: readonly string[], receipt?: string): boolean {
  const id = authservId(results);
  const list = new Set(trusted);
  if (above.length === 0) {
    return id !== undefined && list.has(id) && receipt !== undefined && trustedReceipt(receipt, list);
  }
  if (above.every((line) => receivedByAuthservHost(line, results))) return true;
  if (id === undefined || !list.has(id)) return false;
  const ownHost = stalwartReceivedHost(above[0]);
  return above.every((line) => trustedHop(line, list, ownHost));
}

/**
 * Whether the topmost Authentication-Results header was written on receipt by
 * the receiving Stalwart or a server in `trusted` (webmail lib/email-headers.ts).
 */
export function authenticationResultsOnReceipt(
  headers: readonly { name: string; value: string }[],
  trusted: readonly string[] = trustedAuthservIds(),
): boolean {
  const index = headers.findIndex((header) => header.name.toLowerCase() === 'authentication-results');
  if (index < 0) return false;
  const above = headers.slice(0, index)
    .filter((header) => header.name.toLowerCase() === 'received')
    .map((header) => header.value);
  const receipt = headers.slice(index + 1).find((header) => header.name.toLowerCase() === 'received')?.value;
  return resultsOnReceipt(above, headers[index].value, trusted, receipt);
}

function receivingServerReceipt(received: string, trusted: ReadonlySet<string>): boolean {
  if (SUBMISSION_PROTOCOL_RE.test(received)) return false;
  return stalwartReceivedHost(received) !== undefined || trustedReceipt(received, trusted);
}

/**
 * All values of `headerName` sitting strictly above the topmost Received line
 * when that Received line records the receiving server taking the message in
 * from outside. Takes headers in message order.
 */
function spamHeadersOnReceipt(
  headers: readonly { name: string; value: string }[] | undefined,
  headerName: string,
  trusted: readonly string[] = trustedAuthservIds(),
): string[] {
  if (!headers || headers.length === 0) return [];
  const receivedIndex = headers.findIndex((header) => header?.name?.toLowerCase() === 'received');
  if (receivedIndex < 0) return [];
  const receipt = headers[receivedIndex]?.value;
  if (!receipt || !receivingServerReceipt(receipt, new Set(trusted))) return [];
  const target = headerName.toLowerCase();
  const out: string[] = [];
  for (let i = 0; i < receivedIndex; i++) {
    const header = headers[i];
    if (header?.name?.toLowerCase() === target && header.value) out.push(header.value);
  }
  return out;
}

/**
 * The value of the topmost `headerName` header when the receiving server wrote
 * it on delivery, or undefined (webmail #2144).
 */
export function spamHeaderOnReceipt(
  headers: readonly { name: string; value: string }[],
  headerName: string,
  trusted: readonly string[] = trustedAuthservIds(),
): string | undefined {
  const target = headerName.toLowerCase();
  const index = headers.findIndex((header) => header?.name?.toLowerCase() === target);
  if (index < 0) return undefined;
  const receivedIndex = headers.findIndex((header) => header?.name?.toLowerCase() === 'received');
  if (receivedIndex < 0 || index > receivedIndex) return undefined;
  const receipt = headers[receivedIndex]?.value;
  if (!receipt || !receivingServerReceipt(receipt, new Set(trusted))) return undefined;
  return headers[index]?.value || undefined;
}

/** List-row receipt check using `header:Received:all` and `header:Authentication-Results:all`. */
export function topAuthenticationResultsOnReceipt(
  received: readonly string[],
  results: readonly string[],
  trusted: readonly string[] = trustedAuthservIds(),
): boolean {
  return received.length > 0 && results.length > 0 && resultsOnReceipt(received.slice(0, 1), results[0], trusted);
}

/** Keyword set on messages imported from a file; their headers were never checked by this server. */
export const IMPORTED_KEYWORD = '$imported';

export function isImportedMessage(email: { keywords?: Record<string, boolean> | null } | undefined): boolean {
  return email?.keywords?.[IMPORTED_KEYWORD] === true;
}

function headersInOrder(headers: unknown): { name: string; value: string }[] | undefined {
  if (!Array.isArray(headers)) return undefined;
  return headers.every((header) => typeof header?.name === 'string' && typeof header?.value === 'string')
    ? headers as { name: string; value: string }[]
    : undefined;
}

export function authenticationResultsEvidence(
  email: { authenticationResultsOnReceipt?: unknown; headers?: unknown } | undefined,
  trusted: readonly string[] = trustedAuthservIds(),
): boolean | undefined {
  if (!email) return undefined;
  if (email.authenticationResultsOnReceipt !== undefined) return email.authenticationResultsOnReceipt === true;
  const headers = headersInOrder(email.headers);
  return headers ? authenticationResultsOnReceipt(headers, trusted) : undefined;
}

export function authenticationResultsUsable(
  email: {
    authenticationResultsOnReceipt?: boolean;
    keywords?: Record<string, boolean> | null;
    headers?: unknown;
  } | undefined,
  trusted: readonly string[] = trustedAuthservIds(),
): boolean {
  if (!email || isImportedMessage(email)) return false;
  return authenticationResultsEvidence(email, trusted) === true;
}

/** Parse Stalwart's X-Spam-AI header: "<category>; p=...; reason=\"...\"". */
export function parseSpamAI(header: string): { verdict: string; explanation: string } | null {
  const parts = header.replace(/\r?\n/g, '').split(';').map((part) => part.trim());
  const category = (parts[0] ?? '').toLowerCase();
  if (!/^[\w.:/@+-]+$/.test(category) || category === 'error') return null;
  const reason = parts.find((part) => /^reason=/i.test(part));
  const words = category.replace(/_/g, ' ');
  return {
    verdict: words.charAt(0).toUpperCase() + words.slice(1),
    explanation: reason ? reason.slice(7).replace(/^"|"$/g, '').replace(/\s+/g, ' ').trim() : '',
  };
}

const AI_VERDICTS_OK = new Set(['LEGITIMATE', 'TRANSACTIONAL', 'NEWSLETTER']);
const AI_VERDICTS_SPAM = new Set(['SPAM', 'PHISHING', 'MALWARE', 'BULK SPAM']);

export function spamVerdictTone(verdict: string): 'ok' | 'spam' | 'warning' {
  const key = verdict.toUpperCase();
  if (AI_VERDICTS_OK.has(key)) return 'ok';
  if (AI_VERDICTS_SPAM.has(key)) return 'spam';
  return 'warning';
}

/** Parse the X-Spam-LLM header: "LEGITIMATE (explanation)" / "SPAM (...)". */
export function parseSpamLLM(header: string): { verdict: string; explanation: string } | null {
  const trimmed = header.trim();
  const match = trimmed.match(/^(LEGITIMATE|SPAM|SUSPICIOUS)\s*\((.+)\)\s*$/i);
  if (match) {
    return {
      verdict: match[1].toUpperCase(),
      explanation: match[2].trim(),
    };
  }
  return null;
}

export interface ListHeaders {
  listId?: string;
  listUnsubscribe?: UnsubscribeUrls;
  /** RFC 8058: present when the http URL accepts a one-click POST. */
  listUnsubscribePost?: string;
  listHelp?: string;
  listPost?: string;
}

/** Extract list headers (List-Unsubscribe, List-Id, ...). */
export function extractListHeaders(headers: Record<string, string | string[]>): ListHeaders {
  const result: ListHeaders = {};
  const first = (key: string): string | undefined => {
    const found = Object.keys(headers).find((k) => k.toLowerCase() === key.toLowerCase());
    if (!found) return undefined;
    const v = headers[found];
    return Array.isArray(v) ? v[0] : v;
  };

  const listId = first('List-Id');
  if (listId) result.listId = listId;

  const unsub = first('List-Unsubscribe');
  if (unsub) {
    const parsed = parseUnsubscribeUrls(unsub);
    if (parsed.preferred) result.listUnsubscribe = parsed;
  }

  const post = first('List-Unsubscribe-Post');
  if (post) result.listUnsubscribePost = post;

  const help = first('List-Help');
  if (help) result.listHelp = help;

  const listPost = first('List-Post');
  if (listPost) result.listPost = listPost;

  return result;
}

export interface EmailHeaderInfo {
  auth?: AuthenticationResults;
  spamScore?: { score: number; status: string } | null;
  spamLLM?: { verdict: string; explanation: string } | null;
  list: ListHeaders;
  /** Bare address from Disposition-Notification-To, when a receipt was requested. */
  readReceiptRequestedBy: string | null;
  /** `<...>`-stripped Message-ID header, for dedupe keys. */
  messageId: string | null;
}

/** Everything the reader derives from a message's raw headers, in one pass. */
export function deriveHeaderInfo(email: Pick<Email, 'headers' | 'messageId'> & { keywords?: Record<string, boolean> | null }): EmailHeaderInfo {
  const headers = email.headers;
  const orderedHeaders = headers ?? [];
  const authHeaders = !isImportedMessage(email) && authenticationResultsOnReceipt(orderedHeaders)
    ? headerValues(headers, 'Authentication-Results')
    : [];
  // Only results written on receipt by the receiving server (or a trusted
  // authserv-id) count; imported files and forged headers yield no verdict.
  const auth = authHeaders.length ? parseAuthenticationResults(authHeaders) : undefined;

  // Same order as the webmail: Stalwart writes its own score into
  // X-Spam-Score, while X-Spam-Status may still carry an upstream server's
  // verdict on forwarded mail. Only headers above the receiving server's
  // topmost Received line count (#2144).
  const spamScore = ['X-Spam-Score', 'X-Spam-Status', 'X-Spam-Result', 'X-Rspamd-Score']
    .flatMap((name) => spamHeadersOnReceipt(orderedHeaders, name))
    .map(parseSpamScore)
    .find((x) => x !== null) ?? null;

  const llmRaw = spamHeaderOnReceipt(orderedHeaders, 'X-Spam-LLM');
  const aiRaw = !llmRaw ? spamHeaderOnReceipt(orderedHeaders, 'X-Spam-AI') : undefined;
  const spamLLM = (llmRaw ? parseSpamLLM(llmRaw) : null) ?? (aiRaw ? parseSpamAI(aiRaw) : null);

  const list = extractListHeaders(headersToRecord(headers));

  const dnt = headerValue(headers, 'Disposition-Notification-To');
  let readReceiptRequestedBy: string | null = null;
  if (dnt) {
    const m = dnt.match(/<([^>]+)>/);
    const addr = (m ? m[1] : dnt).trim();
    readReceiptRequestedBy = addr || null;
  }

  const rawId = email.messageId?.[0] ?? headerValue(headers, 'Message-ID') ?? null;
  const messageId = rawId ? rawId.trim().replace(/^<|>$/g, '') : null;

  return { auth, spamScore, spamLLM, list, readReceiptRequestedBy, messageId };
}

/** Milliseconds between the Date header and delivery, or null when unknown. */
export function deliveryDeltaMs(email: Pick<Email, 'sentAt' | 'receivedAt'>): number | null {
  if (!email.sentAt || !email.receivedAt) return null;
  const sent = Date.parse(email.sentAt);
  const received = Date.parse(email.receivedAt);
  if (Number.isNaN(sent) || Number.isNaN(received)) return null;
  return received - sent;
}

/** "2 h 5 min" style rendering of a positive delta. */
export function formatDelta(ms: number): string {
  const totalMinutes = Math.round(Math.abs(ms) / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days} d`);
  if (hours) parts.push(`${hours} h`);
  if (minutes || parts.length === 0) parts.push(`${minutes} min`);
  return parts.join(' ');
}
