import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../api/jmap-client', () => ({
  jmapClient: { accountId: 'own', serverUrl: 'https://mail.example', username: 'me' },
}));

vi.mock('../../api/email', () => ({
  getFullEmailsWithState: vi.fn(),
  getEmailFlags: vi.fn(),
  getThreadsHeaders: vi.fn(),
}));

import type { Email } from '../../api/types';
import { jmapClient } from '../../api/jmap-client';
import { getEmailFlags, getFullEmailsWithState, getThreadsHeaders } from '../../api/email';
import { useOfflineCacheStore } from '../../stores/offline-cache-store';
import { savePushedBody } from '../pushed-body';
import { dispatchStateChange } from '../state-change-bus';
import {
  clearEmailDetailCache, EmailNotFoundError, holdDetails, loadDetail, loadDetails, loadThread, needsRevalidation, noteEmailState,
  patchDetail, peekDetail, peekRow, peekThread, prefetchMessage, rememberRows, subscribeEmailCache, savedCopyRead,
} from '../email-detail-cache';

const fullGet = getFullEmailsWithState as ReturnType<typeof vi.fn>;
const flagsGet = getEmailFlags as ReturnType<typeof vi.fn>;
const threadGet = getThreadsHeaders as ReturnType<typeof vi.fn>;

// A Thread/get response carrying one conversation.
function threadResponse(threadId: string, list: Array<Partial<Email> & { id: string }>, state = 's1') {
  return { threads: { [threadId]: { emailIds: list.map((e) => e.id), list } }, notFound: [], state };
}

function full(id: string, keywords: Record<string, boolean> = {}): Email {
  return {
    id,
    threadId: `t-${id}`,
    mailboxIds: { inbox: true },
    keywords,
    size: 10,
    receivedAt: '2026-09-01T10:00:00Z',
    hasAttachment: false,
    htmlBody: [{ partId: '1', type: 'text/html' }],
    textBody: [],
    bodyValues: { 1: { value: `<p>${id}</p>` } },
  } as unknown as Email;
}

function fullResponse(emails: Email[], state = 's1', notFound: string[] = []) {
  return { list: emails, notFound, state };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  vi.clearAllMocks();
  clearEmailDetailCache();
  await useOfflineCacheStore.getState().setAccount(null);
  await useOfflineCacheStore.getState().setAccount('login-1');
  await useOfflineCacheStore.getState().clearAll();
});

describe('needsRevalidation', () => {
  const copy = { keywords: { $seen: true }, mailboxIds: { inbox: true } };

  it('trusts a copy read at the current Email state', () => {
    expect(needsRevalidation(copy, 's1', 's1')).toBe(false);
  });

  it('checks a copy when the state moved on or is unknown', () => {
    expect(needsRevalidation(copy, 's1', 's2')).toBe(true);
    expect(needsRevalidation(copy, 's1', undefined)).toBe(true);
    expect(needsRevalidation(copy, undefined, 's1')).toBe(true);
  });

  it('checks a copy the list row disagrees with', () => {
    expect(needsRevalidation(copy, 's1', 's1', { keywords: {} })).toBe(true);
    expect(needsRevalidation(copy, 's1', 's1', { mailboxIds: { archive: true } })).toBe(true);
    // False-valued keywords are the same as absent ones.
    expect(needsRevalidation(copy, 's1', 's1', { keywords: { $seen: true, $flagged: false } })).toBe(false);
  });
});

