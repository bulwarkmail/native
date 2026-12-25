// An encrypted message names the keys it is encrypted to, so each Bcc
// recipient gets a message of their own: encrypted to them and the sender,
// submitted for them alone. The message for To and Cc goes first and is the
// one in Sent (sendEmail); these copies follow once the server has taken it.
//
// A copy is added to Drafts for its submission and removed with it, so none
// stays behind. A held copy names the message it belongs to in its envelope
// (ENVID), which is how Scheduled finds it again on any device.

import { jmapClient } from './jmap-client';
import { batched, jmapErrorType, requireMethodResult } from './jmap-result';
import {
  destroyEmailSubmissions, isStalwartAccount, makeRoomForSubmission, refusedRecipients, SUBMISSION_ONLY_USING,
} from './submissions';
import { CAPABILITIES } from './types';
import type { Email, EmailAddress } from './types';
import { stayInLogin } from '../lib/login-guard';
import { submissionEnvelopeParameters, supportsSubmissionExtension } from '../lib/submission-options';

const USING = [CAPABILITIES.CORE, CAPABILITIES.MAIL, CAPABILITIES.SUBMISSION];
const PER_REQUEST = 20;
const LEAD_MARK = 'bulwark-bcc.';
/** How far apart a message and its copies can be due, for a server without the DSN extension. */
const SAME_TIME_MS = 2 * 60_000;

/** The message for one Bcc recipient, uploaded and ready to send. */
export interface BccCopy {
  recipient: string;
  blobId: string;
}

/** A copy the server holds for later. */
export interface HeldBccCopy {
  recipient: string;
  emailSubmissionId: string;
  identityId: string;
  mailFrom: string;
  sendAt?: string;
  requestDsn?: boolean;
  requireTls?: boolean;
  /** The upload it was made from; unknown for one read from the server. */
  blobId?: string;
}

/** A Bcc recipient whose copy did not go out. */
export interface MissedBccCopy {
  recipient: string;
  /** The server's reply. */
  reason?: string;
  /** The server's answer is missing: the copy may have gone out. */
  unconfirmed?: boolean;
}

export interface BccCopyResult {
  held: HeldBccCopy[];
  missed: MissedBccCopy[];
}

export interface BccCopySend {
  accountId: string;
  /** Where a copy lies until it is submitted: Drafts, or Sent without one. */
  mailboxId: string;
  /** The message in Sent the copies belong to. */
  leadEmailId?: string;
  /** When the copies go out (epoch ms); at once without. */
  holdUntil?: number;
  /** Throws once the app serves another login. */
  stay?: () => void;
}

type CopyToSend = BccCopy & Pick<HeldBccCopy, 'identityId' | 'mailFrom' | 'requestDsn' | 'requireTls'>;
type ImportedCopy = CopyToSend & { emailId: string };

interface SetError {
  type?: string;
  description?: string;
}

const reasonOf = (err: SetError | undefined) => err?.description || err?.type;
const messageOf = (err: unknown) => (err instanceof Error ? err.message : undefined);
/** Method errors that leave open whether the server did what it was asked. */
const NO_ANSWER = new Set(['missingResponse', 'unexpectedMethod', 'serverPartialFail']);
const inSet = () => Math.max(1, Math.min(PER_REQUEST, jmapClient.getMaxObjectsInSet()));

async function destroyCopies(ids: string[], accountId: string, stay: () => void): Promise<void> {
  for (const slice of batched(ids, inSet())) {
    try {
      stay();
      await jmapClient.request([['Email/set', { accountId, destroy: slice }, '0']]);
    } catch (err) {
      console.warn('[bcc-copies] could not remove submitted copies:', err);
    }
  }
}

