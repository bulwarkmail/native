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
      getStoredCredentials: vi.fn(async (id: string) => ({
        serverUrl: `https://${id.split('@')[0]}.example.org`,
        username: id.split('@')[0],
        password: 'pw',
      })),
    },
  };
});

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

function installFiftyServer(
  mailboxesByAccount: Map<string, FakeMessage[]>,
  opts: { failOnceFor?: Set<string>; delayMs?: number } = {},
) {
  let inFlight = 0;
  let maxInFlight = 0;
  let queryCalls = 0;
  const askedLimitByAccount = new Map<string, number[]>();

  server.fetch.mockImplementation(async (url, init) => {
    const host = new URL(url).hostname;
    const user = host.split('.')[0];
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    try {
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
    }
  });

  return {
    get maxInFlight() { return maxInFlight; },
    get queryCalls() { return queryCalls; },
    resetQueryCalls() { queryCalls = 0; },
    askedLimitByAccount,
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
    const accounts = Array.from({ length: 50 }, (_, i) => `u${i}@u${i}.example.org`);
    const data = new Map<string, FakeMessage[]>();
    const expectedIds = new Set<string>();
    // Mix of empty, small, medium and busy accounts across all 50.
    for (let i = 0; i < 50; i++) {
      const count = i === 0 ? 35 : i === 1 ? 17 : i % 5 === 0 ? 0 : i % 3 === 0 ? 3 : 8;
      const msgs = makeMessages(`u${i}`, count, 1_700_000_000_000 - i * 13_000);
      data.set(`u${i}`, msgs);
      for (const m of msgs) expectedIds.add(`u${i}@u${i}.example.org:${m.id}`);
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
