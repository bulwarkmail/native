import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

const { SECURE_STORE, SERVER } = vi.hoisted(() => ({
  SECURE_STORE: new Map<string, string>(),
  SERVER: {
    fetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android', select: <T,>(s: { default?: T; android?: T }) => s.android ?? s.default },
  NativeModules: {},
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Appearance: { getColorScheme: () => 'light', addChangeListener: () => ({ remove: () => undefined }) },
}));

vi.mock('react-native-android-widget', () => ({
  getWidgetInfo: vi.fn(async (name: string) => (name === 'AllAccountsWidget' ? [{ widgetId: 1, widgetName: name, width: 300, height: 200 }] : [])),
  requestWidgetUpdate: vi.fn(async () => undefined),
}));

vi.mock('../../lib/client-cert', () => ({ secureFetch: SERVER.fetch }));
vi.mock('../../lib/stored-token-refresh', () => ({
  freshStoredCredentials: async (_id: string, creds: object) => creds,
}));
vi.mock('../avatar-images', () => ({
  resolveAvatarImages: vi.fn(async () => undefined),
}));

import { jmapClient, REQUEST_TIMEOUT_MS, storedCredentialsKey } from '../../api/jmap-client';
import { refreshSnapshot } from '../build';
import { invalidatePlacedCache } from '../render';
import { markUiStarted } from '../ui-presence';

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
    return Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':')[0];
  }
  return '';
}

Object.defineProperties(jmapClient, {
  isConnected: { get: () => false, configurable: true },
  username: { get: () => null, configurable: true },
  serverUrl: { get: () => null, configurable: true },
});
markUiStarted();

beforeEach(async () => {
  await AsyncStorage.clear();
  SECURE_STORE.clear();
  SERVER.fetch.mockReset();
  invalidatePlacedCache();
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key: string) => SECURE_STORE.get(key) ?? null);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key: string, value: string) => {
    SECURE_STORE.set(key, value);
  });
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key: string) => {
    SECURE_STORE.delete(key);
  });
});

afterEach(() => {
  vi.useRealTimers();
  invalidatePlacedCache();
});