async function importCopies(copies: CopyToSend[], send: BccCopySend, stay: () => void): Promise<{ imported: ImportedCopy[]; missed: MissedBccCopy[] }> {
  const imported: ImportedCopy[] = [];
  const missed: MissedBccCopy[] = [];
  for (const slice of batched(copies, inSet())) {
    try {
      stay();
      const res = await jmapClient.request([['Email/import', {
        accountId: send.accountId,
        emails: Object.fromEntries(slice.map((c, i) => [`c${i}`, {
          blobId: c.blobId, mailboxIds: { [send.mailboxId]: true }, keywords: { $seen: true, $draft: true },
        }])),
      }, '0']]);
      const body = requireMethodResult(res, '0', 'Email/import');
      slice.forEach((c, i) => {
        const emailId = body.created?.[`c${i}`]?.id as string | undefined;
        if (emailId) imported.push({ ...c, emailId });
        else missed.push({ recipient: c.recipient, reason: reasonOf(body.notCreated?.[`c${i}`]) });
      });
    } catch (err) {
      // Nothing was submitted yet, whatever became of the import.
      missed.push(...slice.map((c) => ({ recipient: c.recipient, reason: messageOf(err) })));
    }
  }
  return { imported, missed };
}

async function submitImported(copies: ImportedCopy[], send: BccCopySend, stay: () => void): Promise<BccCopyResult> {
  const { accountId } = send;
  const held: HeldBccCopy[] = [];
  const missed: MissedBccCopy[] = [];
  const mark = send.holdUntil !== undefined && send.leadEmailId && supportsSubmissionExtension('DSN', accountId)
    ? { ENVID: `${LEAD_MARK}${send.leadEmailId}` }
    : {};

  const submit = async (slice: ImportedCopy[], again: boolean): Promise<void> => {
    let body: Record<string, any>;
    const left = new Set(slice.map((c) => c.emailId));
    try {
      stay();
    } catch (err) {
      missed.push(...slice.map((c) => ({ recipient: c.recipient, reason: messageOf(err) })));
      return;
    }
    try {
      const seconds = send.holdUntil === undefined ? 0 : Math.max(1, Math.ceil((send.holdUntil - Date.now()) / 1000));
      const res = await jmapClient.request([['EmailSubmission/set', {
        accountId,
        create: Object.fromEntries(slice.map((c, i) => {
          const parameters = submissionEnvelopeParameters(c, seconds);
          const mailFrom = { ...parameters.mailFrom, ...mark };
          return [`s${i}`, {
            emailId: c.emailId,
            identityId: c.identityId,
            envelope: {
              mailFrom: { email: c.mailFrom, ...(Object.keys(mailFrom).length ? { parameters: mailFrom } : {}) },
              rcptTo: [{ email: c.recipient, ...(Object.keys(parameters.rcptTo).length ? { parameters: parameters.rcptTo } : {}) }],
            },
          }];
        })),
        onSuccessDestroyEmail: slice.map((_, i) => `#s${i}`),
      }, '0']], USING);
      body = requireMethodResult(res, '0', 'EmailSubmission/set');
      for (const [name, answer] of res.methodResponses) {
        if (name === 'Email/set') for (const id of (answer.destroyed ?? []) as string[]) left.delete(id);
      }
    } catch (err) {
      const type = jmapErrorType(err);
      const answered = !!type && !NO_ANSWER.has(type);
      missed.push(...slice.map((c) => ({ recipient: c.recipient, reason: messageOf(err), ...(answered ? {} : { unconfirmed: true }) })));
      await destroyCopies([...left], accountId, stay);
      return;
    }

    const taken: Array<{ copy: ImportedCopy; id: string; sendAt?: string }> = [];
    const noRoom: ImportedCopy[] = [];
    slice.forEach((copy, i) => {
      const created = body.created?.[`s${i}`] as { id?: string; sendAt?: string } | undefined;
      const refused = body.notCreated?.[`s${i}`] as SetError | undefined;
      if (created?.id) taken.push({ copy, id: created.id, sendAt: created.sendAt });
      else if (refused?.type === 'overQuota' && again) noRoom.push(copy);
      else missed.push({ recipient: copy.recipient, ...(refused ? { reason: reasonOf(refused) } : { unconfirmed: true }) });
    });

    // A recipient the server refused at once is lost without a bounce.
    const dead = new Map<string, string | undefined>();
    if (taken.length > 0) {
      try {
        const res = await jmapClient.request(
          [['EmailSubmission/get', { accountId, ids: taken.map((c) => c.id), properties: ['id', 'deliveryStatus'] }, '0']],
          SUBMISSION_ONLY_USING,
        );
        for (const record of requireMethodResult(res, '0', 'EmailSubmission/get').list as Array<{ id: string }>) {
          const delivery = refusedRecipients(['EmailSubmission/get', { list: [record] }, '0']);
          if (delivery.all) dead.set(record.id, delivery.recipients[0]?.smtpReply);
        }
      } catch (err) {
        console.warn('[bcc-copies] delivery status unavailable:', err);
      }
    }
    for (const { copy, id, sendAt } of taken) {
      const { emailId: _emailId, ...rest } = copy;
      if (dead.has(id)) missed.push({ recipient: copy.recipient, reason: dead.get(id) });
      else if (send.holdUntil !== undefined) held.push({ ...rest, emailSubmissionId: id, sendAt });
    }
    // As after any send: a record that can't be cancelled only takes up room.
    const done = send.holdUntil === undefined ? taken.map((c) => c.id) : [...dead.keys()];
    if (done.length > 0 && isStalwartAccount(accountId)) {
      try {
        stay();
        await destroyEmailSubmissions(done, accountId);
      } catch { /* another login: the prune gets to them */ }
    }

    for (const copy of noRoom) left.delete(copy.emailId);
    if (left.size > 0) await destroyCopies([...left], accountId, stay);
    if (noRoom.length > 0) {
      await makeRoomForSubmission(accountId);
      await submit(noRoom, false);
    }
  };

  for (const slice of batched(copies, inSet())) await submit(slice, true);
  return { held, missed };
}

