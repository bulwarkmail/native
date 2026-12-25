import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeSubmissionServer } from './fake-submission-server';

// The Bcc recipients of an encrypted message get copies of their own
// (../bcc-copies): sent after the message itself, never twice, and moved and
// cancelled along with it while the server holds them.

const fake = vi.hoisted(() => ({ server: undefined as unknown as FakeSubmissionServer, dsn: true, username: 'me@example.com' }));

vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    isConnected: true,
    serverUrl: 'https://mail.example.com',
    get username() { return fake.username; },
    request: vi.fn((calls: never, using?: string[]) => fake.server.request(calls, using)),
    hasCapability: vi.fn(() => true),
    hasAccountCapability: vi.fn(() => true),
    getAccountCapability: vi.fn(() => ({ submissionExtensions: { FUTURERELEASE: [], ...(fake.dsn ? { DSN: [] } : {}) } })),
    getSubmissionAccountIds: vi.fn(() => ['acc-1']),
    hasDelayedSend: vi.fn(() => true),
    getMaxObjectsInGet: vi.fn(() => 500),
    getMaxObjectsInSet: vi.fn(() => 500),
    getMaxCallsInRequest: vi.fn(() => 16),
    learnHoldLimit: vi.fn(),
  },
}));

import { jmapClient } from '../jmap-client';
import { cancelBccCopies, groupBccCopies, type HeldSubmission } from '../bcc-copies';
import { listScheduledEmails, sendEmail } from '../email';
import { rescheduleWithCopies, restoredBcc } from '../../lib/bcc-copy-actions';
import { cancelScheduledToDrafts } from '../../lib/compose-scheduled';
import { resetSubmissionPrune } from '../submissions';
import { createFakeSubmissionServer, RELAY_DENIED } from './fake-submission-server';

const address = (email: string) => ({ email });
const OUTGOING = {
  from: [address('me@example.com')],
  to: [address('to@example.com')],
  bcc: [address('b1@example.com'), address('b2@example.com')],
  subject: 'Secret',
};
const COPIES = [{ recipient: 'b1@example.com', blobId: 'blob-1' }, { recipient: 'b2@example.com', blobId: 'blob-2' }];
const OPTS = { draftsMailboxId: 'drafts', rawBlobId: 'blob-lead', bccCopies: COPIES };
const MAILBOXES = [{ id: 'drafts', role: 'drafts' }, { id: 'sent', role: 'sent' }] as never;

/** Every submission create the server got: its recipients. */
const submitted = () => fake.server.requests.flatMap(({ calls }) => calls
  .filter(([name]) => name === 'EmailSubmission/set')
  .flatMap(([, args]) => Object.values((args as { create?: Record<string, any> }).create ?? {})
    .map((c) => c.envelope.rcptTo.map((r: { email: string }) => r.email).join())));
const mail = () => [...fake.server.emails.values()].map((e) => Object.keys(e.mailboxIds).join());

beforeEach(() => {
  vi.clearAllMocks();
  resetSubmissionPrune();
  Object.assign(fake, { dsn: true, username: 'me@example.com', server: createFakeSubmissionServer({ version: '1.0' }) });
});