describe('widget refresh when one mail server never answers', () => {
  it('runs per-server concurrency and skips remaining accounts on a dead server after one timeout', async () => {
    vi.useFakeTimers();

    const active = { id: 'me@good.example.org', email: 'me@good.example.org', username: 'me', serverUrl: 'https://good.example.org', displayName: 'Me', avatarColor: '#112233' };
    const dead = Array.from({ length: 12 }, (_, i) => ({
      id: `d${i}@dead.example.org`,
      email: `d${i}@dead.example.org`,
      username: `d${i}`,
      serverUrl: 'https://dead.example.org',
      displayName: `Dead ${i}`,
      avatarColor: '#445566',
    }));
    const good = Array.from({ length: 8 }, (_, i) => ({
      id: `g${i}@good.example.org`,
      email: `g${i}@good.example.org`,
      username: `g${i}`,
      serverUrl: 'https://good.example.org',
      displayName: `Good ${i}`,
      avatarColor: '#336699',
    }));
    const all = [active, ...dead, ...good];
    await AsyncStorage.setItem('account-registry', JSON.stringify({
      state: { accounts: all, activeAccountId: active.id },
    }));
    for (const acc of all) {
      const key = await storedCredentialsKey(acc.id);
      SECURE_STORE.set(key, JSON.stringify({ serverUrl: acc.serverUrl, username: acc.username, password: 'pw' }));
    }

    const requestsByHost = new Map<string, number>();
    const inFlightByHost = new Map<string, number>();
    const maxInFlightByHost = new Map<string, number>();

    SERVER.fetch.mockImplementation(async (url, init) => {
      const host = new URL(url).hostname;
      const user = userFromAuth(init);
      requestsByHost.set(host, (requestsByHost.get(host) ?? 0) + 1);
      const now = (inFlightByHost.get(host) ?? 0) + 1;
      inFlightByHost.set(host, now);
      maxInFlightByHost.set(host, Math.max(maxInFlightByHost.get(host) ?? 0, now));
      try {
        if (host === 'dead.example.org') {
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
        if (url.endsWith('/jmap/session')) {
          return json(200, {
            apiUrl: `https://${host}/jmap/`,
            primaryAccounts: { 'urn:ietf:params:jmap:mail': `acc-${user}` },
            accounts: { [`acc-${user}`]: { name: user, isPersonal: true, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } } },
            capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 4 } },
          });
        }
        const calls = JSON.parse(String(init?.body)).methodCalls as Array<[string, Record<string, unknown>, string]>;
        const methodResponses = calls.map(([name, , cid]) => {
          if (name === 'Mailbox/query') return [name, { ids: ['in'] }, cid];
          if (name === 'Mailbox/get') return [name, { list: [{ id: 'in', role: 'inbox', name: 'Inbox', unreadEmails: 3, totalEmails: 5 }] }, cid];
          if (name === 'Identity/get') return [name, { list: [{ email: `${user}@${host}` }] }, cid];
          if (name === 'Email/query') return [name, { ids: [`m-${user}`], total: 1 }, cid];
          if (name === 'Email/get') {
            return [name, {
              list: [{
                id: `m-${user}`,
                threadId: `t-${user}`,
                mailboxIds: { in: true },
                keywords: {},
                receivedAt: '2026-12-20T10:00:00Z',
                from: [{ name: 'Sender', email: 's@example.org' }],
                subject: `Hello ${user}`,
                preview: 'Hi',
                hasAttachment: false,
              }],
            }, cid];
          }
          if (name === 'Thread/get') return [name, { list: [{ id: `t-${user}`, emailIds: [`m-${user}`] }] }, cid];
          return [name, { list: [] }, cid];
        });
        return json(200, { methodResponses });
      } finally {
        inFlightByHost.set(host, (inFlightByHost.get(host) ?? 1) - 1);
      }
    });

    const pending = refreshSnapshot();

    // Before the dead server times out, good.example.org accounts are already fetched (<= 4 at a time).
    await vi.advanceTimersByTimeAsync(100);
    expect(requestsByHost.get('good.example.org')).toBeGreaterThan(6);
    expect(maxInFlightByHost.get('good.example.org')).toBeLessThanOrEqual(4);
    expect(requestsByHost.get('dead.example.org')).toBeLessThanOrEqual(4);

    // One timeout finishes the refresh; remaining 8 dead accounts are skipped.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    const snap = await pending;

    expect(requestsByHost.get('dead.example.org')).toBeLessThanOrEqual(4);
    for (const acc of good) {
      expect(snap.accounts.find((a) => a.id === acc.id)?.unread).toBe(3);
    }
    for (const acc of dead) {
      expect(snap.accounts.find((a) => a.id === acc.id)?.unread).toBe(0);
    }
  });

  it('keeps other accounts on the same server when one account times out, including a late answer', async () => {
    vi.useFakeTimers();

    const active = { id: 'me@active.example.org', email: 'me@active.example.org', username: 'me', serverUrl: 'https://active.example.org', displayName: 'Me', avatarColor: '#112233' };
    const peers = [
      { id: 'fast@one.example.org', email: 'fast@one.example.org', username: 'fast', serverUrl: 'https://one.example.org', displayName: 'Fast', avatarColor: '#336699' },
      { id: 'slow@one.example.org', email: 'slow@one.example.org', username: 'slow', serverUrl: 'https://one.example.org', displayName: 'Slow', avatarColor: '#445566' },
      { id: 'late@one.example.org', email: 'late@one.example.org', username: 'late', serverUrl: 'https://one.example.org', displayName: 'Late', avatarColor: '#556677' },
      { id: 'late2@one.example.org', email: 'late2@one.example.org', username: 'late2', serverUrl: 'https://one.example.org', displayName: 'Late 2', avatarColor: '#667788' },
      { id: 'late3@one.example.org', email: 'late3@one.example.org', username: 'late3', serverUrl: 'https://one.example.org', displayName: 'Late 3', avatarColor: '#778899' },
      { id: 'after@one.example.org', email: 'after@one.example.org', username: 'after', serverUrl: 'https://one.example.org', displayName: 'After', avatarColor: '#8899aa' },
    ];
    const all = [active, ...peers];
    await AsyncStorage.setItem('account-registry', JSON.stringify({
      state: { accounts: all, activeAccountId: active.id },
    }));
    for (const acc of all) {
      const key = await storedCredentialsKey(acc.id);
      SECURE_STORE.set(key, JSON.stringify({ serverUrl: acc.serverUrl, username: acc.username, password: 'pw' }));
    }

    SERVER.fetch.mockImplementation(async (url, init) => {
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
      if (user === 'late' || user === 'late2' || user === 'late3') {
        // Each step takes 20s (< 30s timeout), so `late` finishes after `slow` times out at 30s.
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
          capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 4 } },
        });
      }
      const calls = JSON.parse(String(init?.body)).methodCalls as Array<[string, Record<string, unknown>, string]>;
      const methodResponses = calls.map(([name, , cid]) => {
        if (name === 'Mailbox/query') return [name, { ids: ['in'] }, cid];
        if (name === 'Mailbox/get') return [name, { list: [{ id: 'in', role: 'inbox', name: 'Inbox', unreadEmails: 4, totalEmails: 5 }] }, cid];
        if (name === 'Identity/get') return [name, { list: [{ email: `${user}@${host}` }] }, cid];
        if (name === 'Email/query') return [name, { ids: [`m-${user}`], total: 1 }, cid];
        if (name === 'Email/get') {
          return [name, {
            list: [{
              id: `m-${user}`,
              threadId: `t-${user}`,
              mailboxIds: { in: true },
              keywords: {},
              receivedAt: '2026-12-20T10:00:00Z',
              from: [{ name: 'Sender', email: 's@example.org' }],
              subject: `Hello ${user}`,
              preview: 'Hi',
              hasAttachment: false,
            }],
          }, cid];
        }
        if (name === 'Thread/get') return [name, { list: [{ id: `t-${user}`, emailIds: [`m-${user}`] }] }, cid];
        return [name, { list: [] }, cid];
      });
      return json(200, { methodResponses });
    });

    const pending = refreshSnapshot();
    await vi.advanceTimersByTimeAsync(70_000);
    const snap = await pending;

    expect(snap.accounts.find((a) => a.id === 'fast@one.example.org')?.unread).toBe(4);
    expect(snap.accounts.find((a) => a.id === 'late@one.example.org')?.unread).toBe(4);
    expect(snap.accounts.find((a) => a.id === 'after@one.example.org')?.unread).toBe(4);
    expect(snap.accounts.find((a) => a.id === 'slow@one.example.org')?.unread).toBe(0);
    expect(snap.mail.unified.some((m) => m.id === 'm-fast')).toBe(true);
    expect(snap.mail.unified.some((m) => m.id === 'm-late')).toBe(true);
    expect(snap.mail.unified.some((m) => m.id === 'm-after')).toBe(true);
  });

  it('keeps waiting accounts on a healthy server when one account in the first wave fails fast', async () => {
    vi.useFakeTimers();
    const active = { id: 'me@active.example.org', email: 'me@active.example.org', username: 'me', serverUrl: 'https://active.example.org', displayName: 'Me', avatarColor: '#112233' };
    const peers = Array.from({ length: 10 }, (_, i) => ({
      id: `b${i}@one.example.org`,
      email: `b${i}@one.example.org`,
      username: `b${i}`,
      serverUrl: 'https://one.example.org',
      displayName: `Peer ${i}`,
      avatarColor: '#336699',
    }));
    const all = [active, ...peers];
    await AsyncStorage.setItem('account-registry', JSON.stringify({
      state: { accounts: all, activeAccountId: active.id },
    }));
    for (const acc of all) {
      const key = await storedCredentialsKey(acc.id);
      SECURE_STORE.set(key, JSON.stringify({ serverUrl: acc.serverUrl, username: acc.username, password: 'pw' }));
    }

    SERVER.fetch.mockImplementation(async (url, init) => {
      const host = new URL(url).hostname;
      const user = userFromAuth(init);
      if (user === 'b0') throw new Error('ECONNRESET');
      if (host === 'one.example.org') {
        // Slower than b0's fast network error (including any fallback URL), well under timeout.
        await new Promise((r) => setTimeout(r, 5_000));
      }
      if (url.endsWith('/jmap/session')) {
        return json(200, {
          apiUrl: `https://${host}/jmap/`,
          primaryAccounts: { 'urn:ietf:params:jmap:mail': `acc-${user}` },
          accounts: { [`acc-${user}`]: { name: user, isPersonal: true, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } } },
          capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: 4 } },
        });
      }
      const calls = JSON.parse(String(init?.body)).methodCalls as Array<[string, Record<string, unknown>, string]>;
      const methodResponses = calls.map(([name, , cid]) => {
        if (name === 'Mailbox/query') return [name, { ids: ['in'] }, cid];
        if (name === 'Mailbox/get') return [name, { list: [{ id: 'in', role: 'inbox', name: 'Inbox', unreadEmails: 4, totalEmails: 5 }] }, cid];
        if (name === 'Identity/get') return [name, { list: [{ email: `${user}@${host}` }] }, cid];
        if (name === 'Email/query') return [name, { ids: [`m-${user}`], total: 1 }, cid];
        if (name === 'Email/get') {
          return [name, {
            list: [{
              id: `m-${user}`,
              threadId: `t-${user}`,
              mailboxIds: { in: true },
              keywords: {},
              receivedAt: '2026-12-20T10:00:00Z',
              from: [{ name: 'Sender', email: 's@example.org' }],
              subject: `Hello ${user}`,
              preview: 'Hi',
              hasAttachment: false,
            }],
          }, cid];
        }
        if (name === 'Thread/get') return [name, { list: [{ id: `t-${user}`, emailIds: [`m-${user}`] }] }, cid];
        return [name, { list: [] }, cid];
      });
      return json(200, { methodResponses });
    });

    const pending = refreshSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    const snap = await pending;

    expect(snap.accounts.find((a) => a.id === 'b0@one.example.org')?.unread).toBe(0);
    for (let i = 1; i < 10; i++) {
      expect(snap.accounts.find((a) => a.id === `b${i}@one.example.org`)?.unread).toBe(4);
    }
  });
});
