import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeJmap } from '../../stores/__tests__/fake-jmap-server';

// The unified views use the connected client for the live account and stored
// credentials for the others. Which account is live followed the old
// host-only id rule, so with a client signed in to :8016 an account from the
// days before ports (me@10.10.10.62, on :8120) was taken for the live one and
// asked the :8016 server for its mail. The live account's id is the one
// generateAccountId gives, registry included.

const server = vi.hoisted(() => ({ current: null as null | ReturnType<typeof import('../../stores/__tests__/fake-jmap-server').createFakeJmap> }));
const client = vi.hoisted(() => ({
  request: null as unknown as ReturnType<typeof import('vitest').vi.fn>,
  getStoredCredentials: null as unknown as ReturnType<typeof import('vitest').vi.fn>,
}));

vi.mock('../jmap-client', () => {
  client.request = vi.fn(async (calls: Array<[string, Record<string, unknown>, string]>) => {
    if (calls[0][0] === 'Mailbox/get') {
      const accountId = calls[0][1].accountId as string;
      return { methodResponses: [['Mailbox/get', { accountId, list: [{ id: `${accountId}-in`, role: 'inbox', name: 'Inbox' }] }, calls[0][2]]] };
    }
    return server.current!.request(calls as never);
  });
  client.getStoredCredentials = vi.fn(async () => null);
  return {
    jmapClient: {
      isConnected: true,
      accountId: 'c',
      username: 'me',
      serverUrl: 'http://10.10.10.62:8016',
      currentSession: { apiUrl: 'http://10.10.10.62:8016/jmap/', accounts: {} },
      getSharedMailAccounts: () => [],
      request: client.request,
      getStoredCredentials: client.getStoredCredentials,
    },
    rewriteSessionUrl: (u: string) => u,
    extractOrigin: (u: string) => u,
    parseRetryAfter: () => 0,
    REQUEST_TIMEOUT_MS: 30000,
  };
});

import { jmapClient } from '../jmap-client';
import {
  emptyUnifiedRole, fetchUnifiedInbox, keepUnreachableAccounts, moveUnifiedEmails, positionsAfterPage, putBackRows, resetUnifiedCache, shiftPositions,
} from '../unified-inbox';
import { setKnownAccounts } from '../../lib/account-utils';

const OLD_8120 = 'me@10.10.10.62';
const LIVE_8016 = 'me@10.10.10.62:8016';

beforeEach(() => {
  resetUnifiedCache();
  client.request.mockClear();
  client.getStoredCredentials.mockClear();
  server.current = createFakeJmap({
    c: [{
      id: 'a', threadId: 't-a', size: 1, hasAttachment: false, mailboxIds: { 'c-in': true }, keywords: {},
      receivedAt: '2026-10-20T10:00:00Z', subject: 'On 8016', preview: '',
    }],
  });
  setKnownAccounts([
    { id: OLD_8120, username: 'me', serverUrl: 'http://10.10.10.62:8120' },
    { id: LIVE_8016, username: 'me', serverUrl: 'http://10.10.10.62:8016' },
  ]);
});

describe('the live account in the unified views', () => {
  it('is not an older host-only account on another port of the same host', async () => {
    await fetchUnifiedInbox([OLD_8120], 25, {}).catch(() => undefined);
    expect(client.request).not.toHaveBeenCalled();
    expect(client.getStoredCredentials).toHaveBeenCalledWith(OLD_8120);
  });

  it('stops emptying its Trash once the client serves another account', async () => {
    const served = jmapClient as unknown as { username: string };
    client.request.mockImplementationOnce(async (calls: Array<[string, Record<string, unknown>, string]>) => {
      served.username = 'someone-else';
      return { methodResponses: [['Mailbox/get', { list: [{ id: 'c-trash', role: 'trash', name: 'Trash' }] }, calls[0][2]]] };
    });
    try {
      // This account can't be read on its own here, so the emptying stops.
      expect(await emptyUnifiedRole([LIVE_8016], 'trash')).toEqual({ destroyed: 0, failed: 1 });
      expect(client.request).toHaveBeenCalledTimes(1);
      expect(client.getStoredCredentials).toHaveBeenCalledWith(LIVE_8016);
    } finally {
      served.username = 'me';
    }
  });

  it('goes on through its own sign-in when a request is overtaken by a switch', async () => {
    const served = jmapClient as unknown as { username: string };
    client.request.mockImplementationOnce(async () => {
      served.username = 'someone-else';
      throw Object.assign(new Error('Another account was opened'), { name: 'SessionSupersededError' });
    });
    try {
      // No sign-in is stored for it here, which is what the view then says.
      const { errors } = await fetchUnifiedInbox([LIVE_8016], 25, {});
      expect(client.getStoredCredentials).toHaveBeenCalledWith(LIVE_8016);
      expect(errors[LIVE_8016]).not.toBe('Another account was opened');
    } finally {
      served.username = 'me';
    }
  });

  it('is the account with the port the client is signed in to', async () => {
    const result = await fetchUnifiedInbox([LIVE_8016], 25, {});
    expect(client.getStoredCredentials).not.toHaveBeenCalled();
    expect(result.emails.map((e) => e.subject)).toEqual(['On 8016']);
  });
});

