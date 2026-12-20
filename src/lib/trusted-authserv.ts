/**
 * The mail servers, besides the receiving Stalwart, whose
 * Authentication-Results and receipt-boundary spam headers the checks act on
 * (TRUSTED_AUTHSERV_IDS in webmail lib/trusted-authserv.ts).
 */

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normalise(entry: string): string {
  return entry.trim().toLowerCase().replace(/\.$/, '');
}

function entries(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/[\s,]+/);
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  return [];
}

/**
 * The trusted hostnames in a setting value, lower case, without a trailing
 * dot or duplicates. Anything that isn't a hostname (such as `*.example.com`)
 * is dropped.
 */
export function parseTrustedAuthservIds(value: unknown): string[] {
  const ids = entries(value).map(normalise).filter((entry) => HOSTNAME_RE.test(entry));
  return [...new Set(ids)];
}

let trusted: readonly string[] = [];

/** Called when the active account's webmail /api/config is activated or refreshed. */
export function setTrustedAuthservIds(value: unknown): void {
  trusted = parseTrustedAuthservIds(value);
}

/** The configured list; empty until the config has been read, or when none is set. */
export function trustedAuthservIds(): readonly string[] {
  return trusted;
}
