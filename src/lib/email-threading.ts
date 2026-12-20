/**
 * RFC 5322 §3.6.4 reply threading. Port of the webmail's lib/email-threading.ts.
 *
 * Computes the In-Reply-To and References headers an outgoing reply must
 * carry so MUAs can stitch the conversation back together.
 *
 *   In-Reply-To = parent.Message-ID
 *   References  = parent.References (if any) + parent.Message-ID
 *
 * Bare msg-ids only - angle brackets are stripped because JMAP RFC 8621
 * §4.1.2.3 stores Message-IDs without them. The JMAP *object id* of the parent
 * is never a valid msg-id and must not be used here.
 */

import { generateUUID } from './uuid';

export interface ParentThreadingInfo {
  // JMAP RFC 8621 §4.1.2.3 specifies messageId as String[]|null; accept a
  // bare string too for callers that flattened it.
  messageId?: string | string[] | null;
  references?: string[] | null;
}

export interface ReplyThreadingHeaders {
  inReplyTo: string[];
  references: string[];
}

export function stripMessageIdBrackets(id: string): string {
  return id.trim().replace(/^<+/, '').replace(/>+$/, '').trim();
}

/** White space (Unicode line and paragraph separators included) and control characters: C0, DEL, C1. */
// eslint-disable-next-line no-control-regex
const NOT_IN_MESSAGE_ID = /[\s\x00-\x1f\x7f-\x9f]/;

/**
 * Whether a bracket-stripped id may go into In-Reply-To or References. A
 * msg-id (RFC 5322 3.6.4) holds no white space or control character, and the
 * server writes these ids into the header as they are, so an id with one is
 * dropped rather than sent.
 */
export function isThreadingMessageId(id: string): boolean {
  return id !== '' && !NOT_IN_MESSAGE_ID.test(id);
}

export function computeReplyThreadingHeaders(
  parent: ParentThreadingInfo | undefined | null,
): ReplyThreadingHeaders | null {
  const rawId = Array.isArray(parent?.messageId) ? parent.messageId[0] : parent?.messageId;
  const strippedId = rawId ? stripMessageIdBrackets(rawId) : '';
  if (!strippedId) return null;
  const parentId = isThreadingMessageId(strippedId) ? strippedId : '';

  const ancestors = (parent?.references ?? [])
    .map(stripMessageIdBrackets)
    .filter(isThreadingMessageId);
  if (!parentId && ancestors.length === 0) return null;

  // De-dupe while preserving order; the parent's id closes the chain.
  const seen = new Set<string>();
  const references: string[] = [];
  for (const id of parentId ? [...ancestors, parentId] : ancestors) {
    if (seen.has(id)) continue;
    seen.add(id);
    references.push(id);
  }

  return { inReplyTo: parentId ? [parentId] : [], references };
}

/**
 * Message-ID for outgoing mail (bare msg-id, no angle brackets, per RFC 8621
 * §4.1.2.3). Without one the server synthesizes it from its OS hostname,
 * which leaks internal names into headers - an anti-spam signal and an
 * information disclosure. Use the sender's domain instead.
 */
export function generateMessageId(fromEmail: string): string {
  const at = fromEmail.lastIndexOf('@');
  const domain = at > 0 ? fromEmail.slice(at + 1) : 'localhost';
  return `${Date.now().toString(36)}.${generateUUID()}@${domain}`;
}
