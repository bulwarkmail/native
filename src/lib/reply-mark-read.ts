import type { Email } from '../api/types';

/**
 * Builds the keyword patch applied to a message after replying or forwarding.
 * Replying marks the original read too when `markReadOnReply` is on, even when
 * `markAsReadDelay === -1` (webmail #1756).
 */
export function replyKeywordPatch(
  keyword: '$answered' | '$forwarded',
  markReadOnReply: boolean,
): Record<string, boolean> {
  return markReadOnReply ? { [keyword]: true, $seen: true } : { [keyword]: true };
}

/**
 * Returns IDs of earlier unread, non-draft messages in the same thread so
 * replying marks the conversation's earlier unread messages read too (webmail #2005).
 */
export function earlierUnreadThreadEmailIds(
  original: Pick<Email, 'id' | 'receivedAt'>,
  members: readonly Pick<Email, 'id' | 'receivedAt' | 'keywords'>[],
): string[] {
  const originalTime = Date.parse(original.receivedAt);
  const out: string[] = [];
  for (const m of members) {
    if (m.id === original.id) continue;
    if (m.keywords?.$draft || m.keywords?.$seen) continue;
    const memberTime = Date.parse(m.receivedAt);
    if (!Number.isNaN(originalTime) && !Number.isNaN(memberTime) && memberTime <= originalTime) {
      out.push(m.id);
    }
  }
  return out;
}