describe('loading a message', () => {
  it('downloads a message it does not hold, once for concurrent loads', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1')]));

    const [a, b] = await Promise.all([loadDetail('e1'), loadDetail('e1')]);

    expect(fullGet).toHaveBeenCalledTimes(1);
    expect(fullGet).toHaveBeenCalledWith(['e1'], undefined, 'high');
    expect(a).toBe(b);
    expect(peekDetail('e1')).toBe(a);
  });

  it('serves a copy read at the current state without asking the server', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1')], 's1'));
    const first = await loadDetail('e1');

    const again = await loadDetail('e1', undefined, { keywords: {}, mailboxIds: { inbox: true } });

    expect(again).toBe(first);
    expect(fullGet).toHaveBeenCalledTimes(1);
    expect(flagsGet).not.toHaveBeenCalled();
  });

  it('only rechecks keywords and folders once the account state moved on', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1')], 's1'));
    const first = await loadDetail('e1');
    dispatchStateChange({ '@type': 'StateChange', changed: { own: { Email: 's2' } } } as never);
    flagsGet.mockResolvedValue({ list: [{ id: 'e1', keywords: { $seen: true }, mailboxIds: { inbox: true } }], notFound: [], state: 's2' });

    const checked = await loadDetail('e1');

    expect(fullGet).toHaveBeenCalledTimes(1);
    expect(flagsGet).toHaveBeenCalledWith(['e1'], undefined, 'high');
    expect(checked.keywords).toEqual({ $seen: true });
    expect(checked.bodyValues).toBe(first.bodyValues);
    // Now current again: no further request.
    await loadDetail('e1');
    expect(flagsGet).toHaveBeenCalledTimes(1);
  });

  it('keeps the same object when the recheck finds nothing new', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1', { $seen: true })], 's1'));
    const first = await loadDetail('e1');
    noteEmailState(undefined, 's2');
    flagsGet.mockResolvedValue({ list: [{ id: 'e1', keywords: { $seen: true }, mailboxIds: { inbox: true } }], notFound: [], state: 's2' });

    expect(await loadDetail('e1')).toBe(first);
  });

  it('rechecks when the list row disagrees even at the same state', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1', { $seen: true })], 's1'));
    await loadDetail('e1');
    // Marked unread from the list before the push for it arrived.
    flagsGet.mockResolvedValue({ list: [{ id: 'e1', keywords: {}, mailboxIds: { inbox: true } }], notFound: [], state: 's2' });

    const checked = await loadDetail('e1', undefined, { keywords: {} });

    expect(flagsGet).toHaveBeenCalledTimes(1);
    expect(checked.keywords).toEqual({});
  });

  it('shows the held copy when the recheck fails', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1')], 's1'));
    const first = await loadDetail('e1');
    noteEmailState(undefined, 's2');
    flagsGet.mockRejectedValue(new Error('offline'));

    expect(await loadDetail('e1')).toBe(first);
  });

  it('drops a held copy the server says is gone', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1')], 's1'));
    await loadDetail('e1');
    noteEmailState(undefined, 's2');
    flagsGet.mockResolvedValue({ list: [], notFound: ['e1'], state: 's2' });

    await expect(loadDetail('e1')).rejects.toThrow('not found');
    expect(peekDetail('e1')).toBeUndefined();
  });

  // A row deleted elsewhere opened "Failed to load email": the viewer could
  // not tell a missing message from a failed load.
  it('tells a message the server no longer has from a failed load', async () => {
    fullGet.mockResolvedValueOnce(fullResponse([], 's1', ['e9']));
    await expect(loadDetail('e9')).rejects.toBeInstanceOf(EmailNotFoundError);

    fullGet.mockResolvedValueOnce(fullResponse([full('e1')], 's1'));
    await loadDetail('e1');
    noteEmailState(undefined, 's2');
    flagsGet.mockResolvedValueOnce({ list: [], notFound: ['e1'], state: 's2' });
    await expect(loadDetail('e1')).rejects.toBeInstanceOf(EmailNotFoundError);

    fullGet.mockRejectedValueOnce(new TypeError('Network request failed'));
    const failed = await loadDetail('e3').catch((err: unknown) => err);
    expect(failed).not.toBeInstanceOf(EmailNotFoundError);
  });

  it('has the viewer say a gone message is no longer available and refresh the list', () => {
    const viewer = fs.readFileSync(path.resolve(__dirname, '..', '..', 'screens/EmailThreadScreen.tsx'), 'utf8');
    const friendly = fs.readFileSync(path.resolve(__dirname, '..', '..', 'lib/friendly-error.ts'), 'utf8');
    expect(viewer).toMatch(/if \(err instanceof EmailNotFoundError\) onGone\?\.\(\);/);
    expect(viewer).toMatch(/const fetched = await ensureDetail\(activeEmailId, \(\) => \{ gone = true; \}, \(err\) => \{ loadError = err; \}\);/);
    expect(viewer).toMatch(/setError\(viewerLoadFailure\(\{ gone, online: useNetworkStore\.getState\(\)\.online, error: loadError \}, t\)\);/);
    expect(friendly).toMatch(/t\('deep_link\.message_not_found', 'This message is no longer available\.'\)/);
    expect(viewer).toMatch(/if \(gone\) void useEmailStore\.getState\(\)\.refreshEmails\(\);/);
  });

  it('rejects with the fetch error when nothing is held', async () => {
    fullGet.mockRejectedValue(new Error('boom'));
    await expect(loadDetail('e1')).rejects.toThrow('boom');
    fullGet.mockResolvedValue(fullResponse([], 's1', ['e2']));
    await expect(loadDetail('e2')).rejects.toThrow('not found');
  });

  it('shows the offline copy first and then only rechecks it', async () => {
    const offline = full('e1');
    await useOfflineCacheStore.getState().put(offline, 100);
    let release!: () => void;
    flagsGet.mockReturnValue(new Promise((resolve) => {
      release = () => resolve({ list: [{ id: 'e1', keywords: { $flagged: true }, mailboxIds: { inbox: true } }], notFound: [], state: 's3' });
    }));

    const pending = loadDetail('e1');
    await flush();
    expect(peekDetail('e1')?.id).toBe('e1');
    release();
    const checked = await pending;

    expect(fullGet).not.toHaveBeenCalled();
    expect(checked.keywords).toEqual({ $flagged: true });
    expect((await useOfflineCacheStore.getState().get('e1'))?.keywords).toEqual({ $flagged: true });
  });

  it('opens the offline copy of a message opened before the cache index was read', async () => {
    await useOfflineCacheStore.getState().put(full('e1'), 100);
    // A cold start: the cache is attached to the account, its index not read yet.
    await useOfflineCacheStore.getState().setAccount(null);
    void useOfflineCacheStore.getState().setAccount('login-1');
    expect(useOfflineCacheStore.getState().hydrated).toBe(false);
    fullGet.mockRejectedValue(new Error('Network request failed'));
    flagsGet.mockRejectedValue(new Error('Network request failed'));

    const email = await loadDetail('e1');

    expect(email.bodyValues).toEqual(full('e1').bodyValues);
    expect(fullGet).not.toHaveBeenCalled();
  });

  it('takes the inline image of an offline copy saved from Stalwart 1.0 into its attachments', async () => {
    const image = { partId: '4', blobId: 'b-img', type: 'image/png', disposition: 'inline', cid: 'logo@x' };
    const offline = { ...full('e1'), attachments: [], htmlBody: [{ partId: '1', type: 'text/html' }, image] } as Email;
    await useOfflineCacheStore.getState().put(offline, 100);
    flagsGet.mockReturnValue(new Promise(() => undefined));

    void loadDetail('e1');
    await flush();
    expect(peekDetail('e1')?.attachments).toEqual([image]);
  });

  it('batches what it holds and what it lacks into one request each', async () => {
    fullGet.mockResolvedValueOnce(fullResponse([full('a'), full('b')], 's1'));
    await loadDetails(['a', 'b']);
    noteEmailState(undefined, 's2');
    // `a` is current again after this recheck; `b` too; `c` and `d` are new.
    flagsGet.mockResolvedValue({
      list: [{ id: 'a', keywords: {}, mailboxIds: { inbox: true } }, { id: 'b', keywords: {}, mailboxIds: { inbox: true } }],
      notFound: [],
      state: 's2',
    });
    fullGet.mockResolvedValueOnce(fullResponse([full('c'), full('d')], 's2'));

    const got = await loadDetails(['a', 'b', 'c', 'd', 'c']);

    expect([...got.keys()].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(flagsGet).toHaveBeenCalledTimes(1);
    expect(flagsGet).toHaveBeenCalledWith(['a', 'b'], undefined, 'high');
    expect(fullGet).toHaveBeenCalledTimes(2);
    expect(fullGet).toHaveBeenLastCalledWith(['c', 'd'], undefined, 'high');
  });

  it('keeps every open message of a long conversation until its page lets go', async () => {
    fullGet.mockImplementation(async (ids: string[]) => fullResponse(ids.map((id) => full(id)), 's1'));
    const ids = Array.from({ length: 60 }, (_, i) => `m${i}`);
    const release = holdDetails(ids);
    await loadDetails(ids);
    await loadDetail('e1');
    expect(ids.filter((id) => !peekDetail(id))).toEqual([]);

    release();
    await loadDetail('e2');
    expect(ids.filter((id) => peekDetail(id)).length).toBeLessThan(40);
  });

  it('keeps messages of different accounts apart', async () => {
    fullGet.mockImplementation(async (ids: string[], accountId?: string) =>
      fullResponse(ids.map((id) => ({ ...full(id), subject: accountId ?? 'own' })), 's1'));

    await loadDetail('e1');
    await loadDetail('e1', 'group');

    expect(fullGet).toHaveBeenCalledTimes(2);
    expect(peekDetail('e1')?.subject).toBe('own');
    expect(peekDetail('e1', 'group')?.subject).toBe('group');
    // Naming the own account explicitly is the same account.
    expect(peekDetail('e1', 'own')?.subject).toBe('own');
  });

  it('keeps an answer that arrives after an account switch with the account it was asked of', async () => {
    const client = jmapClient as unknown as { accountId: string; username: string };
    let release!: () => void;
    fullGet.mockReturnValueOnce(new Promise((resolve) => {
      release = () => resolve(fullResponse([full('e1')], 's1'));
    }));
    const loading = loadDetail('e1');
    try {
      Object.assign(client, { accountId: 'other', username: 'you' });
      release();
      await loading;
      expect(peekDetail('e1')).toBeUndefined();

      fullGet.mockResolvedValue(fullResponse([{ ...full('e1'), subject: 'yours' }], 's1'));
      expect((await loadDetail('e1')).subject).toBe('yours');
      expect(fullGet).toHaveBeenCalledTimes(2);
    } finally {
      Object.assign(client, { accountId: 'own', username: 'me' });
    }
    expect(peekDetail('e1')?.subject).toBeUndefined();
    expect(peekDetail('e1')?.id).toBe('e1');
  });

  it('tells subscribers when a copy arrives or changes', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeEmailCache(listener);
    fullGet.mockResolvedValue(fullResponse([full('e1')], 's1'));
    await loadDetail('e1');
    expect(listener).toHaveBeenCalled();
    listener.mockClear();

    patchDetail('e1', undefined, { keywords: { $flagged: true } });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(peekDetail('e1')?.keywords).toEqual({ $flagged: true });
    unsubscribe();
  });
});

