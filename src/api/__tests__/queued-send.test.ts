import { describe, it, expect, vi, beforeEach } from 'vitest';

// Sending from the offline queue: a message an unanswered attempt may have
// sent is looked up by its Message-ID first and not sent again when a copy
// went out.

vi.mock('../../stores/network-store', () => ({ useNetworkStore: { getState: () => ({ online: true }) } }));
vi.mock('../jmap-client', () => ({
  jmapClient: { accountId: 'acc-1', request: vi.fn(), getAccountCapability: vi.fn(() => undefined) },
}));
const sendEmail = vi.fn(async (..._a: any[]) => ({ scheduled: false, emailId: 'e-new', emailSubmissionId: 's-1' }));
const destroyEmails = vi.fn(async (..._a: any[]) => undefined);
vi.mock('../email', () => ({
  SendUnconfirmedError: class extends Error { name = 'SendUnconfirmedError'; },
  sendEmail: (...a: any[]) => sendEmail(...a),
  destroyEmails: (...a: any[]) => destroyEmails(...a),
  getMailboxes: vi.fn(async () => []),
}));
vi.mock('../identity', () => ({
  sendIdentityIn: vi.fn(async (_account: string, email: string) => (email === 'me@x.de' ? { id: 'id-9', email } : undefined)),
}));
vi.mock('../../lib/compose-send-account', () => ({
  sendTargetFor: vi.fn(async (identity: { id: string }) => ({ identityId: identity.id, sentMailboxId: 'sent', draftsMailboxId: 'drafts' })),
}));

import { jmapClient } from '../jmap-client';
import { sendTargetFor } from '../../lib/compose-send-account';
import { findCopiesByMessageId, runQueuedSend, takeBackQueuedSend } from '../queued-send';
import { classifySendFailure, newQueuedSend, withoutServerIds, type QueuedSendPayload } from '../../lib/send-queue';
import { isTransientNetworkError } from '../../lib/network-error';

const mockRequest = jmapClient.request as ReturnType<typeof vi.fn>;

const PAYLOAD = {
  outgoing: { from: [{ email: 'me@x.de' }], to: [{ email: 'you@x.de' }], subject: 'Hi', textBody: 'x', messageId: 'm1@x.de' },
  identity: { id: 'id-1', email: 'me@x.de', name: 'Me' },
  fromEmail: 'me@x.de',
  sentMailboxId: 'sent',
  draftsMailboxId: 'drafts',
  draftId: 'draft-1',
  requestDsn: true,
} as unknown as QueuedSendPayload;