/**
 * Submit the copies of a message the server has taken. Never rejects: the
 * message itself is out, so what failed is reported per recipient. Nothing
 * is tried twice unless the server said it did not take it.
 */
export async function sendBccCopies(copies: CopyToSend[], send: BccCopySend): Promise<BccCopyResult> {
  const stay = send.stay ?? stayInLogin(jmapClient);
  const { imported, missed } = await importCopies(copies, send, stay);
  const result = await submitImported(imported, send, stay);
  return { held: result.held, missed: [...missed, ...result.missed] };
}

/** Cancel held copies. Resolves with the ones that go out, or went out, all the same. */
export async function cancelBccCopies(copies: readonly HeldBccCopy[], accountId: string): Promise<HeldBccCopy[]> {
  const stay = stayInLogin(jmapClient);
  const canceled = new Set<string>();
  for (const slice of batched([...copies], inSet())) {
    const ids = slice.map((c) => c.emailSubmissionId);
    try {
      stay();
      const res = await jmapClient.request([['EmailSubmission/set', {
        accountId, update: Object.fromEntries(ids.map((id) => [id, { undoStatus: 'canceled' }])),
      }, '0']], SUBMISSION_ONLY_USING);
      const updated = requireMethodResult(res, '0', 'EmailSubmission/set').updated ?? {};
      for (const id of ids) if (id in updated) canceled.add(id);
    } catch (err) {
      console.warn('[bcc-copies] cancel failed:', err);
      // The answer may be all that is missing.
      try {
        stay();
        const res = await jmapClient.request(
          [['EmailSubmission/get', { accountId, ids, properties: ['id', 'undoStatus'] }, '0']], SUBMISSION_ONLY_USING,
        );
        const list = requireMethodResult(res, '0', 'EmailSubmission/get').list as Array<{ id: string; undoStatus?: string }>;
        for (const s of list) if (s.undoStatus === 'canceled') canceled.add(s.id);
      } catch { /* they count as going out */ }
    }
  }
  if (canceled.size > 0) {
    try {
      stay();
      await destroyEmailSubmissions([...canceled], accountId);
    } catch { /* another login: the prune gets to them */ }
  }
  return copies.filter((c) => !canceled.has(c.emailSubmissionId));
}

/**
 * Move held copies to another time, once `moveLead` has moved the message
 * itself. Rejects before anything moved when a copy can't be made again. One
 * that can't be cancelled any more keeps its old time and counts as
 * unconfirmed: a second one might reach the recipient twice.
 */