describe('loading a conversation', () => {
  const headers = (ids: string[]) => ids.map((id) => ({ id, threadId: 't1', keywords: {}, mailboxIds: {} }));

  it('fetches member headers once for concurrent loads and keeps them', async () => {
    threadGet.mockResolvedValue(threadResponse('t1', headers(['m1', 'm2'])));

    const [a, b] = await Promise.all([loadThread('t1'), loadThread('t1')]);

    expect(threadGet).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(peekThread('t1')?.ids).toEqual(['m1', 'm2']);
    // Current state: served from memory.
    await loadThread('t1');
    expect(threadGet).toHaveBeenCalledTimes(1);
  });

  it('refetches a conversation once the state moved on, keeping it if that fails', async () => {
    threadGet.mockResolvedValueOnce(threadResponse('t1', headers(['m1'])));
    await loadThread('t1');
    noteEmailState(undefined, 's2');
    threadGet.mockRejectedValueOnce(new Error('offline'));

    const view = await loadThread('t1');

    expect(threadGet).toHaveBeenCalledTimes(2);
    expect(view.ids).toEqual(['m1']);
  });

  it('brings a member copy held from an earlier open up to date with the headers', async () => {
    fullGet.mockResolvedValue(fullResponse([full('m1', { $seen: true })], 's1'));
    const held = await loadDetail('m1');
    threadGet.mockResolvedValue(
      threadResponse('t1', [{ id: 'm1', threadId: 't1', keywords: {}, mailboxIds: { inbox: true } }], 's2'),
    );

    await loadThread('t1');

    expect(peekDetail('m1')?.keywords).toEqual({});
    expect(peekDetail('m1')?.bodyValues).toBe(held.bodyValues);
  });

  it('asks for conversations wanted in the same tick in one request', async () => {
    threadGet.mockResolvedValue({
      threads: {
        tA: { emailIds: ['a1', 'a2'], list: headers(['a1', 'a2']) },
        tB: { emailIds: ['b1'], list: headers(['b1']) },
      },
      notFound: ['tC'],
      state: 's1',
    });

    const [a, b, c] = await Promise.allSettled([loadThread('tA'), loadThread('tB'), loadThread('tC')]);

    expect(threadGet).toHaveBeenCalledTimes(1);
    expect(threadGet).toHaveBeenCalledWith(['tA', 'tB', 'tC'], undefined, 'high');
    expect(a.status === 'fulfilled' && a.value.ids).toEqual(['a1', 'a2']);
    expect(b.status === 'fulfilled' && b.value.ids).toEqual(['b1']);
    expect(c.status).toBe('rejected');
  });

  it('asks each account separately', async () => {
    threadGet.mockImplementation(async (ids: string[]) => ({
      threads: Object.fromEntries(ids.map((id) => [id, { emailIds: ['m'], list: headers(['m']) }])),
      notFound: [],
      state: 's1',
    }));

    await Promise.all([loadThread('t1'), loadThread('t1', 'group')]);

    expect(threadGet).toHaveBeenCalledTimes(2);
    expect(threadGet).toHaveBeenCalledWith(['t1'], undefined, 'high');
    expect(threadGet).toHaveBeenCalledWith(['t1'], 'group', 'high');
  });

  it('keeps a read mark made while the conversation was loading', async () => {
    fullGet.mockResolvedValueOnce(fullResponse([full('m1')], 's1'));
    await loadDetail('m1');
    let answer!: (v: unknown) => void;
    threadGet.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const loading = loadThread('t-m1');
    await flush();
    // Marked read on open, while Thread/get is out.
    patchDetail('m1', undefined, { keywords: { $seen: true } });
    answer(threadResponse('t-m1', [{ id: 'm1', threadId: 't-m1', keywords: {}, mailboxIds: { inbox: true } }], 's2'));
    await loading;

    expect(peekDetail('m1')?.keywords).toEqual({ $seen: true });
    expect(peekThread('t-m1')?.headers.get('m1')?.keywords).toEqual({ $seen: true });
  });

  it('keeps a read mark made while the message itself was loading', async () => {
    let answer!: (v: unknown) => void;
    fullGet.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    threadGet.mockResolvedValueOnce(threadResponse('t-m1', [{ id: 'm1', threadId: 't-m1', keywords: {}, mailboxIds: { inbox: true } }]));
    await loadThread('t-m1');
    const loading = loadDetail('m1');
    await flush();
    patchDetail('m1', undefined, { keywords: { $seen: true } });
    answer(fullResponse([full('m1')], 's2'));

    expect((await loading).keywords).toEqual({ $seen: true });
    expect(peekDetail('m1')?.keywords).toEqual({ $seen: true });
  });

  it('takes the server keywords of a conversation read after the local change', async () => {
    fullGet.mockResolvedValueOnce(fullResponse([full('m1')], 's1'));
    await loadDetail('m1');
    patchDetail('m1', undefined, { keywords: { $seen: true } });
    threadGet.mockResolvedValueOnce(
      threadResponse('t-m1', [{ id: 'm1', threadId: 't-m1', keywords: { $seen: true, $flagged: true }, mailboxIds: { inbox: true } }], 's2'),
    );

    await loadThread('t-m1');

    expect(peekDetail('m1')?.keywords).toEqual({ $seen: true, $flagged: true });
  });

  it('applies local keyword changes to the conversation headers too', async () => {
    threadGet.mockResolvedValue(threadResponse('t1', headers(['m1'])));
    await loadThread('t1');

    patchDetail('m1', undefined, { keywords: { $seen: true } });

    expect(peekThread('t1')?.headers.get('m1')?.keywords).toEqual({ $seen: true });
  });
});

