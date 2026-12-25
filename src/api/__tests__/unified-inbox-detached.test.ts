import { describe, it, expect, vi, beforeEach } from 'vitest';

// Accounts other than the live one are read with their stored credentials,
// straight from their own server.

const server = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
}));

vi.mock('../../lib/client-cert', () => ({ secureFetch: server.fetch }));
const signIn = vi.hoisted(() => ({ token: null as string | null }));
vi.mock('../../lib/stored-token-refresh', () => ({
  freshStoredCredentials: async (_id: string, creds: object) => (signIn.token ? { ...creds, accessToken: signIn.token } : creds),
}));

vi.mock('../jmap-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../jmap-client')>();
  return {
    ...actual,
    jmapClient: {
      isConnected: false,
      getStoredCredentials: vi.fn(async () => ({ serverUrl: 'https://other.example', username: 'bob', password: 'pw' })),
    },
  };
});

import { fetchUnifiedInbox, resetUnifiedCache } from '../unified-inbox';

const SESSION = {
  apiUrl: 'https://other.example/jmap/',
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'b' },
  accounts: {
    b: { name: 'bob', isPersonal: true, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
    g1: { name: 'Support', isPersonal: false, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
    g2: { name: 'Sales', isPersonal: false, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
  },
  capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 4 } },
};

