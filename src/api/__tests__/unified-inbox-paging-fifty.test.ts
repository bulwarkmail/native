import { describe, it, expect, vi, beforeEach } from 'vitest';

const server = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
}));

vi.mock('../../lib/client-cert', () => ({ secureFetch: server.fetch }));
vi.mock('../../lib/stored-token-refresh', () => ({
  freshStoredCredentials: async (_id: string, creds: object) => creds,
}));
vi.mock('../jmap-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../jmap-client')>();
  return {
    ...actual,
    jmapClient: {
      isConnected: false,
      getStoredCredentials: vi.fn(async (id: string) => {
        const at = id.lastIndexOf('@');
        const username = at >= 0 ? id.slice(0, at) : id;
        const host = at >= 0 ? id.slice(at + 1) : 'mail.example.org';
        return {
          serverUrl: `https://${host}`,
          username,
          password: 'pw',
        };
      }),
    },
  };
});

import { REQUEST_TIMEOUT_MS } from '../jmap-client';
import { fetchUnifiedInbox, resetUnifiedCache } from '../unified-inbox';

interface FakeMessage {
  id: string;
  receivedAt: string;
}

function json(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function userFromAuth(init?: RequestInit): string {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const auth = headers.Authorization ?? headers.authorization ?? '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    return decoded.split(':')[0];
  }
  return '';
}

function installFiftyServer(
  mailboxesByAccount: Map<string, FakeMessage[]>,
  opts: { failOnceFor?: Set<string>; delayMs?: number; hangHosts?: Set<string> } = {},
) {
  let inFlight = 0;
  let maxInFlight = 0;
  const inFlightByHost = new Map<string, number>();
  const maxInFlightByHost = new Map<string, number>();
  const requestsByHost = new Map<string, number>();
  let queryCalls = 0;
  const askedLimitByAccount = new Map<string, number[]>();

  server.fetch.mockImplementation(async (url, init) => {
    const host = new URL(url).hostname;
    const user = userFromAuth(init) || host.split('.')[0];
    requestsByHost.set(host, (requestsByHost.get(host) ?? 0) + 1);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const hostNow = (inFlightByHost.get(host) ?? 0) + 1;
    inFlightByHost.set(host, hostNow);
    maxInFlightByHost.set(host, Math.max(maxInFlightByHost.get(host) ?? 0, hostNow));
    try {
      if (opts.hangHosts?.has(host)) {
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (url.endsWith('/jmap/session')) {
        return json(200, {
          apiUrl: `https://${host}/jmap/`,
          primaryAccounts: { 'urn:ietf:params:jmap:mail': `acc-${user}` },
          accounts: {
            [`acc-${user}`]: { name: user, isPersonal: true, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
          },
          capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 4, maxObjectsInGet: 500 } },
        });
      }
      const calls = JSON.parse(String(init?.body)).methodCalls as Array<[string, Record<string, any>, string]>;
      if (calls[0][0] === 'Mailbox/get') {
        return json(200, {
          methodResponses: [['Mailbox/get', { list: [{ id: 'in', role: 'inbox', name: 'Inbox' }] }, calls[0][2]]],
        });
      }
      queryCalls += 1;
      if (opts.failOnceFor?.has(user)) {
        opts.failOnceFor.delete(user);
        return json(503, {});
      }
      const { position = 0, limit = 25 } = calls[0][1];
      const list = askedLimitByAccount.get(user) ?? [];
      list.push(limit);
      askedLimitByAccount.set(user, list);
      const msgs = mailboxesByAccount.get(user) ?? [];
      const slice = msgs.slice(position, position + limit);
      return json(200, {
        methodResponses: [
          ['Email/query', { ids: slice.map((m) => m.id), total: msgs.length }, '0'],
          ['Email/get', {
            list: slice.map((m) => ({
              id: m.id,
              threadId: `t-${m.id}`,
              receivedAt: m.receivedAt,
              mailboxIds: { in: true },
              keywords: {},
              size: 100,
              hasAttachment: false,
            })),
          }, '1'],
        ],
      });
    } finally {
      inFlight -= 1;
      inFlightByHost.set(host, (inFlightByHost.get(host) ?? 1) - 1);
    }
  });

  return {
    get maxInFlight() { return maxInFlight; },
    get queryCalls() { return queryCalls; },
    resetQueryCalls() { queryCalls = 0; },
    askedLimitByAccount,
    maxInFlightByHost,
    requestsByHost,
  };
}

