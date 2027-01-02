// Sending a message from the offline send queue (see lib/send-queue.ts for
// the state machine and the rule against sending twice).

import { jmapClient } from './jmap-client';
import { destroyEmails, getMailboxes, SendUnconfirmedError, sendEmail, type SendEmailResult } from './email';
import { sendIdentityIn } from './identity';
import { requireMethodResult } from './jmap-result';
import { SUBMISSION_ONLY_USING } from './submissions';
import type { Identity, Mailbox } from './types';
import { sendTargetFor, type SendTarget } from '../lib/compose-send-account';
import { stayInLogin } from '../lib/login-guard';
import { isTransientNetworkError } from '../lib/network-error';
import { supportsSubmissionExtension } from '../lib/submission-options';
import { stripMessageIdBrackets } from '../lib/email-threading';
import { classifySendFailure, holdForScheduled, verdictFromCopies, type FoundCopy, type QueuedSend, type QueuedSendPayload } from '../lib/send-queue';

/** How far before the queueing a copy can be dated (the server's clock may differ). */
const CLOCK_SKEW_MS = 10 * 60_000;
/** Messages filed in Sent and Drafts since the queueing that are compared at a time. */
const LOOKUP_PAGE = 200;
/** Pages read before the lookup gives up without an answer. */
const LOOKUP_MAX_PAGES = 25;

/**
 * The messages in the given folders of `accountId` whose Message-ID is
 * `messageId`, filed since `since` (ms). Not a header search: Stalwart
 * answers `{ header: ['Message-ID', …] }` from its full-text index, which
 * lags behind (0.16.27 and 1.0.1 found nothing seconds after the send), so
 * the folders' recent messages are read and compared instead, page by page to
 * the end: the copy is among the oldest, and a server may give fewer than asked
 * for. Throws when there are too many to tell.
 */
export async function findCopiesByMessageId(
  messageId: string,
  opts: { accountId?: string; mailboxIds?: string[]; since: number },
): Promise<FoundCopy[]> {
  const id = stripMessageIdBrackets(messageId);
  const mailboxIds = opts.mailboxIds?.filter(Boolean);
  if (!id || (mailboxIds && mailboxIds.length === 0)) return [];
  const account = opts.accountId ?? jmapClient.accountId;
  const after = { after: new Date(opts.since - CLOCK_SKEW_MS).toISOString() };
  const filter = mailboxIds
    ? {
      operator: 'AND',
      conditions: [
        after,
        mailboxIds.length === 1
          ? { inMailbox: mailboxIds[0] }
          : { operator: 'OR', conditions: mailboxIds.map((m) => ({ inMailbox: m })) },
      ],
    }
    : after;
  const stay = stayInLogin(jmapClient);
  const limit = Math.min(LOOKUP_PAGE, jmapClient.getMaxObjectsInGet?.() ?? LOOKUP_PAGE);
  const copies: FoundCopy[] = [];
  let position = 0;
  for (let page = 0; page < LOOKUP_MAX_PAGES; page++) {
    stay();
    const res = await jmapClient.request([
      ['Email/query', {
        accountId: account,
        filter,
        sort: [{ property: 'receivedAt', isAscending: false }],
        position,
        limit,
        calculateTotal: true,
      }, '0'],
      ['Email/get', {
        accountId: account,
        '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' },
        properties: ['id', 'keywords', 'messageId'],
      }, '1'],
    ]);
    const query = requireMethodResult(res, '0', 'Email/query');
    const list = (requireMethodResult(res, '1', 'Email/get').list ?? []) as Array<{
      id: string; keywords?: Record<string, boolean>; messageId?: string[] | null;
    }>;
    for (const e of list) {
      if (!(e.messageId ?? []).some((m) => stripMessageIdBrackets(m) === id)) continue;
      if (!copies.some((c) => c.id === e.id)) copies.push({ id: e.id, keywords: e.keywords ?? {} });
    }
    const got = ((query.ids as string[] | undefined) ?? []).length;
    position += got;
    if (got === 0 || (got < limit && typeof query.total === 'number' && position >= query.total)) return copies;
  }
  // A copy that went out answers it; without one it may be further on.
  if (copies.some((c) => !c.keywords?.$draft)) return copies;
  throw new Error('Too many messages to tell whether this one was already sent');
}

export type QueuedSendOutcome =
  | { kind: 'sent'; result: SendEmailResult; accountId?: string }
  /** An earlier attempt went out; nothing was sent now. */
  | { kind: 'alreadySent'; accountId?: string };