describe('a unified view read again', () => {
  const row = (sourceAccountId: string, jmapAccountId: string, id: string, day: number) => ({
    id, sourceAccountId, jmapAccountId, receivedAt: `2026-10-${day}T10:00:00Z`,
  }) as never;

  it('keeps the rows of an account that could not be read, and only those', () => {
    const shown = {
      emails: [row('a', '1', 'a1', 20), row('b', '1', 'b1', 19), row('b', 'team', 'g1', 18), row('gone', '1', 'x1', 17)],
      positions: { 'a|1': 25, 'b|1': 50, 'b|team': 25, 'gone|1': 25 },
    };
    const read = {
      emails: [row('a', '1', 'a2', 21), row('b', 'team', 'g2', 16)],
      positions: { 'a|1': 1, 'b|team': 1 }, errors: { b: 'Not reachable' }, hasMore: false,
    };
    const kept = keepUnreachableAccounts(shown, read);
    expect(kept.emails.map((e) => e.id)).toEqual(['a2', 'b1', 'g2']);
    expect(kept.positions).toEqual({ 'a|1': 1, 'b|1': 50, 'b|team': 1 });
    expect(keepUnreachableAccounts(shown, { ...read, errors: {} }).emails).toEqual(read.emails);
  });
});

describe('the next page of a unified view', () => {
  const row = (id: string) => ({ id, sourceAccountId: LIVE_8016, jmapAccountId: 'c' }) as never;

  it('starts where the rows on screen end after some were moved or came back', () => {
    const positions = { [`${LIVE_8016}|c`]: 25, 'other|x': 25 };
    const moved = shiftPositions(positions, [row('a'), row('b')], -1);
    expect(moved).toEqual({ [`${LIVE_8016}|c`]: 23, 'other|x': 25 });
    expect(shiftPositions(moved, [row('a')], 1)).toEqual({ [`${LIVE_8016}|c`]: 24, 'other|x': 25 });
  });

  it('has the rows of a failed action back where they were, and its cursor', () => {
    const mail = (id: string, day: number, seen = false) => ({
      id, sourceAccountId: 'a', jmapAccountId: '1', receivedAt: `2026-10-${day}T10:00:00Z`, keywords: seen ? { $seen: true } : {},
    }) as never;
    const ids = (shown: { emails: Array<{ id: string }> }) => shown.emails.map((e) => e.id);
    // Archived, and read in All unread, while the account can't be reached.
    const archived = putBackRows({ emails: [mail('x', 20), mail('z', 18)], positions: { 'a|1': 24 } }, [mail('y', 19)], () => true);
    expect(ids(archived)).toEqual(['x', 'y', 'z']);
    expect(archived.positions).toEqual({ 'a|1': 25 });
    const unread = (e: { keywords?: Record<string, boolean> }) => !e.keywords?.$seen;
    const read = putBackRows({ emails: [mail('x', 20), mail('y', 19, true)], positions: { 'a|1': 24 } }, [mail('y', 19)], unread);
    expect(ids(read)).toEqual(['x', 'y']);
    expect(read.emails[1].keywords).toEqual({});
    expect(read.positions).toEqual({ 'a|1': 25 });
    // A list read meanwhile holds the row already.
    expect(putBackRows({ emails: [mail('y', 19)], positions: { 'a|1': 25 } }, [mail('y', 19)], () => true).positions).toEqual({ 'a|1': 25 });
  });

  it('is asked for again for an account whose rows changed while it was on its way', () => {
    expect(positionsAfterPage({ a: 25, b: 25 }, { a: 24, b: 25 }, { a: 50, b: 50 })).toEqual({ a: 24, b: 50 });
  });

  it('waits for a move that is still under way', async () => {
    const order: string[] = [];
    client.request.mockImplementation(async (calls: Array<[string, Record<string, unknown>, string]>) => {
      const [name, , id] = calls[0];
      if (name === 'Mailbox/get') {
        return { methodResponses: [[name, { list: [{ id: 'c-in', role: 'inbox', name: 'Inbox' }, { id: 'c-ar', role: 'archive', name: 'Archive' }] }, id]] };
      }
      if (name === 'Email/set') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(name);
        return { methodResponses: [[name, { updated: {} }, id]] };
      }
      order.push(name);
      return server.current!.request(calls as never);
    });
    const move = moveUnifiedEmails([row('a')], 'archive');
    await fetchUnifiedInbox([LIVE_8016], 25, { positions: { [`${LIVE_8016}|c`]: 1 } });
    await move;
    expect(order).toEqual(['Email/set', 'Email/query']);
  });
});