const found = (list: Array<{ id: string; keywords?: Record<string, boolean>; messageId?: string[] }>, total = list.length) => ({
  methodResponses: [
    ['Email/query', { ids: list.map((e) => e.id), total }, '0'],
    ['Email/get', { list }, '1'],
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('runQueuedSend', () => {
  it('sends a message no attempt reached the server with, without looking first', async () => {
    const outcome = await runQueuedSend(newQueuedSend('q', PAYLOAD, 0, false), []);
    expect(outcome.kind).toBe('sent');
    expect(mockRequest).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledWith(
      PAYLOAD.outgoing, 'id-1', 'sent', undefined,
      // DSN only where the account lists it; this one lists nothing.
      expect.objectContaining({ draftsMailboxId: 'drafts', draftId: 'draft-1', requestDsn: false }),
    );
  });

  it('removes an implicit personal draft from the personal account when sending through a group', async () => {
    vi.mocked(sendTargetFor).mockResolvedValueOnce({
      identityId: 'g-id', sentMailboxId: 'g-sent', draftsMailboxId: 'g-drafts', accountId: 'group',
    });
    await runQueuedSend(newQueuedSend('q', PAYLOAD, 0, false), []);
    expect(sendEmail).toHaveBeenCalledWith(
      PAYLOAD.outgoing, 'g-id', 'g-sent', undefined,
      expect.objectContaining({ accountId: 'group', draftId: 'draft-1', draftAccountId: 'acc-1' }),
    );
  });

  it('does not send again a message whose earlier attempt went out, and removes its old draft', async () => {
    mockRequest.mockResolvedValueOnce(found([
      { id: 'draft-1', keywords: { $draft: true }, messageId: ['m1@x.de'] },
      { id: 'sent-1', keywords: { $seen: true }, messageId: ['<m1@x.de>'] },
    ]));
    const outcome = await runQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), []);
    expect(outcome.kind).toBe('alreadySent');
    // The sent copy might have moved to Archive already.
    expect(mockRequest.mock.calls[0][0][0][1].filter).toEqual({ after: expect.any(String) });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(destroyEmails).toHaveBeenCalledWith(['draft-1'], 'acc-1');
  });

  it('refuses to resend automatically or delete another draft with the same Message-ID', async () => {
    mockRequest.mockResolvedValueOnce(found([
      { id: 'draft-1', keywords: { $draft: true }, messageId: ['m1@x.de'] },
      { id: 'left-1', keywords: { $draft: true, $seen: true }, messageId: ['m1@x.de'] },
    ]));
    mockRequest.mockResolvedValueOnce(submissions([]));
    await expect(runQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).rejects.toMatchObject({ name: 'SendUnconfirmedError' });
    expect(destroyEmails).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('does not send again after submission succeeded but filing in Sent failed', async () => {
    mockRequest.mockResolvedValueOnce(found([{ id: 'copy', keywords: { $draft: true }, messageId: ['m1@x.de'] }]));
    mockRequest.mockResolvedValueOnce(submissions([{ id: 'sid', emailId: 'copy', undoStatus: 'final' }]));
    expect((await runQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).kind).toBe('alreadySent');
    expect(sendEmail).not.toHaveBeenCalled();
    expect(destroyEmails).toHaveBeenCalledWith(['draft-1'], 'acc-1');
  });

  it('looks again next time when the lookup itself is refused', async () => {
    mockRequest.mockResolvedValueOnce({ methodResponses: [['error', { type: 'serverFail' }, '0']] });
    const err = await runQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), []).catch((e) => e);
    expect(classifySendFailure(err, isTransientNetworkError)).toBe('unconfirmed');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends nothing once another login is served, and leaves the message for its own', async () => {
    const served = jmapClient as unknown as Record<string, unknown>;
    Object.assign(served, { isConnected: true, username: 'me', serverUrl: 'https://a.x.de' });
    mockRequest.mockImplementationOnce(async () => {
      served.serverUrl = 'https://b.x.de';
      return found([{ id: 'left-1', keywords: { $draft: true }, messageId: ['m1@x.de'] }]);
    });
    try {
      const err = await runQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), []).catch((e) => e);
      expect(classifySendFailure(err, isTransientNetworkError)).toBe('offline');
      expect(destroyEmails).not.toHaveBeenCalled();
      expect(sendEmail).not.toHaveBeenCalled();
    } finally {
      for (const key of ['isConnected', 'username', 'serverUrl']) delete served[key];
    }
  });

  it('takes the identity and folders the server has now for a message queued before it changed', async () => {
    const send = withoutServerIds(newQueuedSend('q', PAYLOAD, 0, false));
    expect((await runQueuedSend(send, [])).kind).toBe('sent');
    expect(sendEmail).toHaveBeenCalledWith(
      PAYLOAD.outgoing, 'id-9', 'sent', undefined,
      expect.objectContaining({ draftsMailboxId: 'drafts', draftId: undefined }),
    );
  });

  it('sends nothing for an address the server does not have now, and still lets the message be taken back', async () => {
    const gone = { ...PAYLOAD, fromEmail: 'old@x.de', identity: { ...PAYLOAD.identity, email: 'old@x.de' } };
    const send = withoutServerIds(newQueuedSend('q', gone, 0, true));
    const err = await runQueuedSend(send, []).catch((e) => e);
    expect(classifySendFailure(err, isTransientNetworkError)).toBe('unconfirmed');
    expect(sendEmail).not.toHaveBeenCalled();
    mockRequest.mockResolvedValueOnce(found([]));
    expect(await takeBackQueuedSend(send, [])).toEqual({ kind: 'notSent' });
  });

  it('holds a scheduled message for the time that is left', async () => {
    const now = Date.parse('2026-10-31T12:00:00Z');
    await runQueuedSend(newQueuedSend('q', { ...PAYLOAD, scheduledAt: '2026-10-31T13:00:00Z' }, now, false), [], now);
    expect(sendEmail.mock.calls[0][3]).toBe(3600);
  });
});

const submissions = (list: Array<{ id: string; emailId: string; undoStatus: string }>, total = list.length) => ({
  methodResponses: [
    ['EmailSubmission/query', { ids: list.map((x) => x.id), total }, '0'],
    ['EmailSubmission/get', { list }, '1'],
  ],
});