/** The account and folders a queued message goes through, as the composer works them out. */
async function queuedSendTarget(send: QueuedSend, mailboxes: Mailbox[]) {
  const p = send.payload;
  const target = p.lookUpIds
    ? await lookedUpTarget(p)
    : await sendTargetFor(p.identity, p.fromEmail, mailboxes, { strict: true });
  return {
    target,
    accountId: target.accountId ?? jmapClient.accountId,
    draftAccountId: p.draftAccountId ?? jmapClient.accountId,
    sentMailboxId: target.sentMailboxId ?? p.sentMailboxId,
    draftsMailboxId: target.accountId || p.lookUpIds ? target.draftsMailboxId : p.draftsMailboxId,
  };
}

/**
 * The target of a message whose server may have changed: identity and folders
 * as the server has them now. `identityId` is empty when it has none for the
 * address: such a message can be taken back, but not sent (assertSendable).
 */
export async function lookedUpTarget(p: Pick<QueuedSendPayload, 'identity' | 'fromEmail'>): Promise<SendTarget> {
  const own = jmapClient.accountId;
  const identity = await sendIdentityIn(own, p.identity.email, true) ?? await sendIdentityIn(own, p.fromEmail, true);
  return sendTargetFor({ ...p.identity, id: identity?.id ?? '' } as Identity, p.fromEmail, await getMailboxes(), { strict: true });
}

export function assertSendable(target: SendTarget, fromEmail: string): void {
  if (!target.identityId) throw new Error(`No identity for ${fromEmail}`);
  if (!target.sentMailboxId) throw new Error('No Sent folder');
}

type Resolved = Awaited<ReturnType<typeof queuedSendTarget>>;

type EarlierAttempt =
  | { copyId: string; heldId?: string }
  | { ambiguous: true };

/**
 * Whether an earlier, unanswered attempt at `send` went out. Searches across
 * all folders (a sent copy may already have been moved to Archive) and checks
 * EmailSubmission records for `$draft` copies (a submission can succeed while
 * its filing update fails). When `takingBack` is false, an unsubmitted `$draft`
 * copy is ambiguous (its submission record may have been pruned) and throws
 * `SendUnconfirmedError` rather than resending automatically; an explicit
 * take-back may still recover locally after a complete lookup finds no live
 * submission.
 */
async function earlierAttempt(
  send: QueuedSend,
  r: Resolved,
  stay: () => void,
  takingBack = false,
): Promise<EarlierAttempt | undefined> {
  const p = send.payload;
  const copies = await findCopiesByMessageId(p.outgoing.messageId!, {
    accountId: r.target.accountId,
    since: send.createdAt,
  });
  // The autosaved draft lives in this account only when the draft did.
  const draftHere = p.draftId && r.draftAccountId === r.accountId ? p.draftId : undefined;
  const verdict = verdictFromCopies(copies, draftHere);
  if (verdict.kind === 'resend') return undefined;
  const otherIds = copies.filter((c) => c.id !== draftHere).map((c) => c.id);
  let copyId = verdict.kind === 'sent' ? verdict.copyId : undefined;
  let heldId: string | undefined;
  if (verdict.kind === 'check' || takingBack) {
    stay();
    const sub = await submissionForCopies(r.accountId, otherIds);
    if (sub) {
      if (sub.undoStatus === 'pending') {
        copyId = sub.emailId!;
        heldId = sub.id;
      } else if (!copyId) {
        copyId = sub.emailId!;
      }
    }
    if (!copyId) {
      if (takingBack) return { ambiguous: true };
      throw new SendUnconfirmedError();
    }
  }
  if (p.draftId && p.draftId !== copyId) {
    // The send went out but its answer was lost, so the old draft it would
    // have removed is still there.
    try {
      stay();
      await destroyEmails([p.draftId], r.draftAccountId);
    } catch (err) {
      console.warn('[send-queue] could not remove the draft of a sent message', err);
    }
  }
  return { copyId: copyId!, heldId };
}

/**
 * What taking back a queued message finds on the server:
 * - `notSent`: no earlier attempt reached it (or none was looked up; with
 *   `unconfirmed`, another `$draft` copy exists without a live submission
 *   record, so a pruned submission cannot be ruled out).
 * - `held`: an earlier attempt did, as a send held for later (a "send
 *   later", or the undo-send delay) that the server still holds; the caller
 *   cancels `emailSubmissionId` in `accountId` and decides where the copy
 *   `emailId` goes.
 * - `released`: an earlier attempt did, and the server already let it go.
 */
