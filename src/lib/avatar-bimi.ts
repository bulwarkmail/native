// BIMI sender logos (webmail components/ui/avatar.tsx, lib/email-headers.ts
// brandIndicatorDomain, app/api/bimi/route.ts). The logo comes from the
// webmail the account signed in through: GET <webmail>/api/bimi?domain=<From
// domain> answers it as a PNG, or a 1x1 transparent PNG when the domain has
// none. The webmail caches its answers (6 h for a logo, 1 h for none); a
// domain without a logo is also remembered here for the session.

import type { Email } from '../api/types';
import { toAsciiDomain } from './idn';
import {
  LIST_AUTH_RESULTS_PROPERTY,
  LIST_RECEIVED_PROPERTY,
  authenticationResultsOnReceipt,
  headerValues,
  isAuthenticationSpoofed,
  isImportedMessage,
  parseAuthenticationResults,
  topAuthenticationResultsOnReceipt,
  type AuthenticationResults,
} from './email-headers';

function domainOf(address: string): string | undefined {
  const domain = address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase().replace(/\.$/, '');
  return /^[^\s<>@]+\.[^\s<>@]+$/.test(domain) ? domain : undefined;
}

/** The Authentication-Results of a message only when written on receipt (not imported). */
function authenticationResultsOf(
  email: Pick<Email, 'headers' | 'from'> & { keywords?: Record<string, boolean> | null },
): { auth?: AuthenticationResults; hasRaw: boolean } {
  if (isImportedMessage(email)) return { hasRaw: true };
  if (email.headers) {
    const values = headerValues(email.headers, 'Authentication-Results');
    if (values.length === 0) return { hasRaw: false };
    if (!authenticationResultsOnReceipt(email.headers)) return { hasRaw: true };
    return { auth: parseAuthenticationResults(values), hasRaw: true };
  }
  const rawAuth = (email as { [LIST_AUTH_RESULTS_PROPERTY]?: unknown })[LIST_AUTH_RESULTS_PROPERTY];
  const values = Array.isArray(rawAuth) ? rawAuth.filter((value): value is string => typeof value === 'string') : [];
  if (values.length === 0) return { hasRaw: false };
  const rawReceived = (email as { [LIST_RECEIVED_PROPERTY]?: unknown })[LIST_RECEIVED_PROPERTY];
  const received = Array.isArray(rawReceived) ? rawReceived.filter((value): value is string => typeof value === 'string') : [];
  if (!topAuthenticationResultsOnReceipt(received, values)) return { hasRaw: true };
  return { auth: parseAuthenticationResults(values), hasRaw: true };
}

/** Cache of verified outside-sender brand domains, scoped by login + sender address. */
const verifiedSenderDomains = new Map<string, string>();

function senderCacheKey(loginKey: string, senderEmail: string): string {
  return `${loginKey}\0${senderEmail.trim().toLowerCase()}`;
}

export function rememberVerifiedBrandSender(loginKey: string | null | undefined, senderEmail: string | null | undefined, domain: string): void {
  if (!loginKey || !senderEmail || !domain) return;
  verifiedSenderDomains.set(senderCacheKey(loginKey, senderEmail), domain);
}

export function verifiedBrandDomainForSender(loginKey: string | null | undefined, senderEmail: string | null | undefined): string | undefined {
  if (!loginKey || !senderEmail) return undefined;
  return verifiedSenderDomains.get(senderCacheKey(loginKey, senderEmail));
}

export function clearVerifiedBrandSenders(loginKey?: string): void {
  if (!loginKey) {
    verifiedSenderDomains.clear();
    return;
  }
  const prefix = `${loginKey}\0`;
  for (const key of verifiedSenderDomains.keys()) {
    if (key.startsWith(prefix)) verifiedSenderDomains.delete(key);
  }
}

export function brandIndicatorDomain(
  email: (Pick<Email, 'headers' | 'from'> & { keywords?: Record<string, boolean> | null }) | undefined,
  internalDomains: readonly string[] = [],
  loginKey?: string | null,
): string | undefined {
  if (!email || isImportedMessage(email)) return undefined;
  const fromEmail = email.from?.[0]?.email ?? undefined;
  if (!fromEmail) return undefined;
  const { auth, hasRaw } = authenticationResultsOf(email);
  if (!auth) {
    if (hasRaw) {
      // Untrusted/unverified header on a list row may still use a pass cached
      // from opening an earlier verified message from this sender in the same login.
      return !email.headers ? verifiedBrandDomainForSender(loginKey, fromEmail) : undefined;
    }
    const domain = domainOf(fromEmail);
    if (!domain) return undefined;
    const ascii = toAsciiDomain(domain) ?? domain;
    if (internalDomains.some((entry) => ascii === entry || ascii.endsWith(`.${entry}`))) return domain;
    return verifiedBrandDomainForSender(loginKey, fromEmail);
  }
  if (!auth.dmarc || auth.dmarc.result !== 'pass') return undefined;
  const domain = domainOf(fromEmail);
  if (!domain || isAuthenticationSpoofed(auth)) return undefined;
  const checked = auth.dmarc.domain ? domainOf(`@${auth.dmarc.domain}`) : domain;
  if (checked !== domain) return undefined;
  if (email.headers && loginKey) rememberVerifiedBrandSender(loginKey, fromEmail, domain);
  return domain;
}

/** The logo URL on the account's webmail; null without a usable webmail address. */
export function bimiLogoUrl(webmailUrl: string | null | undefined, domain: string): string | null {
  const base = webmailUrl?.trim().replace(/\/+$/, '');
  if (!base || !/^https?:\/\/[^/]/i.test(base)) return null;
  return `${base}/api/bimi?domain=${encodeURIComponent(domain)}`;
}

/**
 * Whether the avatar of `email` may show the BIMI logo of `brandDomain`
 * (webmail Avatar showBrand): only under the sender favicon switch, only for
 * the address shown (a thread row may show another participant than the
 * message whose DMARC pass named the domain), and only from a webmail.
 */
export function showBrandLogo(options: {
  senderFavicons: boolean;
  email: string | null | undefined;
  brandDomain: string | null | undefined;
  webmailUrl: string | null | undefined;
}): boolean {
  const { senderFavicons, email, brandDomain, webmailUrl } = options;
  if (!senderFavicons || !brandDomain || !email) return false;
  if (domainOf(email) !== brandDomain) return false;
  const url = bimiLogoUrl(webmailUrl, brandDomain);
  return url !== null && !failedBrandLogos.has(url);
}

// Logos that didn't load or answered "no logo", for the session.
const failedBrandLogos = new Set<string>();

export function markBrandLogoFailed(url: string): void {
  failedBrandLogos.add(url);
}

export function hasBrandLogoFailed(url: string): boolean {
  return failedBrandLogos.has(url);
}

/** The webmail's "no logo" answer is a 1x1 transparent PNG. */
export function isNoLogoImage(size: { width?: number; height?: number } | null | undefined): boolean {
  return !!size && typeof size.width === 'number' && size.width <= 1;
}

export function resetBrandLogosForTests(): void {
  failedBrandLogos.clear();
  verifiedSenderDomains.clear();
}
