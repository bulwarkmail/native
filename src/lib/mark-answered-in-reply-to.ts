import { getThread, patchKeywordsForEmails } from '../api/email';
import { jmapClient } from '../api/jmap-client';
import { requireMethodResult } from '../api/jmap-result';
import { stayInLogin } from './login-guard';
import { earlierUnreadThreadEmailIds, replyKeywordPatch } from './reply-mark-read';

function normalizeMessageId(raw: string): string {
  return raw.trim().replace(/^<+|>+$/g, '').toLowerCase();
}

async function fetchEmailProps(
  ids: string[],
  properties: string[],
  accountIdOverride?: string,
): Promise<Array<Record<string, unknown>>> {
  if (ids.length === 0) return [];
  const accountId = accountIdOverride ?? jmapClient.accountId;
  const res = await jmapClient.request([['Email/get', { accountId, ids, properties }, '0']]);
  const list = requireMethodResult(res, '0', 'Email/get').list as Array<Record<string, unknown>> | undefined;
  return Array.isArray(list) ? list : [];
}

/**
 * Pure matcher for `markAnsweredByInReplyTo`: returns the single non-draft
 * thread candidate whose `messageId` matches `inReplyTo`, or null if missing
 * or ambiguous.
 */
export function matchUniqueInReplyToId(
  candidates: readonly Record<string, unknown>[],
  inReplyTo: readonly string[],
): string | null {
  const targets = new Set(inReplyTo.map(normalizeMessageId).filter(Boolean));
  if (targets.size === 0) return null;
  const matches = candidates.filter((candidate) => {
    const keywords = candidate.keywords as Record<string, boolean> | undefined;
    if (keywords?.$draft) return false;
    const messageIds = candidate.messageId as string[] | null | undefined;
    return Array.isArray(messageIds) && messageIds.some((mid) => typeof mid === 'string' && targets.has(normalizeMessageId(mid)));
  });
  return matches.length === 1 && typeof matches[0].id === 'string' ? matches[0].id : null;
}

/**
 * Flags the parent message (and earlier unread thread messages when
 * `markReadOnReply` is true) when sending a reply draft that carries
 * `inReplyTo` without an explicit `originalEmailId` (#985).
 */
export async function markAnsweredByInReplyTo(
  sentEmailId: string | undefined,
  inReplyTo: readonly string[] | undefined,
  accountIdOverride: string | undefined,
  markReadOnReply: boolean,
): Promise<void> {
  if (!sentEmailId || !inReplyTo?.length) return;
  // Every step stays in the login the message was sent from.
  const stay = stayInLogin(jmapClient);
  try {
    const [sent] = await fetchEmailProps([sentEmailId], ['threadId', 'keywords'], accountIdOverride);
    const sentKeywords = sent?.keywords as Record<string, boolean> | undefined;
    const threadId = typeof sent?.threadId === 'string' && sent.threadId ? sent.threadId : undefined;
    if (!sent || sentKeywords?.$draft || !threadId) return;

    stay();
    const thread = await getThread(threadId, accountIdOverride);
    const candidateIds = (thread.emailIds ?? []).filter((id) => id !== sentEmailId);
    if (candidateIds.length === 0) return;

    stay();
    const candidates = await fetchEmailProps(candidateIds, ['id', 'messageId', 'keywords', 'receivedAt'], accountIdOverride);
    const targetId = matchUniqueInReplyToId(candidates, inReplyTo);
    if (!targetId) return;

    stay();
    await patchKeywordsForEmails([targetId], replyKeywordPatch('$answered', markReadOnReply), accountIdOverride);
    if (markReadOnReply) {
      const target = candidates.find((c) => c.id === targetId);
      const original = {
        id: targetId,
        receivedAt: typeof target?.receivedAt === 'string' ? target.receivedAt : '',
      };
      const earlierIds = earlierUnreadThreadEmailIds(
        original,
        candidates.map((c) => ({
          id: typeof c.id === 'string' ? c.id : '',
          receivedAt: typeof c.receivedAt === 'string' ? c.receivedAt : '',
          keywords: (c.keywords as Record<string, boolean> | undefined) ?? {},
        })).filter((c) => !!c.id),
      );
      if (earlierIds.length > 0) {
        stay();
        await patchKeywordsForEmails(earlierIds, { $seen: true }, accountIdOverride);
      }
    }
  } catch {
    // Best-effort: the message is already sent.
  }
}

/**
 * Marks earlier unread non-draft messages in `originalEmailId`'s thread as
 * `$seen` when replying with `markReadOnReply` enabled (webmail #2005).
 */
export async function markEarlierUnreadInThread(
  originalEmailId: string,
  threadIdHint: string | undefined,
  accountIdOverride: string | undefined,
): Promise<void> {
  const stay = stayInLogin(jmapClient);
  try {
    const [orig] = await fetchEmailProps([originalEmailId], ['threadId', 'receivedAt'], accountIdOverride);
    const threadId = threadIdHint || (typeof orig?.threadId === 'string' ? orig.threadId : undefined);
    const receivedAt = typeof orig?.receivedAt === 'string' ? orig.receivedAt : '';
    if (!threadId || !receivedAt) return;
    stay();
    const thread = await getThread(threadId, accountIdOverride);
    const memberIds = (thread.emailIds ?? []).filter((id) => id !== originalEmailId);
    if (memberIds.length === 0) return;
    stay();
    const members = await fetchEmailProps(memberIds, ['id', 'receivedAt', 'keywords'], accountIdOverride);
    const earlierIds = earlierUnreadThreadEmailIds(
      { id: originalEmailId, receivedAt },
      members.map((m) => ({
        id: typeof m.id === 'string' ? m.id : '',
        receivedAt: typeof m.receivedAt === 'string' ? m.receivedAt : '',
        keywords: (m.keywords as Record<string, boolean> | undefined) ?? {},
      })).filter((m) => !!m.id),
    );
    if (earlierIds.length > 0) {
      stay();
      await patchKeywordsForEmails(earlierIds, { $seen: true }, accountIdOverride);
    }
  } catch {
    // Best-effort: the reply is already out.
  }
}
