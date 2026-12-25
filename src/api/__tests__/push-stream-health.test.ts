import { createRequire } from 'node:module';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The keep-alive echo is only sent while the event stream is not healthy
// (PF6), so the stream has to say when it is.

type Handler = (event: { xhrStatus?: number; data?: string }) => void;
const sources: FakeEventSource[] = [];
class FakeEventSource {
  handlers = new Map<string, Handler[]>();
  closed = false;
  constructor(readonly url: string, readonly options: { headers: Record<string, string> }) { sources.push(this); }
  addEventListener(type: string, handler: Handler) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }
  removeEventListener(type: string, handler: Handler) {
    this.handlers.set(type, (this.handlers.get(type) ?? []).filter((h) => h !== handler));
  }
  close() { this.closed = true; }
  emit(type: string, event: { xhrStatus?: number; data?: string } = {}) {
    for (const h of this.handlers.get(type) ?? []) h(event);
  }
}

// push-stream loads the library with require(), which vi.mock does not
// reach: seed Node's module cache instead.
const nodeRequire = createRequire(import.meta.url);
const ssePath = nodeRequire.resolve('react-native-sse');
nodeRequire.cache[ssePath] = { id: ssePath, filename: ssePath, loaded: true, exports: { default: FakeEventSource } } as NodeJS.Module;
vi.mock('../../lib/client-cert', () => ({ getClientCertAlias: vi.fn(async () => null) }));
vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    currentSession: { eventSourceUrl: 'https://mail.example.com/eventsource/?types={types}&closeafter={closeafter}&ping={ping}' },
    authHeader: 'Basic dXNlcjpwYXNz',
    login: { serverUrl: 'https://mail.example.com', username: 'user' },
    // As the client does: only for the login it holds now.
    authHeaderFor(login: unknown) {
      if (login !== this.login) throw new Error('Another account was opened');
      return this.authHeader;
    },
    ensureFreshToken: vi.fn(async () => undefined),
    onTokenRefresh: vi.fn(() => () => undefined),
    request: vi.fn(),
  },
  AuthenticationError: class AuthenticationError extends Error {},
}));

import { jmapClient } from '../jmap-client';
import { startLiveUpdates } from '../push-stream';

beforeEach(() => {
  sources.length = 0;
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

describe('live updates and account changes', () => {
  const OWN = { login: jmapClient.login, authHeader: jmapClient.authHeader };
  const OTHER = { login: { serverUrl: 'https://mail.example.net', username: 'other' }, authHeader: 'Bearer other' };
  const hold = (held: typeof OWN) => Object.assign(jmapClient, held);
  const open = () => sources.filter((s) => !s.closed);
  afterEach(() => { hold(OWN); });

  it('keeps the stream with the account it was started for, and brings it back', async () => {
    const handle = await startLiveUpdates({ onStateChange: () => undefined });
    sources[0].emit('open');
    hold(OTHER);
    sources[0].emit('error', { xhrStatus: 0 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sources).toHaveLength(1);

    // The change was given up: the account is served again.
    hold(OWN);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sources).toHaveLength(2);
    expect(sources[1].options.headers).toEqual({ Authorization: OWN.authHeader });
    sources[1].emit('open');
    expect(handle.healthy).toBe(true);
    handle.close();
  });

  it('keeps the stream with its account while its token is renewed', async () => {
    const handle = await startLiveUpdates({ onStateChange: () => undefined });
    vi.mocked(jmapClient.ensureFreshToken).mockImplementationOnce(async () => { hold(OTHER); });
    handle.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(sources).toHaveLength(1);
    handle.close();
  });

  it('leaves one stream open when the token is renewed on the way, and none once closed', async () => {
    let renewed!: () => void;
    vi.mocked(jmapClient.onTokenRefresh).mockImplementationOnce((listener) => { renewed = listener; return () => undefined; });
    const handle = await startLiveUpdates({ onStateChange: () => undefined });
    vi.mocked(jmapClient.ensureFreshToken).mockImplementationOnce(async () => { renewed(); });
    handle.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(open()).toHaveLength(1);

    let goOn!: () => void;
    vi.mocked(jmapClient.ensureFreshToken).mockImplementationOnce(() => new Promise<void>((resolve) => { goOn = resolve; }));
    handle.reconnect();
    handle.close();
    goOn();
    await vi.advanceTimersByTimeAsync(0);
    expect(open()).toHaveLength(0);
  });
});

describe('live updates health', () => {
  it('is healthy only while the stream is open and pinging', async () => {
    const handle = await startLiveUpdates({ onStateChange: () => undefined });
    expect(handle.mode).toBe('sse');
    expect(handle.healthy).toBe(false);

    sources[0].emit('open');
    expect(handle.healthy).toBe(true);
    sources[0].emit('ping');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(handle.healthy).toBe(true);

    // Three missed pings: the watchdog drops the stream.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(handle.healthy).toBe(false);
    handle.close();
  });

  it('is not healthy after a network error or once closed', async () => {
    const handle = await startLiveUpdates({ onStateChange: () => undefined });
    sources[0].emit('open');
    sources[0].emit('error', { xhrStatus: 0 });
    expect(handle.healthy).toBe(false);

    // First retry after a dropped socket: 5 s.
    await vi.advanceTimersByTimeAsync(5_000);
    sources[1].emit('open');
    expect(handle.healthy).toBe(true);
    handle.close();
    expect(handle.healthy).toBe(false);
  });

  it('goes back to the stream on reconnect after giving up on it while offline', async () => {
    const handle = await startLiveUpdates({ onStateChange: () => undefined });
    // Every connect fails while the device is offline, until the stream is
    // given up on for polling.
    for (let i = 0; i < 6; i++) {
      sources[sources.length - 1].emit('error', { xhrStatus: 0 });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(handle.mode).toBe('polling');
    const before = sources.length;

    // The network is back: the app asks for a reconnect.
    handle.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(sources.length).toBe(before + 1);
    sources[sources.length - 1].emit('open');
    expect(handle.mode).toBe('sse');
    expect(handle.healthy).toBe(true);
    handle.close();
  });
});