describe('takeBackQueuedSend', () => {
  const sentCopy = () => found([
    { id: 'draft-1', keywords: { $draft: true }, messageId: ['m1@x.de'] },
    { id: 'sent-1', keywords: { $seen: true }, messageId: ['m1@x.de'] },
  ]);

  it('finds the submission an earlier attempt left held, to be cancelled', async () => {
    mockRequest.mockResolvedValueOnce(sentCopy());
    mockRequest.mockResolvedValueOnce(submissions([{ id: 'sub-1', emailId: 'sent-1', undoStatus: 'pending' }]));
    expect(await takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).toEqual({
      kind: 'held', accountId: 'acc-1', emailId: 'sent-1', emailSubmissionId: 'sub-1',
    });
    expect(mockRequest.mock.calls[1][0][0]).toEqual(
      ['EmailSubmission/query', { accountId: 'acc-1', filter: { emailIds: ['sent-1'] }, calculateTotal: true }, '0'],
    );
    expect(destroyEmails).toHaveBeenCalledWith(['draft-1'], 'acc-1');
  });

  it('says released when the server let the copy go already', async () => {
    mockRequest.mockResolvedValueOnce(sentCopy());
    mockRequest.mockResolvedValueOnce(submissions([{ id: 'sub-1', emailId: 'sent-1', undoStatus: 'final' }]));
    expect(await takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).toEqual({ kind: 'released' });
  });

  it('can cancel a held submission even when its copy still has the draft flag', async () => {
    mockRequest.mockResolvedValueOnce(found([
      { id: 'draft-1', keywords: { $draft: true }, messageId: ['m1@x.de'] },
      { id: 'left-1', keywords: { $draft: true, $seen: true }, messageId: ['m1@x.de'] },
    ]));
    mockRequest.mockResolvedValueOnce(submissions([{ id: 's1', emailId: 'left-1', undoStatus: 'pending' }]));
    expect(await takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).toEqual({
      kind: 'held', accountId: 'acc-1', emailId: 'left-1', emailSubmissionId: 's1',
    });
    expect(mockRequest.mock.calls[1][0][0][1].filter).toEqual({ emailIds: ['left-1'] });
  });

  it('finds a held draft even when an archived non-draft copy also shares the Message-ID', async () => {
    mockRequest.mockResolvedValueOnce(found([
      { id: 'draft-1', keywords: { $draft: true }, messageId: ['m1@x.de'] },
      { id: 'archived-1', keywords: { $seen: true }, messageId: ['m1@x.de'] },
      { id: 'held-draft', keywords: { $draft: true }, messageId: ['m1@x.de'] },
    ]));
    mockRequest.mockResolvedValueOnce(submissions([{ id: 's2', emailId: 'held-draft', undoStatus: 'pending' }]));
    expect(await takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).toEqual({
      kind: 'held', accountId: 'acc-1', emailId: 'held-draft', emailSubmissionId: 's2',
    });
    expect(mockRequest.mock.calls[1][0][0][1].filter).toEqual({ emailIds: ['archived-1', 'held-draft'] });
  });

  it('lets the user take back an unclear draft when the submission lookup is complete and empty, without deleting it', async () => {
    mockRequest.mockResolvedValueOnce(found([
      { id: 'draft-1', keywords: { $draft: true }, messageId: ['m1@x.de'] },
      { id: 'left-1', keywords: { $draft: true, $seen: true }, messageId: ['m1@x.de'] },
    ]));
    mockRequest.mockResolvedValueOnce(submissions([]));
    expect(await takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).toEqual({
      kind: 'notSent', unconfirmed: true,
    });
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('refuses to assume not sent when the submission lookup is incomplete or refused', async () => {
    mockRequest.mockResolvedValueOnce(found([{ id: 'left-1', keywords: { $draft: true }, messageId: ['m1@x.de'] }]));
    mockRequest.mockResolvedValueOnce(submissions([], 2));
    await expect(takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), []))
      .rejects.toMatchObject({ name: 'SendUnconfirmedError' });

    mockRequest.mockResolvedValueOnce(found([{ id: 'left-1', keywords: { $draft: true }, messageId: ['m1@x.de'] }]));
    mockRequest.mockResolvedValueOnce({ methodResponses: [['error', { type: 'serverFail' }, '0']] });
    await expect(takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, true), [])).rejects.toThrow();
  });

  it('does not look for a message no attempt reached the server with', async () => {
    expect(await takeBackQueuedSend(newQueuedSend('q', PAYLOAD, 0, false), [])).toEqual({ kind: 'notSent' });
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe('findCopiesByMessageId', () => {
  it('finds a copy past the first page a server gives', async () => {
    mockRequest
      .mockResolvedValueOnce(found([{ id: 'new', keywords: {}, messageId: ['later@x.de'] }], 2))
      .mockResolvedValueOnce(found([{ id: 'sent-1', keywords: {}, messageId: ['m1@x.de'] }], 2));
    const copies = await findCopiesByMessageId('m1@x.de', { mailboxIds: ['sent'], since: 0 });
    expect(copies.map((c) => c.id)).toEqual(['sent-1']);
    expect(mockRequest.mock.calls.map(([calls]) => calls[0][1].position)).toEqual([0, 1]);
  });

  it('reads the recent messages of Sent and Drafts and keeps exact matches only', async () => {
    mockRequest.mockResolvedValueOnce(found([
      { id: 'a', keywords: {}, messageId: ['m1@x.de'] },
      { id: 'b', keywords: {}, messageId: ['other-m1@x.de'] },
      { id: 'c', keywords: {}, messageId: [] },
    ]));
    const copies = await findCopiesByMessageId('<m1@x.de>', { mailboxIds: ['sent', 'drafts'], since: Date.parse('2026-10-31T12:00:00Z') });
    expect(copies.map((c) => c.id)).toEqual(['a']);
    const [query] = mockRequest.mock.calls[0][0];
    // Not the header filter: Stalwart answers that from a lagging index.
    expect(query[1].filter).toEqual({
      operator: 'AND',
      conditions: [
        { after: '2026-10-31T11:50:00.000Z' },
        { operator: 'OR', conditions: [{ inMailbox: 'sent' }, { inMailbox: 'drafts' }] },
      ],
    });
  });
});