export type QueuedSendTakeBack =
  | { kind: 'notSent'; unconfirmed?: boolean }
  | { kind: 'held'; accountId: string; emailId: string; emailSubmissionId: string }
  | { kind: 'released' };

/**
 * Before a queued message is taken back (moved to Drafts or discarded): a
 * message no attempt reached the server with is never looked up. One that
 * went out is looked for among the submissions of its account, so a held one
 * can still be cancelled.
 */
export async function takeBackQueuedSend(send: QueuedSend, mailboxes: Mailbox[]): Promise<QueuedSendTakeBack> {
  if (!send.maybeSent || !send.payload.outgoing.messageId) return { kind: 'notSent' };
  const stay = stayInLogin(jmapClient);
  const resolved = await queuedSendTarget(send, mailboxes);
  stay();
  const found = await earlierAttempt(send, resolved, stay, true);
  if (!found) return { kind: 'notSent' };
  if ('ambiguous' in found) return { kind: 'notSent', unconfirmed: true };
  return found.heldId
    ? { kind: 'held', accountId: resolved.accountId, emailId: found.copyId, emailSubmissionId: found.heldId }
    : { kind: 'released' };
}

async function submissionForCopies(accountId: string, emailIds: string[]) {
  // EmailSubmission/query by emailIds finds it on 0.16.27 and 1.0.1.
  const res = await jmapClient.request([
    ['EmailSubmission/query', { accountId, filter: { emailIds }, calculateTotal: true }, '0'],
    ['EmailSubmission/get', {
      accountId,
      '#ids': { resultOf: '0', name: 'EmailSubmission/query', path: '/ids' },
      properties: ['id', 'emailId', 'undoStatus'],
    }, '1'],
  ], SUBMISSION_ONLY_USING);
  const query = requireMethodResult(res, '0', 'EmailSubmission/query');
  const ids = query.ids;
  if (!Array.isArray(ids)) throw new SendUnconfirmedError();
  const list = (requireMethodResult(res, '1', 'EmailSubmission/get').list ?? []) as Array<{
    id: string; emailId?: string; undoStatus?: string;
  }>;
  const matches = list.filter((sub) => sub.emailId && emailIds.includes(sub.emailId));
  const pending = matches.find((sub) => sub.undoStatus === 'pending');
  if (pending) return pending;
  const complete = list.length >= ids.length && (typeof query.total !== 'number' || query.total <= ids.length);
  if (!complete) throw new SendUnconfirmedError();
  return matches.find((sub) => sub.undoStatus === 'final');
}

// What runs before the message leaves. A server that refuses it says nothing
// about an earlier attempt, so the message counts as unconfirmed and is looked
// for again before the next one.
async function beforeSending<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (classifySendFailure(err, isTransientNetworkError) !== 'refused') throw err;
    throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { name: 'SendUnconfirmedError' });
  }
}

export async function runQueuedSend(send: QueuedSend, mailboxes: Mailbox[], now = Date.now()): Promise<QueuedSendOutcome> {
  const p = send.payload;
  // The message goes out through the login it was queued in, or waits: its
  // identity and folder ids name others in another account.
  const stay = stayInLogin(jmapClient);
  const resolved = await beforeSending(async () => {
    const found = await queuedSendTarget(send, mailboxes);
    if (p.lookUpIds) assertSendable(found.target, p.fromEmail);
    return found;
  });
  stay();
  const { target, sentMailboxId, draftsMailboxId } = resolved;

  if (send.maybeSent && p.outgoing.messageId) {
    const verdict = await beforeSending(() => earlierAttempt(send, resolved, stay));
    if (verdict) return { kind: 'alreadySent', accountId: target.accountId };
  }

  stay();
  const result = await sendEmail(
    p.outgoing,
    target.identityId,
    sentMailboxId,
    holdForScheduled(p.scheduledAt, now),
    {
      draftsMailboxId,
      draftId: p.draftId,
      draftAccountId: p.draftId ? resolved.draftAccountId : undefined,
      accountId: target.accountId,
      // Only what the submitting account offers, as the composer does.
      requestDsn: !!p.requestDsn && supportsSubmissionExtension('DSN', target.accountId),
      requireTls: !!p.requireTls && supportsSubmissionExtension('REQUIRETLS', target.accountId),
    },
  );
  return { kind: 'sent', result, accountId: target.accountId };
}