export async function moveBccCopies<T>(
  copies: Array<HeldBccCopy & { blobId: string }>,
  send: BccCopySend,
  moveLead: () => Promise<T>,
): Promise<{ lead: T } & BccCopyResult> {
  const stay = send.stay ?? stayInLogin(jmapClient);
  const { imported, missed: notMade } = await importCopies(copies, send, stay);
  let lead: T;
  try {
    if (notMade.length > 0) throw new Error(notMade[0].reason ?? 'The copies for the Bcc recipients could not be made');
    lead = await moveLead();
  } catch (err) {
    await destroyCopies(imported.map((c) => c.emailId), send.accountId, stay);
    throw err;
  }
  const kept = await cancelBccCopies(copies, send.accountId);
  const keptFor = new Set(kept.map((c) => c.recipient));
  await destroyCopies(imported.filter((c) => keptFor.has(c.recipient)).map((c) => c.emailId), send.accountId, stay);
  const moved = await submitImported(imported.filter((c) => !keptFor.has(c.recipient)), send, stay);
  return {
    lead,
    held: [...kept, ...moved.held],
    missed: [...kept.map((c) => ({ recipient: c.recipient, unconfirmed: true })), ...moved.missed],
  };
}

export interface HeldSubmission {
  id: string;
  emailId: string;
  identityId: string;
  threadId?: string;
  sendAt?: string;
  envelope?: {
    mailFrom?: { email?: string; parameters?: Record<string, string | null> | null };
    rcptTo?: Array<{ email?: string }>;
  } | null;
}

function parameterOf(submission: HeldSubmission, name: string): string | null | undefined {
  const entry = Object.entries(submission.envelope?.mailFrom?.parameters ?? {}).find(([key]) => key.toUpperCase() === name);
  return entry?.[1];
}

/** The message in Sent a held copy says it belongs to. */
export function leadEmailIdOf(submission: HeldSubmission): string | undefined {
  const mark = parameterOf(submission, 'ENVID');
  return mark?.startsWith(LEAD_MARK) ? mark.slice(LEAD_MARK.length) : undefined;
}

/**
 * Put each held copy with the message it belongs to. `emails` holds the
 * messages that still exist; a copy's own is gone. A copy whose message is
 * no longer held stays on its own, as `leadEmailId` says.
 */
export function groupBccCopies<S extends HeldSubmission>(
  submissions: S[],
  emails: ReadonlyMap<string, Pick<Email, 'bcc'>>,
): Array<{ submission: S; copies: HeldBccCopy[]; leadEmailId?: string }> {
  const groups = submissions
    .filter((s) => emails.has(s.emailId) && !leadEmailIdOf(s))
    .map((submission) => ({ submission, copies: [] as HeldBccCopy[] }));
  const alone: Array<{ submission: S; copies: HeldBccCopy[]; leadEmailId?: string }> = [];
  for (const s of submissions) {
    const leadEmailId = leadEmailIdOf(s);
    if (emails.has(s.emailId) && !leadEmailId) continue;
    const recipient = s.envelope?.rcptTo?.length === 1 ? s.envelope.rcptTo[0].email : undefined;
    const due = Date.parse(s.sendAt ?? '');
    const apart = (group: { submission: S }) => Math.abs(Date.parse(group.submission.sendAt ?? '') - due);
    const lead = !recipient ? undefined : leadEmailId
      ? groups.find((g) => g.submission.emailId === leadEmailId)
      : groups
        .filter((g) => !!s.threadId && g.submission.threadId === s.threadId && apart(g) <= SAME_TIME_MS
          && (emails.get(g.submission.emailId)?.bcc ?? []).some((b: EmailAddress) => b.email.toLowerCase() === recipient.toLowerCase()))
        .sort((a, b) => apart(a) - apart(b))[0];
    if (!lead || !recipient) {
      alone.push({ submission: s, copies: [], leadEmailId });
      continue;
    }
    lead.copies.push({
      recipient,
      emailSubmissionId: s.id,
      identityId: s.identityId,
      mailFrom: s.envelope?.mailFrom?.email ?? '',
      sendAt: s.sendAt,
      requestDsn: parameterOf(s, 'RET') !== undefined,
      requireTls: parameterOf(s, 'REQUIRETLS') !== undefined,
    });
  }
  return [...groups, ...alone];
}
