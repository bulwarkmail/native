// Mirrors webmail lib/compose/draft-signature.ts; keep the two in step.
/**
 * Whether a plain-text draft ends with the composer's own signature, kept in
 * `X-Bulwark-Signature` (`end`, `none` or `above:N`). Plain text has no markup to tell
 * the composer's signature from the same closing at the end of a forwarded or
 * quoted mail. A draft without the header (another client's, or one saved
 * before it) is judged by its text, as before.
 */
export const DRAFT_SIGNATURE_HEADER = 'X-Bulwark-Signature';

/** The header as a JMAP create property; nothing for a draft that isn't plain text. */
export function draftSignatureProperty(atEnd: boolean | number | undefined): Record<string, string> {
  if (atEnd === undefined) return {};
  if (typeof atEnd === 'number') {
    return Number.isInteger(atEnd) && atEnd > 0
      ? { [`header:${DRAFT_SIGNATURE_HEADER}:asText`]: `above:${atEnd}` }
      : {};
  }
  return { [`header:${DRAFT_SIGNATURE_HEADER}:asText`]: atEnd ? 'end' : 'none' };
}

/** A number identifies the quote line following the signature. */
export function draftSignatureAtEnd(
  headers: Record<string, string | string[]> | ReadonlyArray<{ name: string; value: string }> | null | undefined,
): boolean | number | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const name = DRAFT_SIGNATURE_HEADER.toLowerCase();
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (h?.name?.toLowerCase() !== name) continue;
      const value = typeof h.value === 'string' ? h.value.trim().toLowerCase() : '';
      if (/^above:[1-9]\d*$/.test(value)) return Number(value.slice(6));
      if (value === 'end') return true;
      if (value === 'none') return false;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    const first = (Array.isArray(value) ? value[0] : value)?.trim().toLowerCase();
    if (first && /^above:[1-9]\d*$/.test(first)) return Number(first.slice(6));
    if (first === 'end') return true;
    if (first === 'none') return false;
  }
  return undefined;
}
