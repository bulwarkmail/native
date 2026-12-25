import { createRequire } from 'node:module';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { secureFetch } from '../client-cert';

// client-cert.ts requires react-native on first use: this stands in for it.
const require = createRequire(import.meta.url);
const native = { getAlias: vi.fn(async () => 'my-cert'), pickAlias: vi.fn(), clearAlias: vi.fn(), fetchSecure: vi.fn() };
const id = require.resolve('react-native');
require.cache[id] = { id, filename: id, loaded: true, exports: { NativeModules: { BulwarkClientCert: native } } } as never;

// React Native's Blob (Libraries/Blob/BlobManager.js) takes strings and blobs only.
class ReactNativeBlob {
  constructor(parts: unknown[] = []) {
    if (parts.some((part) => part instanceof ArrayBuffer || ArrayBuffer.isView(part))) {
      throw new Error("Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported");
    }
  }
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

beforeEach(() => {
  native.fetchSecure.mockReset();
  vi.stubGlobal('Blob', ReactNativeBlob);
});
afterAll(() => {
  vi.unstubAllGlobals();
  delete require.cache[id];
});

describe('secureFetch with a client certificate', () => {
  it('hands back status, headers and the body as text, JSON and bytes', async () => {
    const body = { name: 'Grüße 🎉' };
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    native.fetchSecure.mockResolvedValue({
      status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, bodyBase64: base64(bytes),
    });
    const response = await secureFetch('https://mail.example.com/jmap/');
    expect(response).toMatchObject({ status: 200, statusText: 'OK', ok: true, url: 'https://mail.example.com/jmap/', redirected: false });
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.text()).toBe(JSON.stringify(body));
    expect(await response.json()).toEqual(body);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it('names the address it was redirected to, and an error status as not ok', async () => {
    native.fetchSecure
      .mockResolvedValueOnce({ status: 307, statusText: '', headers: { Location: '/jmap/session' }, bodyBase64: '' })
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', headers: {}, bodyBase64: '' });
    const response = await secureFetch('https://mail.example.com/.well-known/jmap');
    expect(response).toMatchObject({ status: 404, ok: false, url: 'https://mail.example.com/jmap/session', redirected: true });
    expect(await response.text()).toBe('');
  });
});