describe('sending', () => {
  it('sends the message to To, then each Bcc recipient their copy, and leaves one message in Sent', async () => {
    const result = await sendEmail(OUTGOING, 'id-1', 'sent', undefined, OPTS);
    expect(submitted()).toEqual(['to@example.com', 'b1@example.com', 'b2@example.com']);
    expect(mail()).toEqual(['sent']);
    expect(result.missedBcc).toBeUndefined();
    expect(result.bccCopies).toBeUndefined();
  });

  it('sends no copy when the message itself is refused, so a second try reaches no one twice', async () => {
    fake.server = createFakeSubmissionServer({ version: '1.0', refuseRecipient: (e) => (e === 'to@example.com' ? RELAY_DENIED : undefined) });
    await expect(sendEmail(OUTGOING, 'id-1', 'sent', undefined, OPTS)).rejects.toThrow();
    expect(submitted()).toEqual(['to@example.com']);
    expect(mail()).toEqual([]);
  });

  it('names a Bcc recipient the server refused, and sends to the other', async () => {
    fake.server = createFakeSubmissionServer({ version: '1.0', refuseRecipient: (e) => (e === 'b1@example.com' ? RELAY_DENIED : undefined) });
    const result = await sendEmail(OUTGOING, 'id-1', 'sent', undefined, OPTS);
    expect(result.missedBcc).toEqual([{ recipient: 'b1@example.com', reason: RELAY_DENIED }]);
    expect(mail()).toEqual(['sent']);
  });

  it('deletes the old draft before the copies go, so nothing left behind invites a second send', async () => {
    const calls: string[] = [];
    const real = fake.server.request;
    vi.mocked(jmapClient.request).mockImplementation((async (batch: any, using?: string[]) => {
      if (batch[0][0] === 'Email/set' && batch[0][1].destroy?.includes('old-draft')) calls.push('draft deleted');
      if (batch[0][0] === 'EmailSubmission/set' && batch[0][1].create?.s0) calls.push('copies');
      return real(batch, using);
    }) as never);
    await sendEmail(OUTGOING, 'id-1', 'sent', undefined, {
      ...OPTS, draftId: 'old-draft', beforeBccCopies: async () => { calls.push('noted'); },
    });
    expect(calls).toEqual(['draft deleted', 'noted', 'copies']);
    vi.mocked(jmapClient.request).mockImplementation(((batch: never, using?: string[]) => fake.server.request(batch, using)) as never);
  });

  it('names the Bcc recipients whose answer was lost and does not send to them again', async () => {
    const real = fake.server.request;
    vi.mocked(jmapClient.request).mockImplementation((async (calls: any, using?: string[]) => {
      const answer = await real(calls, using);
      if (calls[0][0] === 'EmailSubmission/set' && calls[0][1].create?.s0) throw new TypeError('Network request failed');
      return answer;
    }) as never);
    const result = await sendEmail(OUTGOING, 'id-1', 'sent', undefined, OPTS);
    expect(result.missedBcc).toEqual(COPIES.map(({ recipient }) => ({ recipient, reason: 'Network request failed', unconfirmed: true })));
    expect(submitted()).toEqual(['to@example.com', 'b1@example.com', 'b2@example.com']);
    expect(mail()).toEqual(['sent']);
    vi.mocked(jmapClient.request).mockImplementation(((calls: never, using?: string[]) => fake.server.request(calls, using)) as never);
  });

  it('sends nothing through another login', async () => {
    const real = fake.server.request;
    vi.mocked(jmapClient.request).mockImplementationOnce((async (calls: never, using?: string[]) => {
      const answer = await real(calls, using);
      fake.username = 'other@example.com';
      return answer;
    }) as never);
    const result = await sendEmail(OUTGOING, 'id-1', 'sent', undefined, OPTS);
    expect(submitted()).toEqual(['to@example.com']);
    expect(result.missedBcc?.map((m) => [m.recipient, m.unconfirmed])).toEqual([['b1@example.com', undefined], ['b2@example.com', undefined]]);
  });
});

