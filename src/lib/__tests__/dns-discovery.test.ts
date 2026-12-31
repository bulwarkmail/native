import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NativeModules } from 'react-native';
import { orderSrv, queryMx, querySrv } from '../dns-records';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverServerForEmail } from '../server-discovery';

const { fetch, dns } = vi.hoisted(() => ({
  fetch: vi.fn(),
  dns: { querySrv: vi.fn(), queryMx: vi.fn() },
}));
vi.mock('react-native', () => ({ NativeModules: { BulwarkDns: dns } }));
vi.mock('../client-cert', () => ({ secureFetch: fetch, getClientCert: async () => null }));

const srv = (target: string, port = 443, priority = 0, weight = 0) => ({ target, port, priority, weight });
const discover = (options = {}) => discoverServerForEmail('a@example.com', options);
function answers(...hosts: string[]) {
  fetch.mockImplementation(async (url: string) => ({
    status: hosts.some(host => url === `https://${host}/.well-known/jmap`) ? 401 : 404,
  }));
}

describe('DNS discovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dns.querySrv.mockResolvedValue([srv('mx.example.com')]);
    dns.queryMx.mockResolvedValue([]);
    answers('mx.example.com');
  });

  it('finds a server reachable only by SRV', async () => {
    expect(await discover()).toEqual({ url: 'https://mx.example.com', source: 'srv', needsConfirmation: false });
  });

  it('sends no cookies or sign-in with any probe', async () => {
    await discover();
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({ credentials: 'omit', headers: { Accept: 'application/json' } });
      expect(init.headers).not.toHaveProperty('Authorization');
    }
  });

  it('normalizes a custom port and prefers in-domain SRV over names', async () => {
    dns.querySrv.mockResolvedValue([srv('MX.Example.COM.', 8443)]);
    answers('mx.example.com:8443', 'example.com');
    expect(await discover()).toMatchObject({ url: 'https://mx.example.com:8443', source: 'srv' });
    expect(dns.queryMx).not.toHaveBeenCalled();
  });

  it('orders by priority and draws inclusively with zero weights first', () => {
    const later = srv('last.example.com', 443, 1);
    const heavy = srv('a.example.com', 443, 0, 9);
    const light = srv('b.example.com', 443, 0, 1);
    const zero = srv('c.example.com');
    const records = [later, heavy, light, zero];
    expect(orderSrv(records, () => 0)).toEqual([zero, heavy, light, later]);
    expect(orderSrv(records, () => 0.99)).toEqual([light, heavy, zero, later]);
  });

  it('limits SRV probing to four targets', async () => {
    dns.querySrv.mockResolvedValue([1, 2, 3, 4, 5].map(i => srv(`mx${i}.example.com`, 443, i)));
    expect(await discover()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it('suppresses MX for explicit no-service', async () => {
    dns.querySrv.mockResolvedValue([srv('.', 0)]);
    expect(await discover()).toBeNull();
    expect(dns.queryMx).not.toHaveBeenCalled();
  });

  it('handles missing, rejected and malformed responses', async () => {
    NativeModules.BulwarkDns = undefined;
    try {
      expect(await discover()).toBeNull();
    } finally {
      NativeModules.BulwarkDns = dns;
    }
    dns.querySrv.mockRejectedValue(new Error());
    dns.queryMx.mockResolvedValue({});
    expect(await discover()).toBeNull();
    dns.querySrv.mockResolvedValue([null, {}, srv('a'), srv('a..example.com'), srv('a.example.com/path'),
      srv('a@example.com'), srv('-a.example.com'), srv('a.example.com', 0), srv('a.example.com', 65536),
      srv('a.example.com', 443, -1), srv('a.example.com', 443, 0, 0.5)]);
    expect(await querySrv('_jmap._tcp.example.com', 100)).toEqual([]);
    dns.queryMx.mockResolvedValue([{ preference: 0, exchange: '.' }, { preference: -1, exchange: 'example.com' }]);
    expect(await queryMx('example.com', 100)).toEqual([]);
  });

  it('uses names when SRV fails or points outside', async () => {
    answers('mail.example.com', 'example.org');
    expect(await discover()).toMatchObject({ source: 'name' });
    dns.querySrv.mockResolvedValue([srv('example.org')]);
    expect(await discover()).toMatchObject({ source: 'name', needsConfirmation: false });
    expect(dns.queryMx).not.toHaveBeenCalled();
  });

  it.each(['example.org', 'evil-example.com', 'example.com.evil.example.net'])('warns for %s', async host => {
    dns.querySrv.mockResolvedValue([srv(host)]);
    answers(host);
    expect(await discover()).toMatchObject({ source: 'srv', needsConfirmation: true });
  });

  it.each([['mx.example.com', 'example.org'], ['example.org', 'mx.example.com']])(
    'checks both ends of %s redirecting to %s', async (target, final) => {
      dns.querySrv.mockResolvedValue([srv(target)]);
      fetch.mockImplementation(async url => url.startsWith(`https://${target}/`)
        ? { status: 401, url: `https://${final}/jmap` } : { status: 404 });
      expect(await discover()).toMatchObject({ url: `https://${final}`, needsConfirmation: true });
    });

  it.each(['mx.example.com', 'mx.example.org'])('uses MX in preference order for %s', async host => {
    dns.querySrv.mockResolvedValue([]);
    dns.queryMx.mockResolvedValue(['last.example.com', 'other.example.com', host].map((exchange, i) =>
      ({ exchange, preference: 3 - i })));
    answers(host, 'other.example.com');
    expect(await discover()).toEqual({ source: 'mx', url: `https://${host}`, needsConfirmation: host.endsWith('.org') });
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(fetch.mock.calls.flat()).not.toContain('https://last.example.com/.well-known/jmap');
  });

  it('skips DNS for known and local domains and queries IDNs in ASCII', async () => {
    await discover({ knownServerUrls: ['https://example.com'] });
    await discoverServerForEmail('a@example.local');
    await discoverServerForEmail('a@example.localhost');
    expect(dns.querySrv).not.toHaveBeenCalled();
    expect(dns.queryMx).not.toHaveBeenCalled();
    await discoverServerForEmail('a@bücher.example.com');
    expect(dns.querySrv.mock.calls[0][0]).toBe('_jmap._tcp.xn--bcher-kva.example.com');
  });

  it('cancels during DNS without starting MX', async () => {
    dns.querySrv.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const result = discover({ signal: controller.signal });
    controller.abort();
    expect(await result).toBeNull();
    expect(dns.queryMx).not.toHaveBeenCalled();
  });

  it('does not wait on hung DNS or outside probes when a name answers', async () => {
    vi.useFakeTimers();
    try {
      answers('example.com');
      dns.querySrv.mockReturnValueOnce(new Promise(() => {}));
      expect(await discover()).toMatchObject({ source: 'name' });
      dns.querySrv.mockResolvedValue([srv('example.org')]);
      fetch.mockImplementation(async url => url.startsWith('https://example.org/')
        ? new Promise(() => {}) : { status: 401 });
      expect(await discover()).toMatchObject({ source: 'name' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns an in-domain SRV winner without waiting for hung names', async () => {
    vi.useFakeTimers();
    try {
      fetch.mockImplementation(async url => url.startsWith('https://mx.example.com/')
        ? { status: 401 } : new Promise(() => {}));
      expect(await discover()).toMatchObject({ source: 'srv' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares a deadline across DNS and probes', async () => {
    vi.useFakeTimers();
    try {
      dns.querySrv.mockReturnValueOnce(new Promise(() => {}));
      const hung = discover({ timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(100);
      expect(await hung).toBeNull();
      dns.querySrv.mockImplementation(() => new Promise(resolve =>
        setTimeout(() => resolve([srv('mx.example.com')]), 80)));
      fetch.mockImplementation(async url => url.startsWith('https://mx.example.com/')
        ? new Promise(() => {}) : { status: 404 });
      const delayed = discover({ timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(100);
      expect(await delayed).toBeNull();
      expect(dns.queryMx).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('keeps a DNS warning separate from transient notices before either sign-in action', () => {
  const screen = readFileSync(join(__dirname, '../../screens/LoginScreen.tsx'), 'utf8');
  const confirm = readFileSync(join(__dirname, '../../screens/login/ConfirmStep.tsx'), 'utf8');
  const found = screen.slice(screen.indexOf('if (found) {'), screen.indexOf('const handleServerContinue'));
  expect(found).toContain('setServerDiscovered(!found.needsConfirmation)');
  expect(found).toContain("goTo('confirm')");
  expect(found).not.toContain('runHandoff(');
  // Editing the address must not drop the warning about the server.
  expect(screen).toContain('const warningDomain = warning?.url === serverUrl ? emailDomain(warning.email) : null;');
  expect(screen).toContain('toUnicodeDomain(warningDomain)');
  expect(confirm).toMatch(/warningDomain \? \([\s\S]*dns_warning_detail[\s\S]*hostOf\(serverUrl\)[\s\S]*\) : \([\s\S]*provider_title/);
  expect(confirm.indexOf('dns_warning_detail')).toBeLessThan(confirm.indexOf('onPress={onUsePassword}'));
});
