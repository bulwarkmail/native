import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('expo-secure-store', () => ({
  setItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

const { mockRefresh } = vi.hoisted(() => ({ mockRefresh: vi.fn() }));
vi.mock('../../lib/oauth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/oauth')>();
  return { ...actual, refreshOAuthAccessToken: mockRefresh };
});

import {
  JMAPClient,
  AuthenticationError,
  NetworkError,
  RateLimitError,
  RequestTimeoutError,
  SessionSupersededError,
  TotpRequiredError,
  JMAPMethodError,
  requireMethodResult,
  assertSetResult,
  rewriteSessionUrl,
  parseRetryAfter,
  isConcurrentRequestRefusal,
  batched,
} from '../jmap-client';
import { TransientRefreshError } from '../../lib/oauth';
import { isTransientNetworkError } from '../../lib/network-error';
import { FirstTouchGate, gateKeysFor } from '../first-touch-gate';
import type { JMAPSession } from '../types';

const SESSION: JMAPSession = {
  apiUrl: 'https://mail.example.com/jmap/',
  downloadUrl: 'https://mail.example.com/download/{accountId}/{blobId}/{name}?type={type}',
  uploadUrl: 'https://mail.example.com/upload/{accountId}/',
  eventSourceUrl: 'https://mail.example.com/eventsource/?types={types}&closeafter={closeafter}&ping={ping}',
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc-1' },
  accounts: {
    'acc-1': {
      name: 'user@example.com',
      isPersonal: true,
      isReadOnly: false,
      accountCapabilities: { 'urn:stalwart:jmap': {} },
    },
  },
  capabilities: {
    'urn:ietf:params:jmap:core': { maxObjectsInSet: 50, maxSizeUpload: 1024 },
    'urn:ietf:params:jmap:mail': {},
  },
  state: 's1',
  username: 'user@example.com',
};

type Resp = {
  status: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
  redirected?: boolean;
  url?: string;
  delayMs?: number;
  throw?: Error;
};

function makeResponse(resp: Resp) {
  const text = resp.text ?? (resp.json === undefined ? '' : JSON.stringify(resp.json));
  return {
    ok: resp.status >= 200 && resp.status < 300,
    status: resp.status,
    statusText: 'x',
    redirected: resp.redirected ?? false,
    url: resp.url ?? '',
    headers: { get: (n: string) => resp.headers?.[n] ?? null },
    json: async () => (resp.json !== undefined ? resp.json : JSON.parse(text)),
    text: async () => text,
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function mockFetch(responses: Resp[]) {
  let i = 0;
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const resp = responses[i++] ?? responses[responses.length - 1];
    if (resp.throw) throw resp.throw;
    if (resp.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, resp.delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }
    return makeResponse(resp);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

async function connected(): Promise<JMAPClient> {
  mockFetch([{ status: 200, json: SESSION }]);
  const client = new JMAPClient();
  await client.connect('https://mail.example.com', 'user', 'pass');
  return client;
}

describe('pure helpers', () => {
  it('rewriteSessionUrl rebases relative and foreign-origin URLs, keeps templates', () => {
    const origin = 'https://mail.example.com';
    expect(rewriteSessionUrl('/jmap/', origin)).toBe('https://mail.example.com/jmap/');
    expect(rewriteSessionUrl('jmap/', origin)).toBe('https://mail.example.com/jmap/');
    expect(rewriteSessionUrl('http://localhost:8080/download/{accountId}/{blobId}/{name}?type={type}', origin))
      .toBe('https://mail.example.com/download/{accountId}/{blobId}/{name}?type={type}');
    expect(rewriteSessionUrl('https://mail.example.com/x', origin)).toBe('https://mail.example.com/x');
    expect(rewriteSessionUrl(undefined, origin)).toBeUndefined();
  });

  it('parseRetryAfter handles seconds, HTTP-date, garbage', () => {
    expect(parseRetryAfter('10')).toBe(10_000);
    expect(parseRetryAfter('9999')).toBe(300_000);
    const future = new Date(Date.now() + 30_000).toUTCString();
    const ms = parseRetryAfter(future);
    expect(ms).toBeGreaterThan(25_000);
    expect(ms).toBeLessThanOrEqual(31_000);
    expect(parseRetryAfter('bogus')).toBe(60_000);
    expect(parseRetryAfter(null)).toBe(60_000);
  });

  it('isConcurrentRequestRefusal matches only the limit error', () => {
    expect(isConcurrentRequestRefusal(400, JSON.stringify({ type: 'urn:ietf:params:jmap:error:limit', limit: 'maxConcurrentRequests' }))).toBe(true);
    expect(isConcurrentRequestRefusal(400, JSON.stringify({ type: 'urn:ietf:params:jmap:error:limit', limit: 'maxSizeRequest' }))).toBe(false);
    expect(isConcurrentRequestRefusal(500, 'nope')).toBe(false);
  });

  it('requireMethodResult throws JMAPMethodError on the error envelope', () => {
    const res = { methodResponses: [['error', { type: 'forbidden', description: 'no' }, '0']] as Array<[string, Record<string, any>, string]> };
    expect(() => requireMethodResult(res, '0')).toThrow(JMAPMethodError);
    expect(() => requireMethodResult(res)).toThrow('no');
    const ok = { methodResponses: [['Mailbox/get', { list: [1] }, 'a']] as Array<[string, Record<string, any>, string]> };
    expect(requireMethodResult(ok, 'a', 'Mailbox/get')).toEqual({ list: [1] });
    expect(() => requireMethodResult(ok, 'a', 'Email/get')).toThrow('Expected Email/get');
    expect(() => requireMethodResult(ok, 'zz')).toThrow('Missing JMAP response');
  });

  it('assertSetResult throws for notUpdated / notDestroyed / notCreated', () => {
    expect(() => assertSetResult({ updated: { a: null } }, ['a'])).not.toThrow();
    expect(() => assertSetResult({ notUpdated: { a: { type: 'forbidden' } } }, ['a'])).toThrow('update');
    expect(() => assertSetResult({ notUpdated: { b: { type: 'forbidden' } } }, ['a'])).not.toThrow();
    expect(() => assertSetResult({ notDestroyed: { a: { type: 'notFound', description: 'gone' } } })).toThrow('gone');
    expect(() => assertSetResult({ notCreated: { x: { type: 'invalidProperties', properties: ['uid'] } } }, undefined, 'contact')).toThrow('properties=[uid]');
  });

  it('batched splits lists', () => {
    expect(batched([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(batched([], 2)).toEqual([]);
  });
});

describe('FirstTouchGate', () => {
  it('serialises the first calendar/contacts request per account', async () => {
    const gate = new FirstTouchGate();
    const order: string[] = [];
    let release!: () => void;
    const first = gate.run([['Calendar/get', { accountId: 'a' }, '0']], () => new Promise<string>((resolve) => {
      release = () => { order.push('first'); resolve('first'); };
    }));
    const second = gate.run([['CalendarEvent/query', { accountId: 'a' }, '0']], async () => { order.push('second'); return 'second'; });
    const other = gate.run([['Mailbox/get', { accountId: 'a' }, '0']], async () => { order.push('mail'); return 'mail'; });
    await other;
    expect(order).toEqual(['mail']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['mail', 'first', 'second']);
    expect(gateKeysFor([['AddressBook/get', { accountId: 'b' }, '0'], ['Email/get', { accountId: 'b' }, '1']])).toEqual(['contacts:b']);
  });
});

describe('JMAPClient hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockRefresh.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves relative session URLs against the login origin', async () => {
    mockFetch([{ status: 200, json: { ...SESSION, apiUrl: '/jmap/', downloadUrl: '/download/{accountId}/{blobId}/{name}?type={type}' } }]);
    const client = new JMAPClient();
    const session = await client.connect('https://mail.example.com', 'user', 'pass');
    expect(session.apiUrl).toBe('https://mail.example.com/jmap/');
    expect(client.getBlobDownloadUrl('b1', 'n')).toBe('https://mail.example.com/download/acc-1/b1/n?type=application%2Foctet-stream');
    // A part name that is a path keeps its last component (webmail #1371).
    expect(client.getBlobDownloadUrl('b1', '/images/n.jpg')).toBe('https://mail.example.com/download/acc-1/b1/n.jpg?type=application%2Foctet-stream');
  });

  it('refetches the final URL when a redirect dropped the Authorization header', async () => {
    const fetch = mockFetch([
      { status: 200, json: { apiUrl: '/jmap/', accounts: {}, primaryAccounts: {} }, redirected: true, url: 'https://mail.example.com/jmap/session' },
      { status: 200, json: SESSION },
    ]);
    const client = new JMAPClient();
    await client.connect('https://mail.example.com', 'user', 'pass');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe('https://mail.example.com/jmap/session');
    expect(client.accountId).toBe('acc-1');
  });

  describe('redirects that drop the Authorization header (B15, webmail #892)', () => {
    // RN's fetch leaves `redirected` false; only `url` shows the redirect.
    const authOf = (call: unknown[]) =>
      ((call[1] as RequestInit | undefined)?.headers as Record<string, string> | undefined)?.Authorization;

    it('refetches the final URL with credentials after a 401 behind an https upgrade', async () => {
      const fetch = mockFetch([
        { status: 401, url: 'https://mail.example.com/jmap/session' },
        { status: 200, json: SESSION },
      ]);
      const client = new JMAPClient();
      await client.connect('http://mail.example.com', 'user', 'pass');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1][0]).toBe('https://mail.example.com/jmap/session');
      expect(authOf(fetch.mock.calls[1])).toMatch(/^Basic /);
      expect(client.accountId).toBe('acc-1');
    });

    it('refetches when the redirect only shows in response.url and the session came back empty', async () => {
      const fetch = mockFetch([
        { status: 404, url: 'https://mail.example.com/jmap/session' },
        { status: 200, json: { apiUrl: '/jmap/', accounts: {}, primaryAccounts: {} }, url: 'https://mail.example.com/jmap/session/' },
        { status: 200, json: SESSION },
      ]);
      const client = new JMAPClient();
      await client.connect('https://mail.example.com', 'user', 'pass');
      expect(fetch.mock.calls.map((c) => c[0])).toEqual([
        'https://mail.example.com/jmap/session',
        'https://mail.example.com/.well-known/jmap',
        'https://mail.example.com/jmap/session/',
      ]);
      expect(client.accountId).toBe('acc-1');
    });

    it('does not treat a canonicalised final URL as a redirect', async () => {
      const fetch = mockFetch([{ status: 401, url: 'https://mail.example.com/jmap/session' }]);
      const client = new JMAPClient();
      const err = await client.connect('https://Mail.Example.com:443', 'user', 'bad').catch((e) => e);
      expect(err).toBeInstanceOf(AuthenticationError);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('still reports bad credentials when the direct refetch is rejected too', async () => {
      mockFetch([
        { status: 401, url: 'https://mail.example.com/jmap/session' },
        { status: 401, url: 'https://mail.example.com/jmap/session' },
      ]);
      const client = new JMAPClient();
      const err = await client.connect('http://mail.example.com', 'user', 'bad').catch((e) => e);
      expect(err).toBeInstanceOf(AuthenticationError);
    });

    it('keeps credentials off another host and fails without an auth error', async () => {
      const fetch = mockFetch([{ status: 401, url: 'https://sso.example.net/jmap/session' }]);
      const client = new JMAPClient();
      const err = await client.connect('https://mail.example.com', 'user', 'pass').catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(AuthenticationError);
      expect(String(err.message)).toContain('redirected to https://sso.example.net');
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('surfaces a redirect it cannot follow as NetworkError on restore, so the account is kept', async () => {
      const SecureStore = await import('expo-secure-store');
      (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        JSON.stringify({ serverUrl: 'https://mail.example.com', username: 'user', password: 'pass' }),
      );
      mockFetch([{ status: 200, json: { apiUrl: '/jmap/', accounts: {}, primaryAccounts: {} }, url: 'https://sso.example.net/session' }]);
      const client = new JMAPClient();
      const err = await client.loadAccount('user@mail.example.com').catch((e) => e);
      expect(err).toBeInstanceOf(NetworkError);
    });
  });

  it('throws TotpRequiredError on a 402 MFA challenge', async () => {
    mockFetch([{ status: 402, json: { title: 'MFA code required' } }]);
    const client = new JMAPClient();
    const err = await client.connect('https://mail.example.com', 'user', 'pass').catch((e) => e);
    expect(err).toBeInstanceOf(TotpRequiredError);
    expect(err).toBeInstanceOf(AuthenticationError);
  });

  it('times out a stalled request with RequestTimeoutError and does not retry it', async () => {
    vi.useFakeTimers();
    const client = await connected();
    const fetch = mockFetch([{ status: 200, json: { methodResponses: [] }, delayMs: 60_000 }]);
    const p = client.request([['EmailSubmission/set', { accountId: 'acc-1' }, '0']]);
    const settled = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(31_000);
    const err = await settled;
    expect(err).toBeInstanceOf(RequestTimeoutError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries an idempotent request once after a transient network error', async () => {
    vi.useFakeTimers();
    const client = await connected();
    const fetch = mockFetch([
      { status: 200, throw: new TypeError('Network request failed') },
      { status: 200, json: { methodResponses: [['Mailbox/get', { list: [] }, '0']] } },
    ]);
    const p = client.request([['Mailbox/get', { accountId: 'acc-1' }, '0']]);
    await vi.advanceTimersByTimeAsync(1100);
    const res = await p;
    expect(res.methodResponses[0][0]).toBe('Mailbox/get');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  // A write the server may already have applied must not run twice.
  it.each([
    [[['Email/set', { accountId: 'acc-1', destroy: ['e1'] }, '0']]],
    [[['ContactCard/set', { accountId: 'acc-1', create: { c: {} } }, '0']]],
    [[['Mailbox/get', { accountId: 'acc-1' }, '0'], ['Email/copy', { accountId: 'acc-1' }, '1']]],
    [[['SieveScript/set', { accountId: 'acc-1' }, '0']]],
  ])('does not replay a batch with a write after a network error (%j)', async (calls) => {
    const client = await connected();
    const fetch = mockFetch([
      { status: 200, throw: new TypeError('Network request failed') },
      { status: 200, json: { methodResponses: [] } },
    ]);
    const err = await client.request(calls as never).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('replays a batch made only of reads', async () => {
    vi.useFakeTimers();
    const client = await connected();
    const fetch = mockFetch([
      { status: 200, throw: new TypeError('Network request failed') },
      { status: 200, json: { methodResponses: [['Email/query', { ids: [] }, '0'], ['Email/get', { list: [] }, '1']] } },
    ]);
    const p = client.request([
      ['Email/query', { accountId: 'acc-1' }, '0'],
      ['Email/get', { accountId: 'acc-1', '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' } }, '1'],
      ['Email/changes', { accountId: 'acc-1', sinceState: 's' }, '2'],
    ]);
    await vi.advanceTimersByTimeAsync(1100);
    await p;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry a submission after a network error and wraps it as NetworkError', async () => {
    const client = await connected();
    const fetch = mockFetch([{ status: 200, throw: new TypeError('Network request failed') }]);
    const err = await client.request([['EmailSubmission/set', { accountId: 'acc-1' }, '0']]).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('replays a maxConcurrentRequests refusal with back-off', async () => {
    vi.useFakeTimers();
    const client = await connected();
    const refusal = { type: 'urn:ietf:params:jmap:error:limit', limit: 'maxConcurrentRequests' };
    const fetch = mockFetch([
      { status: 400, json: refusal },
      { status: 400, json: refusal },
      { status: 200, json: { methodResponses: [['Email/set', { updated: {} }, '0']] } },
    ]);
    const p = client.request([['Email/set', { accountId: 'acc-1' }, '0']]);
    await vi.advanceTimersByTimeAsync(3000);
    await p;
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('replays a session discovery the server refused as one request too many (#172)', async () => {
    vi.useFakeTimers();
    const refusal = { type: 'urn:ietf:params:jmap:error:limit', status: 400, limit: 'maxConcurrentRequests' };
    const fetch = mockFetch([
      { status: 400, json: refusal },
      { status: 400, json: refusal },
      { status: 200, json: SESSION },
    ]);
    const client = new JMAPClient();
    const p = client.connect('https://mail.example.com', 'user', 'pass');
    await vi.advanceTimersByTimeAsync(3000);
    await p;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('https://mail.example.com/jmap/session'));
    expect(client.accountId).toBe('acc-1');
  });

  it('reports a web page in place of the session as a connection problem (#172)', async () => {
    mockFetch([{ status: 200, text: '<!DOCTYPE html><html><body>Sign in</body></html>', headers: { 'Content-Type': 'text/html' } }]);
    const client = new JMAPClient();
    const statuses: Array<string | null> = [];
    client.onServerStatus((problem) => statuses.push(problem));
    const err = await client.connect('https://mail.example.com', 'user', 'pass').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain('something other than JMAP');
    expect(statuses.at(-1)).toBe('unreachable');
  });

  it('fails session discovery on any other 400 without replaying it', async () => {
    const fetch = mockFetch([{ status: 400, json: { type: 'urn:ietf:params:jmap:error:notRequest' } }]);
    const client = new JMAPClient();
    await expect(client.connect('https://mail.example.com', 'user', 'pass')).rejects.toThrow('Session discovery failed: 400');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps its requests within the maxConcurrentRequests of the session (#172)', async () => {
    const limited = {
      ...SESSION,
      capabilities: {
        ...SESSION.capabilities,
        'urn:ietf:params:jmap:core': { maxObjectsInSet: 50, maxSizeUpload: 1024, maxConcurrentRequests: 2 },
      },
    };
    mockFetch([{ status: 200, json: limited }]);
    const client = new JMAPClient();
    await client.connect('https://mail.example.com', 'user', 'pass');

    let inFlight = 0;
    let most = 0;
    const fetch = vi.fn(async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return makeResponse({ status: 200, json: { methodResponses: [['Mailbox/get', { list: [] }, '0']] } });
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    await Promise.all(Array.from({ length: 7 }, () => client.request([['Mailbox/get', { accountId: 'acc-1' }, '0']])));

    expect(fetch).toHaveBeenCalledTimes(7);
    expect(most).toBe(2);
  });

  it('keeps the limit for requests still waiting when the session is dropped for a reload (#172)', async () => {
    const limited = {
      ...SESSION,
      capabilities: {
        ...SESSION.capabilities,
        'urn:ietf:params:jmap:core': { maxObjectsInSet: 50, maxSizeUpload: 1024, maxConcurrentRequests: 2 },
      },
    };
    mockFetch([{ status: 200, json: limited }]);
    const client = new JMAPClient();
    await client.connect('https://mail.example.com', 'user', 'pass');

    let inFlight = 0;
    let most = 0;
    const fetch = vi.fn(async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return makeResponse({ status: 200, json: { methodResponses: [['Mailbox/get', { list: [] }, '0']] } });
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    const requests = Array.from({ length: 7 }, () =>
      client.request([['Mailbox/get', { accountId: 'acc-1' }, '0']]).catch(() => undefined));
    // A session retry takes the session away while five of them wait.
    void client.loadAccount('user@mail.example.com').catch(() => undefined);
    await Promise.all(requests);

    expect(fetch).toHaveBeenCalledTimes(7);
    expect(most).toBe(2);
  });

  it('surfaces the response body on a failed request and guards JSON parsing', async () => {
    const client = await connected();
    mockFetch([{ status: 500, text: 'boom happened' }]);
    await expect(client.request([['Mailbox/get', {}, '0']])).rejects.toThrow('JMAP request failed: 500 - boom happened');
    mockFetch([{ status: 200, text: '<html>not json' }]);
    await expect(client.request([['Mailbox/get', {}, '0']])).rejects.toThrow('Invalid JSON');
  });

  it('enters a rate-limit window on 429 (HTTP-date) and short-circuits until it ends', async () => {
    const client = await connected();
    const onRateLimit = vi.fn();
    client.onRateLimit(onRateLimit);
    const fetch = mockFetch([{ status: 429, headers: { 'Retry-After': new Date(Date.now() + 20_000).toUTCString() } }]);
    const err = await client.request([['Mailbox/get', {}, '0']]).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(Number.isFinite((err as RateLimitError).retryAfterMs)).toBe(true);
    expect((err as RateLimitError).retryAfterMs).toBeGreaterThan(10_000);
    expect(onRateLimit).toHaveBeenCalledTimes(1);
    expect(client.isRateLimited()).toBe(true);
    const err2 = await client.request([['Mailbox/get', {}, '0']]).catch((e) => e);
    expect(err2).toBeInstanceOf(RateLimitError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a rate limit to the login it was given to', async () => {
    const client = await connected();
    const limited = client.snapshot();
    mockFetch([{ status: 429, headers: { 'Retry-After': '300' } }]);
    await expect(client.request([['Mailbox/get', {}, '0']])).rejects.toBeInstanceOf(RateLimitError);

    mockFetch([{ status: 200, json: SESSION }]);
    await client.connect('https://other.example.net', 'user', 'pass');
    expect(client.isConnected).toBe(true);
    expect(client.isRateLimited()).toBe(false);

    client.restoreSnapshot(limited);
    expect(client.isRateLimited()).toBe(true);
  });

  it('notifies auth-failure listeners on a 401 during a request', async () => {
    const client = await connected();
    const onAuthFailure = vi.fn();
    client.onAuthFailure(onAuthFailure);
    mockFetch([{ status: 401 }]);
    await expect(client.request([['Mailbox/get', {}, '0']])).rejects.toThrow(AuthenticationError);
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it('keeps the account when the token endpoint is transiently down', async () => {
    const client = new JMAPClient();
    mockFetch([{ status: 200, json: SESSION }]);
    await client.connectWithOAuth('https://mail.example.com', {
      accessToken: 'old',
      refreshToken: 'r',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    mockRefresh.mockRejectedValue(new TransientRefreshError('503'));
    mockFetch([{ status: 401 }]);
    const err = await client.request([['Mailbox/get', {}, '0']]).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).not.toBeInstanceOf(AuthenticationError);
  });

  it('fires token-refresh listeners and retries with the new bearer after a 401', async () => {
    const client = new JMAPClient();
    mockFetch([{ status: 200, json: SESSION }]);
    await client.connectWithOAuth('https://mail.example.com', {
      accessToken: 'old',
      refreshToken: 'r',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    const onRefresh = vi.fn();
    client.onTokenRefresh(onRefresh);
    mockRefresh.mockResolvedValue({
      accessToken: 'new',
      refreshToken: 'r2',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    const fetch = mockFetch([
      { status: 401 },
      { status: 200, json: { methodResponses: [['Mailbox/get', {}, '0']] } },
    ]);
    await client.request([['Mailbox/get', {}, '0']]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[1][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer new' });
    expect(client.authHeader).toBe('Bearer new');
  });

  it('keeps tokens refreshed for the account being left with it, not with the one loaded meanwhile', async () => {
    // B (OAuth, token about to expire) is tapped, then C before B is up.
    const SecureStore = await import('expo-secure-store');
    const keyOf = (accountId: string) => `jmap_credentials__${accountId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const B_ID = 'b@example.com@mail.example.com';
    const C_ID = 'c@example.com@mail.example.com';
    const tokens = { tokenEndpoint: 'https://mail.example.com/auth/token', clientId: 'app' };
    const stored: Record<string, string> = {
      [keyOf(B_ID)]: JSON.stringify({
        serverUrl: 'https://mail.example.com', username: 'b@example.com', password: '',
        accessToken: 'b-old', refreshToken: 'b-r1', expiresAt: Date.now() + 10_000, ...tokens,
      }),
      [keyOf(C_ID)]: JSON.stringify({ serverUrl: 'https://mail.example.com', username: 'c@example.com', password: 'pw' }),
    };
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key: string) => stored[key] ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key: string, value: string) => { stored[key] = value; });
    let refreshed!: (value: unknown) => void;
    mockRefresh.mockImplementationOnce(() => new Promise((resolve) => { refreshed = resolve; }));
    mockFetch([{ status: 200, json: SESSION }]);
    const client = new JMAPClient();

    const toB = client.loadAccount(B_ID);
    await vi.waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    expect(await client.loadAccount(C_ID)).toBe(true);
    refreshed({ accessToken: 'b-new', refreshToken: 'b-r2', expiresAt: Date.now() + 3_600_000, ...tokens });

    await expect(toB).rejects.toThrow('Another account was opened');
    expect(JSON.parse(stored[keyOf(B_ID)])).toMatchObject({ username: 'b@example.com', accessToken: 'b-new', refreshToken: 'b-r2' });
    expect(JSON.parse(stored[keyOf(C_ID)])).toEqual({ serverUrl: 'https://mail.example.com', username: 'c@example.com', password: 'pw' });
    expect(client.authHeader).toBe(`Basic ${btoa('c@example.com:pw')}`);
  });

  // On iOS the notification extension refreshes OAuth tokens too and writes
  // the new bundle back. Refreshing again with the refresh token in memory
  // would spend a token the server has already replaced.
  it('retries a 401 with a newer stored token instead of refreshing again', async () => {
    const SecureStore = await import('expo-secure-store');
    const client = new JMAPClient();
    mockFetch([{ status: 200, json: SESSION }]);
    await client.connectWithOAuth('https://mail.example.com', {
      accessToken: 'old',
      refreshToken: 'r1',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({
      serverUrl: 'https://mail.example.com',
      username: 'user@example.com',
      password: '',
      accessToken: 'from-extension',
      refreshToken: 'r2',
      expiresAt: Date.now() + 7_200_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    }));
    const fetch = mockFetch([
      { status: 401 },
      { status: 200, json: { methodResponses: [['Mailbox/get', {}, '0']] } },
    ]);
    await client.request([['Mailbox/get', {}, '0']]);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect((fetch.mock.calls[1][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer from-extension' });
    (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockReset();
  });

  // The app comes back after the Android push handler refreshed twice while
  // it was frozen: its token in memory is two rotations old, and Stalwart
  // revokes the whole sign-in if that one is spent. Several requests find the
  // token due at once; the first to read storage takes the stored bundle,
  // and the others must use that, not the copy they read before waiting.
  it('lets no caller spend the old token after another took the stored one', async () => {
    const SecureStore = await import('expo-secure-store');
    const client = new JMAPClient();
    mockFetch([{ status: 200, json: SESSION }]);
    await client.connectWithOAuth('https://mail.example.com', {
      accessToken: 'old',
      refreshToken: 'r1',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({
      serverUrl: 'https://mail.example.com',
      username: 'user@example.com',
      password: '',
      accessToken: 'from-push',
      refreshToken: 'r3',
      expiresAt: Date.now() + 9_000_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    }));
    try {
      // Two hours frozen in the background.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 7_200_000);
      await Promise.all(Array.from({ length: 7 }, () => client.ensureFreshToken()));
      expect(mockRefresh).not.toHaveBeenCalled();
      expect(client.authHeader).toBe('Bearer from-push');
    } finally {
      (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockReset();
    }
  });

  // Two requests refused with the same expired token: the first takes the
  // stored bundle, and the second retries with it instead of refreshing a
  // token that is good.
  it('retries concurrent 401s with tokens another caller took, without refreshing', async () => {
    const SecureStore = await import('expo-secure-store');
    const client = new JMAPClient();
    mockFetch([{ status: 200, json: SESSION }]);
    await client.connectWithOAuth('https://mail.example.com', {
      accessToken: 'old',
      refreshToken: 'r1',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({
      serverUrl: 'https://mail.example.com',
      username: 'user@example.com',
      password: '',
      accessToken: 'from-push',
      refreshToken: 'r2',
      expiresAt: Date.now() + 7_200_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    }));
    try {
      const results = await Promise.all([client.forceRefreshToken(), client.forceRefreshToken()]);
      expect(results).toEqual([true, true]);
      expect(mockRefresh).not.toHaveBeenCalled();
      expect(client.authHeader).toBe('Bearer from-push');
    } finally {
      (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockReset();
    }
  });

  // The Android push handler refreshes in the background too (#94) and may
  // spend the refresh token a moment before the app does: the server then
  // refuses the app's refresh, and the new bundle lands in storage right
  // after. That is not a dead session.
  it('takes tokens stored just after its own refresh was refused', async () => {
    const SecureStore = await import('expo-secure-store');
    const { HandoffError } = await import('../../lib/oauth');
    const client = new JMAPClient();
    mockFetch([{ status: 200, json: SESSION }]);
    await client.connectWithOAuth('https://mail.example.com', {
      accessToken: 'old',
      refreshToken: 'r1',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    const bundle = (accessToken: string, refreshToken: string, expiresAt: number) => JSON.stringify({
      serverUrl: 'https://mail.example.com',
      username: 'user@example.com',
      password: '',
      accessToken,
      refreshToken,
      expiresAt,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    let stored = bundle('old', 'r1', Date.now() + 3_600_000);
    (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockImplementation(async () => stored);
    mockRefresh.mockImplementationOnce(async () => {
      // The push handler won: its tokens are written while the app's refusal comes back.
      setTimeout(() => { stored = bundle('from-push', 'r2', Date.now() + 7_200_000); }, 50);
      throw new HandoffError('Token refresh failed: 400');
    });
    const onAuthFailure = vi.fn();
    client.onAuthFailure(onAuthFailure);
    const fetch = mockFetch([
      { status: 401 },
      { status: 200, json: { methodResponses: [['Mailbox/get', {}, '0']] } },
    ]);
    await client.request([['Mailbox/get', {}, '0']]);
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect((fetch.mock.calls[1][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer from-push' });
    (SecureStore.getItemAsync as ReturnType<typeof vi.fn>).mockReset();
  });

  it('updatePassword rewrites the stored credential', async () => {
    const SecureStore = await import('expo-secure-store');
    const client = await connected();
    (SecureStore.setItemAsync as ReturnType<typeof vi.fn>).mockClear();
    await client.updatePassword('new-pass');
    expect(client.authHeader).toBe(`Basic ${btoa('user:new-pass')}`);
    expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
    const saved = JSON.parse((SecureStore.setItemAsync as ReturnType<typeof vi.fn>).mock.calls[0][1] as string);
    expect(saved.password).toBe('new-pass');
  });

  it('exposes account-level capabilities and set/upload limits', async () => {
    const client = await connected();
    expect(client.hasAccountCapability('urn:stalwart:jmap')).toBe(true);
    expect(client.hasCapability('urn:stalwart:jmap')).toBe(false);
    expect(client.getMaxObjectsInSet()).toBe(50);
    expect(client.getMaxSizeUpload()).toBe(1024);
  });

  it('snapshot/restoreSnapshot round-trips the live connection', async () => {
    const client = await connected();
    const snap = client.snapshot();
    client.reset();
    expect(client.isConnected).toBe(false);
    client.restoreSnapshot(snap);
    expect(client.isConnected).toBe(true);
    expect(client.accountId).toBe('acc-1');
  });
});

describe('requests and account changes', () => {
  const A_URL = 'https://a.example.com';
  const B_URL = 'https://b.example.net';
  const A_ID = 'ann@a.example.com';
  const B_ID = 'bob@b.example.net';
  const TOKENS = { tokenEndpoint: `${A_URL}/auth/token`, clientId: 'app' };
  const READ = [['Mailbox/get', { accountId: 'acc-1' }, '0']] as Parameters<JMAPClient['request']>[0];
  const WRITE = [['Email/set', { accountId: 'acc-1', update: {} }, '0']] as Parameters<JMAPClient['request']>[0];
  const basic = (user: string) => `Basic ${btoa(`${user}:pw`)}`;
  const keyOf = (id: string) => `jmap_credentials__${id.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

  let stored: Record<string, string>;
  /** Every request in order, as `<server> <header>`. */
  let sent: string[];
  /** Answers the API requests; session documents answer by themselves. */
  let api: (url: string, init?: RequestInit) => Promise<Resp>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    mockRefresh.mockReset();
    stored = {
      [keyOf(A_ID)]: JSON.stringify({ serverUrl: A_URL, username: 'ann', password: 'pw' }),
      [keyOf(B_ID)]: JSON.stringify({ serverUrl: B_URL, username: 'bob', password: 'pw' }),
    };
    const SecureStore = await import('expo-secure-store');
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key: string) => stored[key] ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key: string, value: string) => { stored[key] = value; });
    sent = [];
    api = async () => ({ status: 200, json: { methodResponses: [['Mailbox/get', { list: [] }, '0']] } });
    global.fetch = (async (url: string, init?: RequestInit) => {
      const origin = new URL(url).origin;
      sent.push(`${origin} ${(init?.headers as Record<string, string>).Authorization}`);
      if (!url.endsWith('/jmap/session')) {
        const resp = await api(url, init);
        if (resp.throw) throw resp.throw;
        return makeResponse(resp);
      }
      return makeResponse({
        status: 200,
        json: {
          ...SESSION,
          apiUrl: `${origin}/jmap/`,
          capabilities: { ...SESSION.capabilities, 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 1 } },
        },
      });
    }) as unknown as typeof fetch;
  });
  afterEach(async () => {
    vi.useRealTimers();
    const SecureStore = await import('expo-secure-store');
    vi.mocked(SecureStore.getItemAsync).mockReset();
    vi.mocked(SecureStore.setItemAsync).mockReset();
  });

  async function serving(id: string): Promise<JMAPClient> {
    const client = new JMAPClient();
    expect(await client.loadAccount(id)).toBe(true);
    return client;
  }
  const oauth = (accessToken: string, expiresIn: number) => JSON.stringify({
    serverUrl: A_URL, username: 'ann', password: '', accessToken, refreshToken: 'r1', expiresAt: Date.now() + expiresIn, ...TOKENS,
  });
  /** Holds the API answers back until the returned function gives one. */
  function heldApi(): (resp: Resp) => void {
    let answer!: (resp: Resp) => void;
    const first = new Promise<Resp>((resolve) => { answer = resolve; });
    const usual = api;
    let held = true;
    api = (url, init) => {
      if (!held) return usual(url, init);
      held = false;
      return first;
    };
    return answer;
  }
  const FINE: Resp = { status: 200, json: { methodResponses: [['Mailbox/get', { list: [] }, '0']] } };
  const expectUsual = () => {
    for (const line of sent) expect([`${A_URL} ${basic('ann')}`, `${B_URL} ${basic('bob')}`]).toContain(line);
  };

  it('keeps a waiting request with the account it was started for', async () => {
    const client = await serving(A_ID);
    const answer = heldApi();
    const running = client.request(READ);
    const waiting = client.request(WRITE).catch((e) => e);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const toB = client.loadAccount(B_ID);
    await vi.waitFor(() => expect(client.username).toBe('bob'));
    answer(FINE);

    // What was out already still answers; the other is left for its account.
    await expect(running).resolves.toBeTruthy();
    const err = await waiting;
    expect(err).toBeInstanceOf(SessionSupersededError);
    expect(isTransientNetworkError(err)).toBe(true);
    expect(await toB).toBe(true);
    await client.request(READ);
    expectUsual();
    expect(sent.filter((line) => line.startsWith(A_URL))).toHaveLength(2);
  });

  it('keeps a request with its account over a dropped connection', async () => {
    const client = await serving(A_ID);
    api = async () => ({ status: 0, throw: new TypeError('Network request failed') });
    const read = client.request(READ).catch((e) => e);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(await client.loadAccount(B_ID)).toBe(true);

    expect(await read).toBeInstanceOf(SessionSupersededError);
    expectUsual();
    expect(sent.filter((line) => line.startsWith(A_URL))).toHaveLength(2);
  });

  it('keeps a request with its account over the back-off', async () => {
    const client = await serving(A_ID);
    api = async () => ({
      status: 400, json: { type: 'urn:ietf:params:jmap:error:limit', limit: 'maxConcurrentRequests' },
    });
    const write = client.request(WRITE).catch((e) => e);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(await client.loadAccount(B_ID)).toBe(true);

    expect(await write).toBeInstanceOf(SessionSupersededError);
    expectUsual();
  });

  it('keeps a refused request with its account', async () => {
    stored[keyOf(B_ID)] = JSON.stringify({
      ...JSON.parse(oauth('b-token', 3_600_000)), serverUrl: B_URL, username: 'bob', tokenEndpoint: `${B_URL}/auth/token`,
    });
    const client = await serving(A_ID);
    const onAuthFailure = vi.fn();
    client.onAuthFailure(onAuthFailure);
    const answer = heldApi();
    const read = client.request(READ).catch((e) => e);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const toB = client.loadAccount(B_ID);
    await vi.waitFor(() => expect(client.username).toBe('bob'));
    answer({ status: 401 });

    expect(await read).toBeInstanceOf(SessionSupersededError);
    expect(await toB).toBe(true);
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(sent).toEqual([
      `${A_URL} ${basic('ann')}`, `${A_URL} ${basic('ann')}`, `${B_URL} Bearer b-token`,
    ]);
  });

  it('keeps a request with its account over a token renewal', async () => {
    stored[keyOf(A_ID)] = oauth('a-1', 3_600_000);
    const client = await serving(A_ID);
    let renewed!: (value: unknown) => void;
    mockRefresh.mockImplementationOnce(() => new Promise((resolve) => { renewed = resolve; }));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_590_000 });
    const read = client.request(READ).catch((e) => e);
    await vi.waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    const toB = client.loadAccount(B_ID);
    await vi.waitFor(() => expect(client.username).toBe('bob'));
    renewed({ accessToken: 'a-2', refreshToken: 'r2', expiresAt: Date.now() + 3_600_000, ...TOKENS });

    expect(await read).toBeInstanceOf(SessionSupersededError);
    expect(await toB).toBe(true);
    expect(sent).toEqual([`${A_URL} Bearer a-1`, `${B_URL} ${basic('bob')}`]);
    expect(JSON.parse(stored[keyOf(A_ID)])).toMatchObject({ accessToken: 'a-2', refreshToken: 'r2' });
  });

  it('leaves the account in use as it was when adding another one is given up', async () => {
    const client = await serving(A_ID);
    const before = client.snapshot();
    const answer = heldApi();
    const running = client.request(READ);
    const waiting = client.request(WRITE);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    // The session of the account being added waits behind them.
    const adding = client.connect(B_URL, 'bob', 'pw').catch((e) => e);
    client.restoreSnapshot(before);
    answer(FINE);

    await expect(running).resolves.toBeTruthy();
    await expect(waiting).resolves.toBeTruthy();
    expect(await adding).toBeInstanceOf(SessionSupersededError);
    await client.request(READ);
    expect(sent).toEqual(Array(4).fill(`${A_URL} ${basic('ann')}`));
  });

  it('sends a waiting request after its own account was loaded again or renewed its token', async () => {
    stored[keyOf(A_ID)] = oauth('a-1', 3_600_000);
    const client = await serving(A_ID);
    const answer = heldApi();
    mockRefresh.mockResolvedValue({ accessToken: 'a-2', refreshToken: 'r2', expiresAt: Date.now() + 3_600_000, ...TOKENS });
    const refused = client.request(READ);
    const waiting = client.request(WRITE);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const again = client.loadAccount(A_ID);
    answer({ status: 401 });

    await expect(refused).resolves.toBeTruthy();
    await expect(waiting).resolves.toBeTruthy();
    expect(await again).toBe(true);
    expect(sent[0]).toBe(`${A_URL} Bearer a-1`);
    expect(sent.slice(-3)).toEqual(Array(3).fill(`${A_URL} Bearer a-2`));
  });

  it('stores a changed password with the account it was changed for', async () => {
    const client = await serving(A_ID);
    const { login } = client;
    expect(await client.loadAccount(B_ID)).toBe(true);
    await client.updatePassword('new', login);

    expect(JSON.parse(stored[keyOf(A_ID)])).toEqual({ serverUrl: A_URL, username: 'ann', password: 'new' });
    expect(JSON.parse(stored[keyOf(B_ID)])).toEqual({ serverUrl: B_URL, username: 'bob', password: 'pw' });
    expect(client.authHeader).toBe(basic('bob'));
    // Signed out meanwhile: nothing comes back.
    delete stored[keyOf(A_ID)];
    await client.updatePassword('newer', login);
    expect(stored[keyOf(A_ID)]).toBeUndefined();
  });

  it('serves two accounts on one server each with its own sign-in', async () => {
    const CY = 'cy@a.example.com';
    stored[keyOf(CY)] = JSON.stringify({ serverUrl: A_URL, username: 'cy', password: 'pw' });
    const client = await serving(A_ID);
    await client.request(READ);
    expect(await client.loadAccount(CY)).toBe(true);
    await client.request(READ);
    expect(sent).toEqual([basic('ann'), basic('ann'), basic('cy'), basic('cy')].map((auth) => `${A_URL} ${auth}`));
  });
});

describe('server status for the banner (#167)', () => {
  const API = 'https://mail.example.com/jmap/';
  beforeEach(() => {
    vi.restoreAllMocks();
    mockRefresh.mockReset();
  });

  async function watched(client: JMAPClient) {
    const seen: Array<[string | null, string | null]> = [];
    client.onServerStatus((problem, accountId) => seen.push([problem, accountId]));
    return seen;
  }

  it('reports an answer as fine and a 5xx as a server error, with the app account id', async () => {
    const client = await connected();
    const seen = await watched(client);
    mockFetch([{ status: 200, json: {} }, { status: 502 }]);
    await client.authenticatedFetch(API);
    await client.authenticatedFetch(API);
    expect(seen).toEqual([[null, 'user@mail.example.com'], ['server_error', 'user@mail.example.com']]);
  });

  it('reports no answer as unreachable and a 429 as rate limited', async () => {
    const client = await connected();
    const seen = await watched(client);
    mockFetch([{ status: 0, throw: new TypeError('Network request failed') }]);
    await expect(client.authenticatedFetch(API, undefined, { idempotent: false })).rejects.toBeInstanceOf(NetworkError);
    mockFetch([{ status: 429, headers: { 'Retry-After': '5' } }]);
    await expect(client.authenticatedFetch(API)).rejects.toBeInstanceOf(RateLimitError);
    expect(seen.map(([p]) => p)).toEqual(['unreachable', 'rate_limited']);
  });

  it('reports a token that cannot be renewed as a failing sign-in, still a NetworkError', async () => {
    const client = new JMAPClient();
    mockFetch([{ status: 200, json: SESSION }]);
    await client.connectWithOAuth('https://mail.example.com', {
      accessToken: 'old',
      refreshToken: 'r',
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: 'https://mail.example.com/auth/token',
      clientId: 'c',
    });
    const seen = await watched(client);
    mockRefresh.mockRejectedValue(new TransientRefreshError('500'));
    mockFetch([{ status: 401 }]);
    const err = await client.authenticatedFetch(API).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.name).toBe('NetworkError');
    expect(seen.map(([p]) => p)).toEqual(['sign_in_failing']);
  });

  it('reports nothing for a download that outran its own longer timeout', async () => {
    const client = await connected();
    const seen = await watched(client);
    mockFetch([{ status: 200, delayMs: 200 }]);
    await expect(client.authenticatedFetch(API, undefined, { timeoutMs: 50, idempotent: false })).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(seen).toEqual([]);
  });

  it('reports nothing for a request the caller cancelled, or a refused sign-in', async () => {
    const client = await connected();
    const seen = await watched(client);
    const abort = new AbortController();
    abort.abort();
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    mockFetch([{ status: 0, throw: aborted }]);
    await expect(client.authenticatedFetch(API, { signal: abort.signal })).rejects.toBeTruthy();
    mockFetch([{ status: 401 }]);
    await client.authenticatedFetch(API);
    expect(seen).toEqual([]);
  });
});