describe('while held', () => {
  const HOUR = 3600;

  it('lists one scheduled message with its copies, and cancels them with it', async () => {
    await sendEmail(OUTGOING, 'id-1', 'sent', HOUR, OPTS);
    const list = await listScheduledEmails();
    expect(list).toHaveLength(1);
    expect(list[0].bccCopies?.map((c) => c.recipient)).toEqual(['b1@example.com', 'b2@example.com']);
    const res = await cancelScheduledToDrafts(list[0], MAILBOXES, 'acc-1');
    expect(res).toEqual({ inDrafts: true });
    expect(await listScheduledEmails()).toEqual([]);
    expect(mail()).toEqual(['drafts']);
  });

  it('names the recipients of copies that already went out when the message is cancelled', async () => {
    const result = await sendEmail(OUTGOING, 'id-1', 'sent', HOUR, OPTS);
    const [first] = result.bccCopies!;
    const left = await cancelBccCopies([first, { ...result.bccCopies![1], emailSubmissionId: 'gone' }], 'acc-1');
    expect(left.map((c) => c.recipient)).toEqual(['b2@example.com']);
  });

  it('moves the copies with the message, from the uploads or made again', async () => {
    const result = await sendEmail(OUTGOING, 'id-1', 'sent', HOUR, OPTS);
    const [item] = await listScheduledEmails();
    const remake = vi.fn(async (recipients: string[]) => recipients.map((recipient) => ({ recipient, blobId: `new-${recipient}` })));
    const moved = await rescheduleWithCopies(item, 5 * HOUR, 'drafts', remake);
    expect(remake).toHaveBeenCalledWith(['b1@example.com', 'b2@example.com']);
    expect(moved.missedBcc).toBeUndefined();
    const [after, ...rest] = await listScheduledEmails();
    expect(rest).toEqual([]);
    expect(after.bccCopies).toHaveLength(2);
    for (const c of [after, ...after.bccCopies!]) expect(Date.parse(c.sendAt!) - Date.now()).toBeGreaterThan(4.9 * HOUR * 1000);
    expect(mail()).toEqual(['sent']);
    // The undo bar still knows the uploads.
    expect(result.bccCopies?.map((c) => c.blobId)).toEqual(['blob-1', 'blob-2']);
  });

  it('changes nothing when the copies can not be made again', async () => {
    await sendEmail(OUTGOING, 'id-1', 'sent', HOUR, OPTS);
    const [item] = await listScheduledEmails();
    await expect(rescheduleWithCopies(item, 5 * HOUR, 'drafts', async () => { throw new Error('locked'); })).rejects.toThrow('locked');
    expect(await listScheduledEmails()).toEqual([item]);
  });

  it('moves nothing when a copy is refused, and names a copy that could not be cancelled', async () => {
    const result = await sendEmail(OUTGOING, 'id-1', 'sent', HOUR, OPTS);
    const [item] = await listScheduledEmails();
    const real = fake.server.request;
    vi.mocked(jmapClient.request).mockImplementation((async (batch: any, using?: string[]) => {
      if (batch[0][0] === 'Email/import') return { methodResponses: [['Email/import', { notCreated: { c0: { type: 'overQuota' }, c1: { type: 'overQuota' } } }, '0']] };
      return real(batch, using);
    }) as never);
    const withUploads = { ...item, bccCopies: result.bccCopies };
    await expect(rescheduleWithCopies(withUploads, 5 * HOUR, 'drafts')).rejects.toThrow('overQuota');
    expect(await listScheduledEmails()).toEqual([item]);
    vi.mocked(jmapClient.request).mockImplementation(((batch: never, using?: string[]) => fake.server.request(batch, using)) as never);

    const [first, second] = result.bccCopies!;
    const moved = await rescheduleWithCopies({ ...item, bccCopies: [first, { ...second, emailSubmissionId: 'gone' }] }, 5 * HOUR, 'drafts');
    expect(moved.missedBcc).toEqual([{ recipient: second.recipient, unconfirmed: true }]);
    expect(submitted().filter((to) => to === second.recipient)).toHaveLength(1);
  });

  it('finds the copies by conversation, Bcc list and time without the DSN extension', () => {
    const at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString();
    const sub = (id: string, emailId: string, to: string, s: number, threadId = 't1'): HeldSubmission => ({
      id, emailId, identityId: 'i', threadId, sendAt: at(s), envelope: { mailFrom: { email: 'me@example.com' }, rcptTo: [{ email: to }] },
    });
    const emails = new Map([['e1', { bcc: [address('B1@example.com')] }], ['e2', { bcc: [address('b1@example.com')] }]]);
    const groups = groupBccCopies(
      [sub('s1', 'e1', 'to@example.com', 0), sub('s2', 'x1', 'b1@example.com', 1), sub('s3', 'e2', 'to@example.com', 60), sub('s4', 'x2', 'b1@example.com', 61), sub('s5', 'x3', 'b1@example.com', 0, 't2')],
      emails,
    );
    expect(groups.map((g) => [g.submission.id, g.copies.map((c) => c.emailSubmissionId)])).toEqual([['s1', ['s2']], ['s3', ['s4']], ['s5', []]]);
  });
});

describe('taken back for editing', () => {
  it('has every Bcc recipient again, without those who get it all the same', () => {
    const sentTo = [address('to@example.com'), address('b1@example.com'), address('b2@example.com')];
    const encrypted = { kind: 'message' as const, mode: 'pgp' as const };
    expect(restoredBcc({ to: [address('To@example.com')], encrypted }, sentTo, ['b2@example.com'])).toEqual([address('b1@example.com')]);
    expect(restoredBcc({ to: [address('to@example.com')], bcc: [address('b1@example.com')] }, sentTo, [])).toEqual([address('b1@example.com')]);
  });
});