describe('prefetchMessage', () => {
  it('starts the body and the conversation so the viewer joins them', async () => {
    fullGet.mockResolvedValue(fullResponse([full('e1')], 's1'));
    threadGet.mockResolvedValue(threadResponse('t-e1', headers1()));

    prefetchMessage({ id: 'e1', threadId: 't-e1', keywords: {}, mailboxIds: { inbox: true } });
    await Promise.all([loadDetail('e1'), loadThread('t-e1')]);

    expect(fullGet).toHaveBeenCalledTimes(1);
    expect(threadGet).toHaveBeenCalledTimes(1);
  });

  it('remembers the tapped row so the viewer can paint its header', () => {
    fullGet.mockReturnValue(new Promise(() => undefined));
    threadGet.mockReturnValue(new Promise(() => undefined));
    const row = { ...full('e1'), subject: 'Lunch?', bodyValues: undefined } as Email;

    prefetchMessage(row, 'group');

    expect(peekRow('e1', 'group')?.subject).toBe('Lunch?');
    expect(peekRow('e1')).toBeUndefined();
  });

  it('does not remember a bare id as a row', () => {
    fullGet.mockReturnValue(new Promise(() => undefined));
    rememberRows([{ id: 'e9', threadId: 't9' } as Email]);
    expect(peekRow('e9')).toBeUndefined();
  });

  it('starts body fetch without awaiting offline hydration when skipOfflineWait is set online', async () => {
    useOfflineCacheStore.setState({ hydrated: false });
    let resolveHydrate!: () => void;
    const hydrateSpy = vi.spyOn(useOfflineCacheStore.getState(), 'hydrate').mockImplementation(
      () => new Promise<void>((res) => { resolveHydrate = res; }),
    );
    fullGet.mockResolvedValueOnce(fullResponse([full('e-fast')], 's1'));

    const loaded = await prefetchMessage(
      { id: 'e-fast', threadId: 't-fast', subject: 'Fast', receivedAt: '2026-09-01T10:00:00Z' },
      undefined,
      { skipOfflineWait: true },
    );

    expect(loaded?.id).toBe('e-fast');
    expect(fullGet).toHaveBeenCalledTimes(1);
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    resolveHydrate();
    hydrateSpy.mockRestore();
  });

  it('shows the copy kept with the notification before the server answers, and downloads no body', async () => {
    const source = { owner: 'login-1', jmapAccountId: 'own' };
    await savePushedBody(source, full('e-push'));
    let answer!: (value: unknown) => void;
    flagsGet.mockImplementationOnce(() => new Promise((res) => { answer = res; }));

    const opening = prefetchMessage(
      { id: 'e-push', threadId: '', receivedAt: '2026-09-01T10:00:00Z' },
      undefined,
      { skipOfflineWait: true, pushed: source },
    );
    await vi.waitFor(() => expect(peekDetail('e-push')).toBeDefined());
    await vi.waitFor(() => expect(flagsGet).toHaveBeenCalledTimes(1));
    answer({ list: [{ id: 'e-push', keywords: { $seen: true }, mailboxIds: { inbox: true } }], notFound: [], state: 's2' });

    expect((await opening)?.keywords).toEqual({ $seen: true });
    expect(fullGet).not.toHaveBeenCalled();
  });

  it('has the kept copy in hand before the viewer opens, and does not wait for the server when there is none', async () => {
    const source = { owner: 'login-1', jmapAccountId: 'own' };
    await savePushedBody(source, full('e-ready'));
    flagsGet.mockImplementationOnce(() => new Promise(() => undefined));
    void prefetchMessage({ id: 'e-ready', threadId: '' }, undefined, { skipOfflineWait: true, pushed: source });
    void prefetchMessage({ id: 'e-ready', threadId: '' }, undefined, { skipOfflineWait: true, pushed: source });
    await savedCopyRead('e-ready');
    expect(peekDetail('e-ready')?.bodyValues).toBeDefined();

    fullGet.mockImplementationOnce(() => new Promise(() => undefined));
    void prefetchMessage({ id: 'e-none', threadId: '' }, undefined, { skipOfflineWait: true, pushed: source });
    await savedCopyRead('e-none');
    expect(peekDetail('e-none')).toBeUndefined();
  });

  it('still opens the kept copy when the server cannot be reached', async () => {
    const source = { owner: 'login-1', jmapAccountId: 'own' };
    await savePushedBody(source, full('e-off'));
    flagsGet.mockRejectedValueOnce(new Error('offline'));
    const opened = await prefetchMessage({ id: 'e-off', threadId: '' }, undefined, { skipOfflineWait: true, pushed: source });
    expect(opened?.bodyValues).toBeDefined();
  });

  function headers1() {
    return [{ id: 'e1', threadId: 't-e1', keywords: {}, mailboxIds: {} }];
  }
});

describe('clearing the cache', () => {
  it('drops what it holds and keeps a load still in flight from refilling it', async () => {
    fullGet.mockResolvedValueOnce(fullResponse([full('e1')], 's1'));
    await loadDetail('e1');
    let release!: () => void;
    fullGet.mockReturnValueOnce(new Promise((resolve) => {
      release = () => resolve(fullResponse([full('e2')], 's1'));
    }));
    const inFlight = loadDetail('e2');

    clearEmailDetailCache();
    release();
    await inFlight;

    expect(peekDetail('e1')).toBeUndefined();
    expect(peekDetail('e2')).toBeUndefined();
  });
});