function makeMessages(user: string, count: number, baseMs: number): FakeMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${user}-m${i}`,
    receivedAt: new Date(baseMs - i * 60_000).toISOString(),
  }));
}

beforeEach(() => {
  resetUnifiedCache();
  server.fetch.mockReset();
});

describe('unified inbox scaling and paging up to 50 accounts', () => {
  it('loads the full 25 messages per account for up to 10 accounts without extra rounds', async () => {
    const accounts = Array.from({ length: 10 }, (_, i) => `u${i}@u${i}.example.org`);
    const data = new Map<string, FakeMessage[]>();
    const todayBase = Date.UTC(2026, 11, 28, 12, 0, 0);
    const oldBase = Date.UTC(2026, 10, 1, 12, 0, 0);
    data.set('u0', makeMessages('u0', 100, todayBase));
    for (let i = 1; i < 10; i++) data.set(`u${i}`, makeMessages(`u${i}`, 30, oldBase - i * 1000));
    const stats = installFiftyServer(data);

    const page1 = await fetchUnifiedInbox(accounts);

    expect(page1.errors).toEqual({});
    expect(page1.emails).toHaveLength(250);
    expect(page1.hasMore).toBe(true);
    expect(stats.askedLimitByAccount.get('u0')).toEqual([25]);
  });

  it('bounds concurrency and shrinks per-account page size for 50 accounts without skipping or repeating any message', async () => {
    const accounts = Array.from({ length: 50 }, (_, i) => `u${i}@mail.example.org`);
    const data = new Map<string, FakeMessage[]>();
    const expectedIds = new Set<string>();
    // Mix of empty, small, medium and busy accounts across all 50 on one server.
    for (let i = 0; i < 50; i++) {
      const count = i === 0 ? 35 : i === 1 ? 17 : i % 5 === 0 ? 0 : i % 3 === 0 ? 3 : 8;
      const msgs = makeMessages(`u${i}`, count, 1_700_000_000_000 - i * 13_000);
      data.set(`u${i}`, msgs);
      for (const m of msgs) expectedIds.add(`u${i}@mail.example.org:${m.id}`);
    }
    const failOnceFor = new Set(['u2']);
    const stats = installFiftyServer(data, { failOnceFor, delayMs: 2 });

    const seen = new Set<string>();
    let duplicates = 0;
    let positions: Record<string, number> = {};
    let exhausted: Record<string, true> = {};
    let pages = 0;

    for (;;) {
      const page = await fetchUnifiedInbox(accounts, undefined, { positions, exhausted });
      pages += 1;
      if (pages === 1) {
        // Must not load 25 per account (1,250) on page 1, and must bound concurrency.
        expect(page.emails.length).toBeLessThanOrEqual(250);
        expect(stats.maxInFlight).toBeGreaterThan(1);
        expect(stats.maxInFlight).toBeLessThanOrEqual(4);
      }
      for (const e of page.emails) {
        const key = `${e.sourceAccountId}:${e.id}`;
        if (seen.has(key)) duplicates += 1;
        seen.add(key);
      }
      positions = page.positions;
      exhausted = page.exhausted ?? {};
      if (!page.hasMore && Object.keys(page.errors).length === 0) break;
      if (pages > 20) throw new Error('Paging did not terminate');
    }

    expect(duplicates).toBe(0);
    expect(seen.size).toBe(expectedIds.size);
    expect(seen).toEqual(expectedIds);
    // Exhausted accounts were not queried on later pages (u0 had 35 msgs across ~7 pages,
    // while empty accounts were queried only once).
    expect(stats.askedLimitByAccount.get('u5')).toHaveLength(1);
  });

  it('fills page 1 with the true newest 50 messages when one busy account dominates 49 quiet ones', async () => {
    const accounts = Array.from({ length: 50 }, (_, i) => `u${i}@u${i}.example.org`);
    const data = new Map<string, FakeMessage[]>();
    const todayBase = Date.UTC(2026, 11, 28, 12, 0, 0);
    const oldBase = Date.UTC(2026, 10, 1, 12, 0, 0);
    // 1 busy account with 200 messages from today; 49 quiet accounts with 1 weeks-old message each.
    data.set('u0', makeMessages('u0', 200, todayBase));
    for (let i = 1; i < 50; i++) {
      data.set(`u${i}`, makeMessages(`u${i}`, 1, oldBase - i * 3600_000));
    }
    const stats = installFiftyServer(data);

    const page1 = await fetchUnifiedInbox(accounts);

    expect(page1.errors).toEqual({});
    expect(page1.hasMore).toBe(true);
    // Top 50 rows must be u0's 50 newest messages from today, not 5 today + 45 old.
    const top50 = page1.emails.slice(0, 50);
    expect(top50).toHaveLength(50);
    expect(top50.map((e) => e.id)).toEqual(Array.from({ length: 50 }, (_, i) => `u0-m${i}`));
    // Quiet accounts were queried once; busy account needed only 1 follow-up round (2 queries total).
    expect(stats.askedLimitByAccount.get('u1')).toEqual([5]);
    expect(stats.askedLimitByAccount.get('u0')).toEqual([5, 45]);

    // Next page starts cleanly at u0-m50 with no skips and no duplicates.
    const page2 = await fetchUnifiedInbox(accounts, undefined, {
      positions: page1.positions,
      exhausted: page1.exhausted,
    });
    expect(page2.emails[0]?.id).toBe('u0-m50');
    const ids1 = new Set(page1.emails.map((e) => e.id));
    expect(page2.emails.every((e) => !ids1.has(e.id))).toBe(true);
  });

  it('fills further pages with the true next 50 messages even when quiet accounts are not exhausted', async () => {
    const accounts = Array.from({ length: 50 }, (_, i) => `u${i}@u${i}.example.org`);
    const data = new Map<string, FakeMessage[]>();
    const todayBase = Date.UTC(2026, 11, 28, 12, 0, 0);
    const oldBase = Date.UTC(2026, 10, 1, 12, 0, 0);
    // 1 busy account with 200 messages today; 49 quiet accounts with 20 old messages each (none exhausted on page 1).
    data.set('u0', makeMessages('u0', 200, todayBase));
    for (let i = 1; i < 50; i++) {
      data.set(`u${i}`, makeMessages(`u${i}`, 20, oldBase - i * 3600_000));
    }
    installFiftyServer(data);

    const page1 = await fetchUnifiedInbox(accounts);
    expect(page1.emails.slice(0, 50).map((e) => e.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `u0-m${i}`),
    );

    const page2 = await fetchUnifiedInbox(accounts, undefined, {
      positions: page1.positions,
      exhausted: page1.exhausted,
    });
    expect(page2.errors).toEqual({});
    expect(page2.emails.slice(0, 50).map((e) => e.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `u0-m${50 + i}`),
    );
  });

  it('tops up accounts whose oldest loaded message equals the 50th newest timestamp', async () => {
    const accounts = Array.from({ length: 50 }, (_, i) => `u${i}@u${i}.example.org`);
    const data = new Map<string, FakeMessage[]>();
    const sameTs = new Date(Date.UTC(2026, 11, 28, 12, 0, 0)).toISOString();
    const olderTs = new Date(Date.UTC(2026, 11, 27, 12, 0, 0)).toISOString();
    // u0 has 15 messages at sameTs + 5 older; u1..u9 have 5 at sameTs + 5 older; u10..u49 have 5 older.
    // Round 1 loads 5 from each -> exactly 50 messages at sameTs (cutoff === sameTs).
    data.set('u0', [
      ...Array.from({ length: 15 }, (_, i) => ({ id: `u0-same-${i}`, receivedAt: sameTs })),
      ...Array.from({ length: 5 }, (_, i) => ({ id: `u0-old-${i}`, receivedAt: olderTs })),
    ]);
    for (let i = 1; i < 10; i++) {
      data.set(`u${i}`, [
        ...Array.from({ length: 5 }, (_, j) => ({ id: `u${i}-same-${j}`, receivedAt: sameTs })),
        ...Array.from({ length: 5 }, (_, j) => ({ id: `u${i}-old-${j}`, receivedAt: olderTs })),
      ]);
    }
    for (let i = 10; i < 50; i++) {
      data.set(`u${i}`, Array.from({ length: 5 }, (_, j) => ({ id: `u${i}-old-${j}`, receivedAt: olderTs })));
    }
    installFiftyServer(data);

    const page1 = await fetchUnifiedInbox(accounts);

    const u0SameLoaded = page1.emails.filter((e) => e.id.startsWith('u0-same-'));
    expect(u0SameLoaded).toHaveLength(15);
  });

  it('isolates concurrency per mail server and skips remaining accounts on a server that never answers after one timeout', async () => {
    vi.useFakeTimers();
    try {
      const deadAccounts = Array.from({ length: 20 }, (_, i) => `d${i}@dead.example.org`);
      const goodAccounts = Array.from({ length: 10 }, (_, i) => `g${i}@good.example.org`);
      const data = new Map<string, FakeMessage[]>();
      for (let i = 0; i < 10; i++) data.set(`g${i}`, makeMessages(`g${i}`, 3, 1_700_000_000_000 - i * 1000));
      const stats = installFiftyServer(data, { hangHosts: new Set(['dead.example.org']) });

      // Put all 20 dead accounts first: healthy accounts on good.example.org must not wait behind them.
      const pending = fetchUnifiedInbox([...deadAccounts, ...goodAccounts]);

      // Before the 30s timeout fires, good.example.org has already been queried (up to 4 at a time).
      await vi.advanceTimersByTimeAsync(100);
      expect(stats.requestsByHost.get('good.example.org')).toBeGreaterThan(0);
      expect(stats.maxInFlightByHost.get('good.example.org')).toBeLessThanOrEqual(4);
      expect(stats.requestsByHost.get('dead.example.org')).toBeLessThanOrEqual(4);

      // One single timeout finishes all 20 dead accounts; the remaining 16 are skipped with the same error.
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      const res = await pending;

      expect(res.emails).toHaveLength(30);
      for (const id of goodAccounts) expect(res.errors[id]).toBeUndefined();
      const firstDeadErr = res.errors[deadAccounts[0]];
      expect(firstDeadErr).toMatch(/timed out/i);
      for (const id of deadAccounts) expect(res.errors[id]).toBe(firstDeadErr);
      // At most the initial wave of 4 hit dead.example.org; the other 16 accounts never asked it.
      expect(stats.requestsByHost.get('dead.example.org')).toBeLessThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps other accounts on the same server when one account times out, including a late answer', async () => {
    vi.useFakeTimers();
    try {
      const accounts = ['fast@one.example.org', 'slow@one.example.org', 'late@one.example.org'];
      const data = new Map<string, FakeMessage[]>([
        ['fast', makeMessages('fast', 2, 1_700_000_000_000)],
        ['slow', makeMessages('slow', 2, 1_700_000_000_000)],
        ['late', makeMessages('late', 2, 1_700_000_000_000)],
      ]);

      server.fetch.mockImplementation(async (url, init) => {
        const host = new URL(url).hostname;
        const user = userFromAuth(init);
        if (user === 'slow') {
          return await new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (init?.signal?.aborted) onAbort();
            else init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        if (user === 'late') {
          // Each step takes 20s (< 30s timeout), so `late` is still in flight
          // when `slow` hits its 30s timeout at t=30s and finishes afterwards.
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 20_000);
            const onAbort = () => {
              clearTimeout(timer);
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (init?.signal?.aborted) onAbort();
            else init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        if (url.endsWith('/jmap/session')) {
          return json(200, {
            apiUrl: `https://${host}/jmap/`,
            primaryAccounts: { 'urn:ietf:params:jmap:mail': `acc-${user}` },
            accounts: { [`acc-${user}`]: { name: user, isPersonal: true, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } } },
            capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 4, maxObjectsInGet: 500 } },
          });
        }
        const calls = JSON.parse(String(init?.body)).methodCalls as Array<[string, Record<string, any>, string]>;
        if (calls[0][0] === 'Mailbox/get') {
          return json(200, { methodResponses: [['Mailbox/get', { list: [{ id: 'in', role: 'inbox', name: 'Inbox' }] }, calls[0][2]]] });
        }
        const msgs = data.get(user) ?? [];
        return json(200, {
          methodResponses: [
            ['Email/query', { ids: msgs.map((m) => m.id), total: msgs.length }, '0'],
            ['Email/get', {
              list: msgs.map((m) => ({
                id: m.id, threadId: `t-${m.id}`, receivedAt: m.receivedAt,
                mailboxIds: { in: true }, keywords: {}, size: 100, hasAttachment: false,
              })),
            }, '1'],
          ],
        });
      });

      const pending = fetchUnifiedInbox(accounts);
      await vi.advanceTimersByTimeAsync(70_000);
      const res = await pending;

      expect(res.errors['slow@one.example.org']).toMatch(/timed out/i);
      expect(res.errors['fast@one.example.org']).toBeUndefined();
      expect(res.errors['late@one.example.org']).toBeUndefined();
      expect(res.emails.map((e) => e.id).sort()).toEqual(['fast-m0', 'fast-m1', 'late-m0', 'late-m1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting accounts on a healthy server when one account in the first wave fails fast', async () => {
    const accounts = Array.from({ length: 10 }, (_, i) => `u${i}@one.example.org`);
    const data = new Map<string, FakeMessage[]>();
    for (let i = 0; i < 10; i++) data.set(`u${i}`, makeMessages(`u${i}`, 2, 1_700_000_000_000 - i * 1000));

    server.fetch.mockImplementation(async (url, init) => {
      const host = new URL(url).hostname;
      const user = userFromAuth(init);
      if (user === 'u0') throw new Error('ECONNRESET');
      await new Promise((r) => setTimeout(r, 40));
      if (url.endsWith('/jmap/session')) {
        return json(200, {
          apiUrl: `https://${host}/jmap/`,
          primaryAccounts: { 'urn:ietf:params:jmap:mail': `acc-${user}` },
          accounts: { [`acc-${user}`]: { name: user, isPersonal: true, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } } },
          capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 4, maxObjectsInGet: 500 } },
        });
      }
      const calls = JSON.parse(String(init?.body)).methodCalls as Array<[string, Record<string, any>, string]>;
      if (calls[0][0] === 'Mailbox/get') {
        return json(200, { methodResponses: [['Mailbox/get', { list: [{ id: 'in', role: 'inbox', name: 'Inbox' }] }, calls[0][2]]] });
      }
      const msgs = data.get(user) ?? [];
      return json(200, {
        methodResponses: [
          ['Email/query', { ids: msgs.map((m) => m.id), total: msgs.length }, '0'],
          ['Email/get', {
            list: msgs.map((m) => ({
              id: m.id, threadId: `t-${m.id}`, receivedAt: m.receivedAt,
              mailboxIds: { in: true }, keywords: {}, size: 100, hasAttachment: false,
            })),
          }, '1'],
        ],
      });
    });

    const res = await fetchUnifiedInbox(accounts);

    expect(res.errors['u0@one.example.org']).toMatch(/ECONNRESET/);
    for (let i = 1; i < 10; i++) {
      expect(res.errors[`u${i}@one.example.org`]).toBeUndefined();
    }
    expect(res.emails).toHaveLength(18);
  });

  it('does not let a missing-credentials account mark a dead server as answered', async () => {
    vi.useFakeTimers();
    const { jmapClient } = await import('../jmap-client');
    const origImpl = vi.mocked(jmapClient.getStoredCredentials).getMockImplementation();
    vi.mocked(jmapClient.getStoredCredentials).mockImplementation(async (id: string) => {
      if (id === 'd0@dead.example.org') return null;
      return origImpl ? origImpl(id) : null;
    });
    try {
      const deadAccounts = Array.from({ length: 10 }, (_, i) => `d${i}@dead.example.org`);
      const stats = installFiftyServer(new Map(), { hangHosts: new Set(['dead.example.org']) });

      const pending = fetchUnifiedInbox(deadAccounts);
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 4);
      const res = await pending;

      expect(res.errors['d0@dead.example.org']).toBe('No stored credentials');
      for (let i = 1; i < 10; i++) {
        expect(res.errors[`d${i}@dead.example.org`]).toMatch(/timed out/i);
      }
      // At most 4 network attempts hit dead.example.org; d0 did not mark it alive.
      expect(stats.requestsByHost.get('dead.example.org')).toBeLessThanOrEqual(4);
    } finally {
      if (origImpl) vi.mocked(jmapClient.getStoredCredentials).mockImplementation(origImpl);
      vi.useRealTimers();
    }
  });

  it('refreshes each account up to its own loaded count when perTargetLimits is given', async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `u${i}@u${i}.example.org`);
    const data = new Map<string, FakeMessage[]>();
    for (let i = 0; i < 20; i++) data.set(`u${i}`, makeMessages(`u${i}`, 40, 1_700_000_000_000));
    const stats = installFiftyServer(data);

    const res = await fetchUnifiedInbox(accounts, 13, {
      positions: {},
      perTargetLimits: { 'u0@u0.example.org|acc-u0': 30, 'u1@u1.example.org|acc-u1': 5 },
    });

    expect(res.errors).toEqual({});
    expect(stats.askedLimitByAccount.get('u0')).toEqual([30]);
    expect(stats.askedLimitByAccount.get('u1')).toEqual([13]);
    expect(stats.askedLimitByAccount.get('u2')).toEqual([13]);
  });
});
