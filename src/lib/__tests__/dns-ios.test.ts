import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const read = (file: string) => readFileSync(resolve(__dirname, '../../..', file), 'utf8');
const swift = read('plugins/ios-dns/BulwarkDns.swift');

it('installs both DNS bridge sources and exposes matching selectors', () => {
  const plugin = createRequire(import.meta.url)('../../../plugins/ios-dns');
  expect(plugin.FILES).toEqual(['BulwarkDns.swift', 'BulwarkDns.m']);
  expect(read('app.config.js')).toContain("'./plugins/ios-dns'");
  const bridge = read('plugins/ios-dns/BulwarkDns.m');
  expect(bridge).toContain('RCT_EXTERN_MODULE(BulwarkDns, NSObject)');
  for (const method of ['querySrv', 'queryMx']) {
    expect(bridge).toContain(`RCT_EXTERN_METHOD(${method}:(NSString *)name timeoutMs:(double)timeoutMs resolver:`);
    expect(swift).toContain(`@objc func ${method}(_ name: String, timeoutMs: Double, resolver`);
  }
});

it('owns the callback context through the deadline and closes on the callback queue', () => {
  expect(swift).toContain('DNSServiceSetDispatchQueue(live, queue)');
  expect(swift).toContain('queue.asyncAfter(deadline: deadline) { self.finish([]) }');
  expect(swift).toContain('Unmanaged.passUnretained(self)');
  expect(swift).toContain('kDNSServiceFlagsMoreComing');
  expect(swift).toContain('kDNSServiceFlagsReturnIntermediates');
  expect(swift).toContain('kDNSServiceFlagsTimeout');
  // A CNAME on the way to the record doesn't end the query.
  expect(swift).toContain('guard kind == query.type else { return }');
  expect(swift).toContain('name + "."');
  expect(swift.match(/DNSServiceRefDeallocate\(/g)).toHaveLength(1);
  expect(swift).toContain('guard size <= 63, offset + size <= bytes.count');
});
