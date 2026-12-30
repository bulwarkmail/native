import { describe, it, expect, vi, beforeEach } from 'vitest';

// The offline send queue in the outbox store: messages wait while offline,
// survive a restart, go out once, and an attempt that may have got through
// is sent again only through runQueuedSend's lookup (maybeSent).

const client = vi.hoisted(() => ({ served: 'user1@mail.example.org' as string | null }));
vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    get isConnected() { return client.served !== null; },
    get username() { return client.served ? client.served.split('@')[0] : null; },
    get serverUrl() { return client.served ? `https://${client.served.split('@')[1]}` : null; },
    accountId: 'acc-own',
  },
}));

const patchKeywordsForEmails = vi.fn(async (..._a: any[]) => undefined);
const saveDraftVersion = vi.fn(async (..._a: any[]) => ({ id: 'draft-2', attachments: [] }));
vi.mock('../../api/email', () => ({
  patchKeywordsForEmails: (...a: any[]) => patchKeywordsForEmails(...a),
  setEmailMailboxes: vi.fn(),
  destroyEmails: vi.fn(),
  archiveEmails: vi.fn(),
  unprefixMailboxId: (id: string) => id,
  saveDraftVersion: (...a: any[]) => saveDraftVersion(...a),
  cancelScheduledSend: (...a: any[]) => cancelScheduledSend(...a),
  restoreEmailToDraft: (...a: any[]) => restoreEmailToDraft(...a),
}));
const cancelScheduledSend = vi.fn(async (..._a: any[]) => undefined);
const restoreEmailToDraft = vi.fn(async (..._a: any[]) => undefined);

