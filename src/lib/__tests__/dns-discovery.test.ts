import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NativeModules } from 'react-native';
import { orderSrv, querySrv } from '../dns-records';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverServerForEmail } from '../server-discovery';

const { fetch, dns } = vi.hoisted(() => ({
  fetch: vi.fn(),
  dns: { querySrv: vi.fn() },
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

  it('asks only the names for explicit no-service', async () => {
    dns.querySrv.mockResolvedValue([srv('.', 0)]);
    expect(await discover()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('handles missing, rejected and malformed responses', async () => {
    NativeModules.BulwarkDns = undefined;
    try {
      expect(await discover()).toBeNull();
    } finally {
      NativeModules.BulwarkDns = dns;
    }
    dns.querySrv.mockRejectedValue(new Error());
    expect(await discover()).toBeNull();
    dns.querySrv.mockResolvedValue([null, {}, srv('a'), srv('a..example.com'), srv('a.example.com/path'),
      srv('a@example.com'), srv('-a.example.com'), srv('a.example.com', 0), srv('a.example.com', 65536),
      srv('a.example.com', 443, -1), srv('a.example.com', 443, 0, 0.5)]);
    expect(await querySrv('_jmap._tcp.example.com', 100)).toEqual([]);
    dns.querySrv.mockResolvedValue({});
    expect(await querySrv('_jmap._tcp.example.com', 100)).toEqual([]);
  });

  it('uses names when SRV fails or points outside', async () => {
    answers('mail.example.com', 'example.org');
    expect(await discover()).toMatchObject({ source: 'name' });
    dns.querySrv.mockResolvedValue([srv('example.org')]);
    expect(await discover()).toMatchObject({ source: 'name', needsConfirmation: false });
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

  it('asks an outside SRV host only once the names found nothing', async () => {
    dns.querySrv.mockResolvedValue([srv('example.org')]);
    const asked = () => fetch.mock.calls.map(([url]) => new URL(url).host);
    answers('mail.example.com', 'example.org');
    await discover();
    expect(asked()).not.toContain('example.org');

    let failName = () => {};
    fetch.mockReset().mockImplementation(url => url.startsWith('https://webmail.')
      ? new Promise(resolve => { failName = () => resolve({ status: 404 }); })
      : Promise.resolve({ status: url.startsWith('https://example.org/') ? 401 : 404 }));
    const result = discover();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(asked()).toHaveLength(3);
    failName();
    expect(await result).toMatchObject({ url: 'https://example.org', needsConfirmation: true });
    expect(asked()).toHaveLength(4);
  });

  it('prefers a name over an in-domain SRV host that redirects outside', async () => {
    fetch.mockImplementation(async url => url.startsWith('https://mx.example.com/')
      ? { status: 401, url: 'https://example.org/jmap' }
      : { status: url.startsWith('https://mail.example.com/') ? 401 : 404 });
    expect(await discover()).toEqual({ url: 'https://mail.example.com', source: 'name', needsConfirmation: false });
  });

  it('skips DNS for known and local domains and queries IDNs in ASCII', async () => {
    await discover({ knownServerUrls: ['https://example.com'] });
    await discoverServerForEmail('a@example.local');
    await discoverServerForEmail('a@example.localhost');
    expect(dns.querySrv).not.toHaveBeenCalled();
    await discoverServerForEmail('a@bücher.example.com');
    expect(dns.querySrv.mock.calls[0][0]).toBe('_jmap._tcp.xn--bcher-kva.example.com');
  });

  it('cancels during DNS', async () => {
    dns.querySrv.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const result = discover({ signal: controller.signal });
    controller.abort();
    expect(await result).toBeNull();
  });

  it('does not wait on hung DNS when a name answers', async () => {
    vi.useFakeTimers();
    try {
      answers('example.com');
      dns.querySrv.mockReturnValueOnce(new Promise(() => {}));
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
    } finally {
      vi.useRealTimers();
    }
  });
});

it('keeps a DNS warning separate from transient notices before either sign-in action', () => {
  const screen = readFileSync(join(__dirname, '../../screens/LoginScreen.tsx'), 'utf8');
  const confirm = readFileSync(join(__dirname, '../../screens/login/ConfirmStep.tsx'), 'utf8');
  const password = readFileSync(join(__dirname, '../../screens/login/PasswordStep.tsx'), 'utf8');
  const found = screen.slice(screen.indexOf('if (found) {'), screen.indexOf('const handleServerContinue'));
  expect(found).toContain('setServerDiscovered(!found.needsConfirmation)');
  expect(found).toContain("goTo('confirm')");
  expect(found).not.toContain('runHandoff(');
  // Editing the address must not drop the warning about the server.
  expect(screen).toContain('const warningDomain = warning?.url === serverUrl ? emailDomain(warning.email) : null;');
  expect(screen).toContain('toUnicodeDomain(warningDomain)');
  expect(confirm).toMatch(/warningDomain \? \(\s*<DnsWarning[^>]*hostOf\(serverUrl\)[\s\S]*\) : \([\s\S]*provider_title/);
  expect(confirm.indexOf('<DnsWarning')).toBeLessThan(confirm.indexOf('onPress={onUsePassword}'));
  // Nor is a server DNS named outside the domain called the user's provider.
  expect(confirm).toMatch(/warningDomain\s*\? t\('login\.mobile\.confirm_subtitle_outside'[\s\S]*?: t\('login\.mobile\.confirm_subtitle',/);
  // The password step says it too, before any field.
  expect(screen.match(/warningDomain=\{warningDomain \? toUnicodeDomain/g)).toHaveLength(2);
  expect(password).toMatch(/warningDomain \? <DnsWarning[^>]*hostOf\(serverUrl\)/);
  expect(password.indexOf('<DnsWarning')).toBeLessThan(password.indexOf('<Input'));
});

it('keeps the warning until a search finds another server', () => {
  const screen = readFileSync(join(__dirname, '../../screens/LoginScreen.tsx'), 'utf8');
  const search = screen.slice(screen.indexOf('const handleEmailContinue'), screen.indexOf('const handleServerContinue'));
  // A cancelled search leaves the first server filled in, so its warning stays.
  expect(search.match(/setWarning\(/g)).toHaveLength(1);
  expect(search.indexOf('setWarning(')).toBeGreaterThan(search.indexOf('if (!isLive(attempt)) return;'));
  expect(search).toContain('setWarning(found.needsConfirmation ? { email: value, url: found.url } : null);');
});
