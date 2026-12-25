// "Send now" and "Reschedule" of a held message whose Bcc recipients have
// copies of their own (api/bcc-copies): the copies move along with it.

import { rescheduleScheduledSend, RescheduleLostError, type ScheduledEmail } from '../api/email';
import {
  cancelBccCopies, moveBccCopies, type BccCopy, type HeldBccCopy, type MissedBccCopy,
} from '../api/bcc-copies';
import { jmapClient } from '../api/jmap-client';
import type { EmailAddress } from '../api/types';
import type { ComposeDraftContext } from '../navigation/types';
import type { TranslateFn } from '../stores/locale-store';

type LeadResult = Awaited<ReturnType<typeof rescheduleScheduledSend>>;

export type RescheduleResult = LeadResult & { bccCopies?: HeldBccCopy[]; missedBcc?: MissedBccCopy[] };

/** Copies that go out although the message they belong to is no longer scheduled. */
export class BccCopiesGoOutError extends Error {
  constructor(readonly reason: unknown, readonly recipients: string[]) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = 'BccCopiesGoOutError';
  }
}

/**
 * rescheduleScheduledSend for a message and its copies. `remake` makes the
 * copies again when their uploads aren't known any more; it runs before
 * anything is cancelled, so a key that is missing or stays locked changes
 * nothing.
 */
export async function rescheduleWithCopies(
  item: Pick<ScheduledEmail, 'emailSubmissionId' | 'emailId' | 'identityId' | 'from' | 'to' | 'bccCopies'> & { accountId?: string },
  holdForSeconds: number,
  mailboxId: string | undefined,
  remake?: (recipients: string[]) => Promise<BccCopy[]>,
): Promise<RescheduleResult> {
  const copies = item.bccCopies ?? [];
  if (copies.length === 0) return rescheduleScheduledSend(item, holdForSeconds);
  if (!mailboxId) throw new Error('No Drafts folder');
  const accountId = item.accountId ?? jmapClient.accountId;
  const uploads = new Map(copies.flatMap((c) => (c.blobId ? [[c.recipient, c.blobId] as const] : [])));
  const lost = copies.filter((c) => !uploads.has(c.recipient)).map((c) => c.recipient);
  if (lost.length > 0) {
    if (!remake) throw new Error('The copies for the Bcc recipients are missing');
    for (const c of await remake(lost)) uploads.set(c.recipient, c.blobId);
  }
  try {
    const { lead, held, missed } = await moveBccCopies(
      copies.map((c) => ({ ...c, blobId: uploads.get(c.recipient)! })),
      {
        accountId,
        mailboxId,
        leadEmailId: item.emailId,
        // "Send now" is a 1-second hold, as for the message itself.
        holdUntil: Date.now() + Math.max(1, Math.ceil(holdForSeconds)) * 1000,
      },
      () => rescheduleScheduledSend(item, holdForSeconds),
    );
    return { ...lead, ...(held.length ? { bccCopies: held } : {}), ...(missed.length ? { missedBcc: missed } : {}) };
  } catch (err) {
    // The message is back in Drafts: its copies must not go out without it.
    if (err instanceof RescheduleLostError) {
      const left = await cancelBccCopies(copies, accountId);
      if (left.length > 0) throw new BccCopiesGoOutError(err, left.map((c) => c.recipient));
    }
    throw err;
  }
}

/**
 * The Bcc of a message taken back for editing. `sentTo` are the recipients
 * known from sending it, for an encrypted one: its header has the Bcc list
 * only where the server removes that (crypto/compose-secure). `stillSentTo`
 * got the message although its send was cancelled.
 */
export function restoredBcc(
  draft: Pick<ComposeDraftContext, 'to' | 'cc' | 'bcc' | 'encrypted'>,
  sentTo: readonly EmailAddress[],
  stillSentTo: readonly string[],
): EmailAddress[] | undefined {
  const keyOf = (r: EmailAddress) => r.email.trim().toLowerCase();
  const named = new Set([...(draft.to ?? []), ...(draft.cc ?? []), ...(draft.bcc ?? [])].map(keyOf));
  const unnamed = draft.encrypted ? sentTo.filter((r) => !!keyOf(r) && !named.has(keyOf(r))) : [];
  const out = new Set(stillSentTo.map((r) => r.toLowerCase()));
  if (unnamed.length === 0 && out.size === 0) return draft.bcc;
  return [...(draft.bcc ?? []), ...unnamed].filter((r) => !out.has(keyOf(r)));
}

/** Who of the Bcc recipients did not get their copy, by address. */
export function missedBccNotice(missed: readonly MissedBccCopy[], t: TranslateFn): { title: string; message: string } {
  const names = (list: readonly MissedBccCopy[]) => list.map((m) => (m.reason && !m.unconfirmed ? `${m.recipient} (${m.reason})` : m.recipient)).join(', ');
  const failed = missed.filter((m) => !m.unconfirmed);
  const unconfirmed = missed.filter((m) => m.unconfirmed);
  return {
    title: t('email_composer.recipients_partly_refused_title', 'Not sent to everyone'),
    message: [
      failed.length ? t('email_composer.bcc_not_sent', 'Not sent to these Bcc recipients: {recipients}', { recipients: names(failed) }) : '',
      unconfirmed.length
        ? t('email_composer.bcc_unconfirmed', 'Not confirmed for these Bcc recipients, who may have the message already: {recipients}', { recipients: names(unconfirmed) })
        : '',
    ].filter(Boolean).join('\n\n'),
  };
}

/** The Bcc recipients whose copy could not be cancelled. */
export function bccStillSentMessage(recipients: readonly string[], t: TranslateFn): string {
  return t('email_composer.bcc_not_cancelled', 'These Bcc recipients get the message all the same: {recipients}', { recipients: recipients.join(', ') });
}