const runQueuedSend = vi.fn(async (..._a: any[]): Promise<any> => ({ kind: 'sent', result: { scheduled: false } }));
const takeBackQueuedSend = vi.fn(async (..._a: any[]): Promise<any> => ({ kind: 'notSent' }));
vi.mock('../../api/queued-send', () => ({
  runQueuedSend: (...a: any[]) => runQueuedSend(...a),
  takeBackQueuedSend: (...a: any[]) => takeBackQueuedSend(...a),
}));
const MAILBOXES = [{ id: 'sent', role: 'sent' }, { id: 'drafts', role: 'drafts' }];
vi.mock('../email-store', () => ({
  useEmailStore: { getState: () => ({ mailboxes: MAILBOXES }) },
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock('../toast-store', () => ({ toast }));
vi.mock('../locale-store', () => ({
  useLocaleStore: { getState: () => ({ t: (_k: string, fallback?: string) => fallback ?? _k }) },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useOutboxStore } from '../outbox-store';
import { useNetworkStore } from '../network-store';
import { registerOutboxPolicyCheck, type QueuedSendPayload } from '../../lib/send-queue';

const ACCOUNT = 'user1@mail.example.org';
const SENDS_KEY = `webmail:outbox:v1:${ACCOUNT}:sends`;

const payload = (subject = 'Hello'): QueuedSendPayload => ({
  outgoing: { from: [{ email: 'me@x.de' }], to: [{ email: 'you@x.de' }], subject, textBody: 'Hi', messageId: `${subject}@x.de` },
  identity: { id: 'id-1', email: 'me@x.de', name: 'Me' } as QueuedSendPayload['identity'],
  fromEmail: 'me@x.de',
  sentMailboxId: 'sent',
  draftsMailboxId: 'drafts',
  draftId: 'draft-1',
  original: { emailId: 'orig-1', keyword: '$answered' },
});

const named = (name: string, message = name) => Object.assign(new Error(message), { name });
const flushed = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  vi.clearAllMocks();
  registerOutboxPolicyCheck(null);
  client.served = ACCOUNT;
  useNetworkStore.setState({ online: false, connected: false });
  await useOutboxStore.getState().setAccount(null);
  await useOutboxStore.getState().setAccount(ACCOUNT);
  await useOutboxStore.getState().clear();
  await useOutboxStore.getState().resume(ACCOUNT);
});

describe('offline send queue', () => {
  it('keeps a message while offline and sends it once when the connection is back', async () => {
    useOutboxStore.getState().enqueueSend(payload());
    await useOutboxStore.getState().flush();
    expect(runQueuedSend).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().sends).toHaveLength(1);

    useNetworkStore.setState({ online: true, connected: true });
    let persistedDuringSend: unknown;
    runQueuedSend.mockImplementationOnce(async () => {
      persistedDuringSend = JSON.parse((await AsyncStorage.getItem(SENDS_KEY))!);
      return { kind: 'sent', result: { scheduled: false } };
    });
    await useOutboxStore.getState().flush();
    expect(runQueuedSend).toHaveBeenCalledTimes(1);
    // Persisted as in-flight before the request left, while the first attempt itself starts clean.
    expect(persistedDuringSend).toMatchObject([{ status: 'sending', maybeSent: true }]);
    expect(runQueuedSend.mock.calls[0][0]).toMatchObject({ status: 'queued', maybeSent: false });
    expect(useOutboxStore.getState().sends).toEqual([]);
    expect(JSON.parse((await AsyncStorage.getItem(SENDS_KEY))!)).toEqual([]);

    await useOutboxStore.getState().flush();
    expect(runQueuedSend).toHaveBeenCalledTimes(1);
    await flushed();
    // The original gets its reply arrow and is marked read (markReadOnReply defaults on).
    expect(patchKeywordsForEmails).toHaveBeenCalledWith(['orig-1'], { $answered: true, $seen: true }, undefined);
  });

  it('survives a restart of the app', async () => {
    useOutboxStore.getState().enqueueSend(payload('kept'));
    await flushed();
    await useOutboxStore.getState().setAccount(null);
    expect(useOutboxStore.getState().sends).toEqual([]);
    await useOutboxStore.getState().setAccount(ACCOUNT);
    expect(useOutboxStore.getState().sends.map((s) => s.payload.outgoing.subject)).toEqual(['kept']);
  });

  it('marks a message whose attempt the app was killed in, so the next attempt looks for it first', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload())!;
    await flushed();
    // What the store persisted right before the request left.
    const stored = JSON.parse((await AsyncStorage.getItem(SENDS_KEY))!);
    stored[0] = { ...stored[0], status: 'sending', maybeSent: true };
    await AsyncStorage.setItem(SENDS_KEY, JSON.stringify(stored));
    await useOutboxStore.getState().setAccount(null);
    await useOutboxStore.getState().setAccount(ACCOUNT);
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ id, status: 'queued', maybeSent: true });
  });

  it('keeps a message queued and marked when the connection breaks mid-send', async () => {
    useNetworkStore.setState({ online: true, connected: true });
    runQueuedSend.mockRejectedValueOnce(named('NetworkError', 'Network request failed'));
    useOutboxStore.getState().enqueueSend(payload());
    await flushed();
    await flushed();
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ status: 'queued', maybeSent: true, attempts: 0 });

    // The retry hands the mark on: runQueuedSend looks for the message first.
    useOutboxStore.setState({ flushing: false });
    await useOutboxStore.getState().flush();
    expect(runQueuedSend).toHaveBeenCalledTimes(2);
    expect(useOutboxStore.getState().sends).toEqual([]);
  });

  describe('when another account is opened while a message is on its way', () => {
    const OTHER = 'user4@mail.example.org';
    const switchTo = async (account: string) => {
      client.served = null;
      await useOutboxStore.getState().setAccount(account);
      client.served = account;
      await useOutboxStore.getState().resume(account);
    };
    /** Starts sending a message, opens the other account, and hands back how the attempt ends. */
    const sendAndSwitch = async () => {
      let end!: { sent: () => void; fail: (err: Error) => void };
      runQueuedSend.mockImplementationOnce(() => new Promise((resolve, reject) => {
        end = { sent: () => resolve({ kind: 'sent', result: {} }), fail: reject };
      }));
      useOutboxStore.getState().enqueueSend(payload());
      useNetworkStore.setState({ online: true, connected: true });
      const flushing = useOutboxStore.getState().flush();
      await vi.waitFor(() => expect(runQueuedSend).toHaveBeenCalledTimes(1));
      await switchTo(OTHER);
      return { end, flushing };
    };
    const stored = async () => JSON.parse((await AsyncStorage.getItem(SENDS_KEY))!);

    it('does not send it again, and flags the original in its own account', async () => {
      const { end, flushing } = await sendAndSwitch();
      end.sent();
      await flushing;
      await vi.waitFor(async () => expect(await stored()).toEqual([]));
      await flushed();
      expect(patchKeywordsForEmails).not.toHaveBeenCalled();

      await switchTo(ACCOUNT);
      await vi.waitFor(() => expect(patchKeywordsForEmails).toHaveBeenCalledWith(['orig-1'], { $answered: true, $seen: true }, undefined));
      expect(runQueuedSend).toHaveBeenCalledTimes(1);
    });

    it('keeps the reason of a refusal with the message', async () => {
      const { end, flushing } = await sendAndSwitch();
      end.fail(new Error('Invalid envelope'));
      await flushing;
      await vi.waitFor(async () => expect((await stored())[0]).toMatchObject({ status: 'failed', lastError: 'Invalid envelope' }));
    });

    it('does not pause the queue of the account opened', async () => {
      const { end, flushing } = await sendAndSwitch();
      end.fail(named('AuthenticationError', 'Session expired'));
      await flushing;
      expect(useOutboxStore.getState().paused).toBe(false);
      await vi.waitFor(async () => expect((await stored())[0]).toMatchObject({ status: 'queued' }));
    });
  });

  it('never sends one message twice from overlapping flushes', async () => {
    useOutboxStore.getState().enqueueSend(payload());
    let release!: () => void;
    runQueuedSend.mockImplementationOnce(() => new Promise((r) => { release = () => r({ kind: 'sent', result: {} }); }));
    useNetworkStore.setState({ online: true, connected: true });
    const first = useOutboxStore.getState().flush();
    await flushed();
    const second = useOutboxStore.getState().flush();
    release();
    await Promise.all([first, second]);
    expect(runQueuedSend).toHaveBeenCalledTimes(1);
  });

  it('sends a message queued while another one is on its way', async () => {
    let release!: () => void;
    runQueuedSend.mockImplementationOnce(() => new Promise((r) => { release = () => r({ kind: 'sent', result: {} }); }));
    useNetworkStore.setState({ online: true, connected: true });
    useOutboxStore.getState().enqueueSend(payload('first'));
    await flushed();
    expect(runQueuedSend).toHaveBeenCalledTimes(1);
    useOutboxStore.getState().enqueueSend(payload('second'));
    release();
    await vi.waitFor(() => expect(useOutboxStore.getState().sends).toEqual([]));
    expect(runQueuedSend.mock.calls.map(([s]) => s.payload.outgoing.subject)).toEqual(['first', 'second']);
  });

  it('sends a message retried while another one is on its way', async () => {
    useNetworkStore.setState({ online: true, connected: true });
    runQueuedSend.mockRejectedValueOnce(new Error('Invalid envelope'));
    const failed = useOutboxStore.getState().enqueueSend(payload('failed'))!;
    await vi.waitFor(() => expect(useOutboxStore.getState().sends[0]?.status).toBe('failed'));

    let release!: () => void;
    runQueuedSend.mockImplementationOnce(() => new Promise((r) => { release = () => r({ kind: 'sent', result: {} }); }));
    useOutboxStore.getState().enqueueSend(payload('other'));
    await flushed();
    expect(runQueuedSend).toHaveBeenCalledTimes(2);
    const retried = useOutboxStore.getState().retrySend(failed);
    release();
    await retried;
    await vi.waitFor(() => expect(useOutboxStore.getState().sends).toEqual([]));
    expect(runQueuedSend.mock.calls.map(([s]) => s.payload.outgoing.subject)).toEqual(['failed', 'other', 'failed']);
  });

  it('parks a refused message with its reason and leaves it until the user tries again', async () => {
    useNetworkStore.setState({ online: true, connected: true });
    runQueuedSend.mockRejectedValueOnce(new Error('Invalid envelope'));
    const id = useOutboxStore.getState().enqueueSend(payload())!;
    await flushed();
    await flushed();
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ status: 'failed', lastError: 'Invalid envelope', maybeSent: false });
    await useOutboxStore.getState().flush();
    expect(runQueuedSend).toHaveBeenCalledTimes(1);

    await useOutboxStore.getState().retrySend(id);
    expect(runQueuedSend).toHaveBeenCalledTimes(2);
    expect(useOutboxStore.getState().sends).toEqual([]);
  });

  it('says so when a message fails after too many unconfirmed attempts, as for a refused one', async () => {
    useNetworkStore.setState({ online: true, connected: true });
    runQueuedSend.mockRejectedValueOnce(new Error('Invalid envelope'));
    useOutboxStore.getState().enqueueSend(payload('refused'));
    await flushed();
    await flushed();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0][1]).toEqual({ message: 'refused: Invalid envelope' });

    toast.error.mockClear();
    const id = useOutboxStore.getState().enqueueSend(payload('unconfirmed'))!;
    useOutboxStore.setState({ sends: useOutboxStore.getState().sends.map((s) => (s.id === id ? { ...s, attempts: 2 } : s)) });
    runQueuedSend.mockRejectedValueOnce(named('SendUnconfirmedError', 'Send confirmation was not received'));
    useOutboxStore.setState({ flushing: false });
    await useOutboxStore.getState().flush();
    await flushed();
    expect(useOutboxStore.getState().sends.find((s) => s.id === id)).toMatchObject({ status: 'failed', attempts: 3 });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0]).toEqual([
      'A message in the Outbox could not be sent', { message: 'unconfirmed: Send confirmation was not received' },
    ]);
  });

  it('does not report an unconfirmed attempt that will be tried again', async () => {
    useNetworkStore.setState({ online: true, connected: true });
    runQueuedSend.mockRejectedValueOnce(named('SendUnconfirmedError', 'Send confirmation was not received'));
    useOutboxStore.getState().enqueueSend(payload());
    await flushed();
    await flushed();
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ status: 'queued', attempts: 1 });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('stops after an expired session without failing the message', async () => {
    useNetworkStore.setState({ online: true, connected: true });
    runQueuedSend.mockRejectedValueOnce(named('AuthenticationError', 'Session expired'));
    useOutboxStore.getState().enqueueSend(payload());
    await flushed();
    await flushed();
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ status: 'queued', maybeSent: false });
    expect(useOutboxStore.getState().paused).toBe(true);
  });

  it('parks a queued message as failed without sending when outbox policy blocks it', async () => {
    registerOutboxPolicyCheck(() => 'This label requires encryption.');
    useNetworkStore.setState({ online: true });
    useOutboxStore.getState().enqueueSend(payload('Secret'));
    await flushed();
    await flushed();
    registerOutboxPolicyCheck(null);
    expect(runQueuedSend).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().sends[0]).toMatchObject({
      status: 'failed',
      maybeSent: false,
      lastError: 'This label requires encryption.',
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('still looks for an earlier attempt of a message the policy blocks later', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('Secret'), { maybeSent: true })!;
    registerOutboxPolicyCheck(() => 'This label requires encryption.');
    useNetworkStore.setState({ online: true });
    await useOutboxStore.getState().flush();
    registerOutboxPolicyCheck(null);
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ status: 'failed', maybeSent: true });

    takeBackQueuedSend.mockResolvedValueOnce({ kind: 'released' });
    expect(await useOutboxStore.getState().cancelSend(id, { keepAsDraft: true })).toBe(true);
    expect(saveDraftVersion).not.toHaveBeenCalled();
  });

  it('lets the user discard a waiting message, but not one on its way', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload())!;
    const sending = { ...useOutboxStore.getState().sends[0], status: 'sending' as const };
    useOutboxStore.setState({ sends: [sending] });
    expect(await useOutboxStore.getState().cancelSend(id)).toBe(false);
    useOutboxStore.setState({ sends: [{ ...sending, status: 'queued' }] });
    expect(await useOutboxStore.getState().cancelSend(id)).toBe(true);
    expect(useOutboxStore.getState().sends).toEqual([]);
  });

  it('moves a message to Drafts in place of its autosaved version, and keeps it when that fails', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('to-drafts'))!;
    expect(await useOutboxStore.getState().cancelSend(id, { keepAsDraft: true })).toBe(true);
    expect(saveDraftVersion).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'to-drafts' }), 'drafts', 'draft-1', undefined, undefined,
    );
    expect(useOutboxStore.getState().sends).toEqual([]);

    saveDraftVersion.mockRejectedValueOnce(named('NetworkError', 'Network request failed'));
    const again = useOutboxStore.getState().enqueueSend(payload('stays'))!;
    expect(await useOutboxStore.getState().cancelSend(again, { keepAsDraft: true })).toBe(false);
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ id: again, status: 'failed' });
  });

  it('keeps a message stored while it is moved to Drafts, and does not send it then', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('moving'))!;
    let saved!: () => void;
    saveDraftVersion.mockImplementationOnce(() => new Promise((r) => { saved = () => r({ id: 'draft-2', attachments: [] }); }));
    const moving = useOutboxStore.getState().cancelSend(id, { keepAsDraft: true });
    await vi.waitFor(() => expect(saveDraftVersion).toHaveBeenCalledTimes(1));
    useNetworkStore.setState({ online: true, connected: true });
    await useOutboxStore.getState().flush();
    expect(JSON.parse((await AsyncStorage.getItem(SENDS_KEY))!)).toMatchObject([{ id, status: 'failed' }]);
    expect(await useOutboxStore.getState().cancelSend(id)).toBe(false);

    saved();
    expect(await moving).toBe(true);
    expect(runQueuedSend).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().sends).toEqual([]);
    expect(JSON.parse((await AsyncStorage.getItem(SENDS_KEY))!)).toEqual([]);
  });

  it('does not turn a message an earlier attempt sent into a draft, and says it was sent', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('went-out'), { maybeSent: true })!;
    takeBackQueuedSend.mockResolvedValueOnce({ kind: 'released' });
    expect(await useOutboxStore.getState().cancelSend(id, { keepAsDraft: true })).toBe(true);
    expect(takeBackQueuedSend).toHaveBeenCalledWith(expect.objectContaining({ id, maybeSent: true }), MAILBOXES);
    expect(saveDraftVersion).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().sends).toEqual([]);
    await flushed();
    expect(toast.info).toHaveBeenCalledWith('This message was already sent', { message: 'went-out' });
    // The original's reply arrow waits for the connection like any other change.
    useNetworkStore.setState({ online: true, connected: true });
    await useOutboxStore.getState().flush();
    expect(patchKeywordsForEmails).toHaveBeenCalledWith(['orig-1'], { $answered: true, $seen: true }, undefined);
  });

  it('moves a marked message to Drafts when no earlier attempt sent it, and looks only for marked ones', async () => {
    const marked = useOutboxStore.getState().enqueueSend(payload('marked'), { maybeSent: true })!;
    expect(await useOutboxStore.getState().cancelSend(marked, { keepAsDraft: true })).toBe(true);
    expect(takeBackQueuedSend).toHaveBeenCalledTimes(1);
    expect(saveDraftVersion).toHaveBeenCalledTimes(1);

    const plain = useOutboxStore.getState().enqueueSend(payload('plain'))!;
    expect(await useOutboxStore.getState().cancelSend(plain, { keepAsDraft: true })).toBe(true);
    expect(takeBackQueuedSend).toHaveBeenCalledTimes(1);
    expect(saveDraftVersion).toHaveBeenCalledTimes(2);
  });

  it('recovers an unclear take-back and warns the user to check Sent', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('unclear'), { maybeSent: true })!;
    takeBackQueuedSend.mockResolvedValueOnce({ kind: 'notSent', unconfirmed: true });
    expect(await useOutboxStore.getState().cancelSend(id, { keepAsDraft: true })).toBe(true);
    expect(saveDraftVersion).toHaveBeenCalledTimes(1);
    expect(useOutboxStore.getState().sends).toEqual([]);
    await flushed();
    expect(toast.warning).toHaveBeenCalledWith(
      'No answer from the server',
      expect.objectContaining({ message: expect.stringContaining('Check your Sent folder') }),
    );
  });

  it('keeps a marked message in the Outbox when the lookup fails', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('unknown'), { maybeSent: true })!;
    takeBackQueuedSend.mockRejectedValueOnce(named('NetworkError', 'Network request failed'));
    expect(await useOutboxStore.getState().cancelSend(id, { keepAsDraft: true })).toBe(false);
    expect(saveDraftVersion).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ id, status: 'failed' });
  });

  it('cancels a send later that an earlier attempt left held on the server, and moves it back to Drafts', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('held'), { maybeSent: true })!;
    takeBackQueuedSend.mockResolvedValueOnce({ kind: 'held', accountId: 'acc-own', emailId: 'copy-1', emailSubmissionId: 'sub-1' });
    expect(await useOutboxStore.getState().cancelSend(id, { keepAsDraft: true })).toBe(true);
    expect(cancelScheduledSend).toHaveBeenCalledWith('sub-1', 'acc-own');
    expect(restoreEmailToDraft).toHaveBeenCalledWith('copy-1', 'drafts', 'sent', 'acc-own');
    expect(saveDraftVersion).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().sends).toEqual([]);
    await flushed();
    expect(toast.info).toHaveBeenCalledWith('Send cancelled', { message: 'The message will not be sent. It goes back to your Drafts.' });
    expect(patchKeywordsForEmails).not.toHaveBeenCalled();
  });

  it('cancels the held send on a discard too, and says the copy stays in Sent', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('held'), { maybeSent: true })!;
    takeBackQueuedSend.mockResolvedValueOnce({ kind: 'held', accountId: 'acc-own', emailId: 'copy-1', emailSubmissionId: 'sub-1' });
    expect(await useOutboxStore.getState().cancelSend(id)).toBe(true);
    expect(cancelScheduledSend).toHaveBeenCalledWith('sub-1', 'acc-own');
    expect(restoreEmailToDraft).not.toHaveBeenCalled();
    await flushed();
    expect(toast.info).toHaveBeenCalledWith('Send cancelled', { message: 'The message will not be delivered. A copy stays in your Sent folder.' });
  });

  it('says it was sent when the server let the held send go before the cancel', async () => {
    const { JMAPSetError } = await import('../../api/jmap-result');
    const id = useOutboxStore.getState().enqueueSend(payload('too-late'), { maybeSent: true })!;
    takeBackQueuedSend.mockResolvedValueOnce({ kind: 'held', accountId: 'acc-own', emailId: 'copy-1', emailSubmissionId: 'sub-1' });
    cancelScheduledSend.mockRejectedValueOnce(new JMAPSetError('cannotUnsend', 'already delivered'));
    expect(await useOutboxStore.getState().cancelSend(id, { keepAsDraft: true })).toBe(true);
    expect(restoreEmailToDraft).not.toHaveBeenCalled();
    await flushed();
    expect(toast.info).toHaveBeenCalledWith('This message was already sent', { message: 'too-late' });
  });

  it('discards a message no attempt reached the server with without asking it', async () => {
    const id = useOutboxStore.getState().enqueueSend(payload('plain'))!;
    expect(await useOutboxStore.getState().cancelSend(id)).toBe(true);
    expect(takeBackQueuedSend).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().sends).toEqual([]);
  });

  it('keeps the queued messages without their ids when the server behind the account changed', async () => {
    useOutboxStore.getState().enqueue({ kind: 'destroy', emailId: 'b' });
    useOutboxStore.getState().enqueueSend(payload('unsent'));
    useOutboxStore.getState().enqueueSend(payload('unclear'), { maybeSent: true });
    expect(await useOutboxStore.getState().forgetServer(ACCOUNT)).toBe(1);

    expect(useOutboxStore.getState().entries).toEqual([]);
    const stored = JSON.parse((await AsyncStorage.getItem(SENDS_KEY))!);
    expect(stored.map((s: any) => [s.payload.outgoing.subject, s.status])).toEqual([['unsent', 'queued'], ['unclear', 'failed']]);
    for (const { payload: p } of stored) {
      expect(p).toMatchObject({ lookUpIds: true, sentMailboxId: '' });
      expect([p.draftId, p.draftsMailboxId, p.original]).toEqual([undefined, undefined, undefined]);
    }
  });

  it('waits for the user when the server changed while the message was on its way', async () => {
    useNetworkStore.setState({ online: true, connected: true });
    let lose!: () => void;
    runQueuedSend.mockImplementationOnce(() => new Promise((_r, reject) => { lose = () => reject(named('NetworkError')); }));
    useOutboxStore.getState().enqueueSend(payload());
    await vi.waitFor(() => expect(runQueuedSend).toHaveBeenCalledTimes(1));
    await useOutboxStore.getState().forgetServer(ACCOUNT);
    lose();
    await vi.waitFor(() => expect(useOutboxStore.getState().sends[0].status).toBe('failed'));
    expect(useOutboxStore.getState().sends[0]).toMatchObject({ maybeSent: true, payload: { lookUpIds: true } });
    await useOutboxStore.getState().flush();
    expect(runQueuedSend).toHaveBeenCalledTimes(1);
  });

  it('drops the queued messages with the rest when the account is cleared', async () => {
    useOutboxStore.getState().enqueueSend(payload());
    expect(await useOutboxStore.getState().clearAccount(ACCOUNT)).toBe(1);
    expect(await AsyncStorage.getItem(SENDS_KEY)).toBeNull();
  });
});