function json(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function answer(calls: Array<[string, Record<string, unknown>, string]>) {
  return calls.map(([name, , id]) => {
    if (name === 'Mailbox/get') return [name, { list: [{ id: 'in', role: 'inbox', name: 'Inbox' }] }, id];
    if (name === 'Email/query') return [name, { ids: ['m1'], total: 1 }, id];
    if (name === 'Email/get') return [name, { list: [{ id: 'm1', threadId: 't', receivedAt: '2026-12-01T00:00:00Z', mailboxIds: { in: true } }] }, id];
    return [name, {}, id];
  });
}

beforeEach(() => {
  resetUnifiedCache();
  signIn.token = null;
  server.fetch.mockReset();
});

describe('a detached account in the unified inbox', () => {
  it('asks /jmap/session, which keeps the Authorization header on iOS', async () => {
    server.fetch.mockImplementation(async (url, init) => {
      if (url === 'https://other.example/jmap/session') return json(200, SESSION);
      if (url === 'https://other.example/jmap/') {
        return json(200, { methodResponses: answer(JSON.parse(String(init?.body)).methodCalls) });
      }
      // The well-known path redirects, and iOS drops the header on the way.
      return json(200, { accounts: {}, primaryAccounts: {} });
    });

    const result = await fetchUnifiedInbox(['bob@other.example']);

    expect(result.errors).toEqual({});
    expect(result.emails.map((e) => e.id)).toEqual(['m1']);
    expect(server.fetch.mock.calls[0][0]).toBe('https://other.example/jmap/session');
  });

  it('says so when the messages of a page are refused, and reads a long page in parts', async () => {
    const all = ['m1', 'm2', 'm3', 'm4', 'm5'];
    let max = 2;
    server.fetch.mockImplementation(async (url, init) => {
      if (url === 'https://other.example/jmap/session') {
        return json(200, { ...SESSION, capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet: max } } });
      }
      const calls = JSON.parse(String(init?.body)).methodCalls as Array<[string, Record<string, any>, string]>;
      if (calls[0][0] === 'Mailbox/get') return json(200, { methodResponses: answer(calls) });
      const { position, limit } = calls[0][1];
      const ids = all.slice(position, position + limit);
      return json(200, { methodResponses: [
        ['Email/query', { ids, total: all.length }, '0'],
        ids.length > 2
          ? ['error', { type: 'requestTooLarge' }, '1']
          : ['Email/get', { list: ids.map((id) => ({ id, threadId: id, receivedAt: '2026-12-01T00:00:00Z', mailboxIds: { in: true } })) }, '1'],
      ] });
    });

    const result = await fetchUnifiedInbox(['bob@other.example'], 4);
    expect(result.emails.map((e) => e.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(result.hasMore).toBe(true);

    resetUnifiedCache();
    max = 500;
    expect((await fetchUnifiedInbox(['bob@other.example'], 4)).errors).toEqual({ 'bob@other.example': 'requestTooLarge' });
  });

  it('goes on with a fresh access token when the one it kept has run out', async () => {
    signIn.token = 'one';
    let valid = 'Bearer one';
    server.fetch.mockImplementation(async (url, init) => {
      if ((init?.headers as Record<string, string>).Authorization !== valid) return json(401, {});
      if (url === 'https://other.example/jmap/session') return json(200, SESSION);
      return json(200, { methodResponses: answer(JSON.parse(String(init?.body)).methodCalls) });
    });
    await fetchUnifiedInbox(['bob@other.example']);

    signIn.token = 'two';
    valid = 'Bearer two';
    const result = await fetchUnifiedInbox(['bob@other.example']);
    expect(result.errors).toEqual({});
    expect(result.emails.map((e) => e.id)).toEqual(['m1']);
  });

  it('falls back to /.well-known/jmap where /jmap/session is missing', async () => {
    server.fetch.mockImplementation(async (url, init) => {
      if (url === 'https://other.example/jmap/session') return json(404, {});
      if (url === 'https://other.example/.well-known/jmap') return json(200, SESSION);
      return json(200, { methodResponses: answer(JSON.parse(String(init?.body)).methodCalls) });
    });

    const result = await fetchUnifiedInbox(['bob@other.example']);

    expect(result.errors).toEqual({});
    expect(result.emails.map((e) => e.id)).toEqual(['m1']);
  });
  it("keeps its requests within the server's maxConcurrentRequests and replays a refused one (#172)", async () => {
    vi.useFakeTimers();
    try {
      const session = { ...SESSION, capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 1 } } };
      const refusal = { type: 'urn:ietf:params:jmap:error:limit', status: 400, limit: 'maxConcurrentRequests' };
      let inFlight = 0;
      let most = 0;
      let refused = 0;
      server.fetch.mockImplementation(async (url, init) => {
        if (url === 'https://other.example/jmap/session') return json(200, session);
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        // The first API request finds the server busy with another client.
        if (refused === 0) {
          refused += 1;
          return json(400, refusal);
        }
        return json(200, { methodResponses: answer(JSON.parse(String(init?.body)).methodCalls) });
      });

      const p = fetchUnifiedInbox(['bob@other.example'], 25, { includeGroup: true });
      await vi.advanceTimersByTimeAsync(5000);
      const result = await p;

      expect(result.errors).toEqual({});
      expect(result.emails).toHaveLength(3);
      expect(refused).toBe(1);
      expect(most).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('lists from the folders it read before while it reads them again after a minute', async () => {
    vi.useFakeTimers();
    try {
      let folderReads = 0;
      let hangFolders = false;
      server.fetch.mockImplementation(async (url, init) => {
        if (url === 'https://other.example/jmap/session') return json(200, SESSION);
        const calls = JSON.parse(String(init?.body)).methodCalls;
        if (calls[0][0] === 'Mailbox/get') {
          folderReads += 1;
          if (hangFolders) await new Promise(() => undefined);
        }
        return json(200, { methodResponses: answer(calls) });
      });

      expect((await fetchUnifiedInbox(['bob@other.example'])).emails).toHaveLength(1);
      expect(folderReads).toBe(1);

      vi.setSystemTime(Date.now() + 61_000);
      hangFolders = true;
      // The folder read never answers: the list must not wait for it.
      const second = await fetchUnifiedInbox(['bob@other.example']);

      expect(second.errors).toEqual({});
      expect(second.emails.map((e) => e.id)).toEqual(['m1']);
      expect(folderReads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
