import { createRequire } from 'node:module';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearClientCert, fetchWithoutForeignRedirect, getClientCert, pickClientCert, secureFetch } from '../client-cert';

// client-cert.ts requires react-native on first use: this stands in for it.
const require = createRequire(import.meta.url);
const native = {
  getSelection: vi.fn(async () => ({ alias: 'my-cert', host: 'mail.example.com' })),
  pickAlias: vi.fn(), clearAlias: vi.fn(), fetchSecure: vi.fn(),
};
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

describe('the server a client certificate belongs to', () => {
  const answer = { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' };
  const plain = vi.fn(async (url: string) => ({ status: 200, url, headers: new Headers() }));

  beforeEach(() => {
    plain.mockClear();
    native.fetchSecure.mockResolvedValue(answer);
    vi.stubGlobal('fetch', plain);
  });

  it('gets its requests with the certificate, whatever the case or port', async () => {
    for (const url of ['https://mail.example.com/jmap/', 'https://MAIL.example.com/jmap/', 'https://mail.example.com:8443/jmap/']) {
      await secureFetch(url);
    }
    expect(native.fetchSecure).toHaveBeenCalledTimes(3);
    expect(plain).not.toHaveBeenCalled();
  });

  it('is the only one: requests to others go out as without a certificate', async () => {
    const others = ['https://login.example.com/token', 'https://example.com/', 'https://mail.example.com.example.net/', 'https://mail.example.com@example.net/'];
    for (const url of others) {
      await secureFetch(url);
      await fetchWithoutForeignRedirect(url);
    }
    expect(native.fetchSecure).not.toHaveBeenCalled();
    expect(plain).toHaveBeenCalledTimes(others.length * 2);
  });

  it('is left by a redirect that names another host without a scheme', async () => {
    native.fetchSecure.mockResolvedValueOnce({ ...answer, status: 302, headers: { Location: '//login.example.com/jmap/' } });
    const response = await secureFetch('https://mail.example.com/jmap/');
    expect(response.status).toBe(302);
    expect(native.fetchSecure).toHaveBeenCalledTimes(1);
  });

  it('changes with the next pick, and stays when the user cancels', async () => {
    native.pickAlias.mockResolvedValueOnce(null);
    expect(await pickClientCert('https://other.example.com')).toBeNull();
    expect(await getClientCert()).toEqual({ alias: 'my-cert', host: 'mail.example.com' });

    native.pickAlias.mockResolvedValueOnce('new-cert');
    await pickClientCert('https://Other.example.com:8443/webmail');
    expect(native.pickAlias).toHaveBeenLastCalledWith('other.example.com');
    await secureFetch('https://mail.example.com/jmap/');
    expect(native.fetchSecure).not.toHaveBeenCalled();
    await secureFetch('https://other.example.com/jmap/');
    expect(native.fetchSecure).toHaveBeenCalledTimes(1);

    await clearClientCert();
    expect(await getClientCert()).toBeNull();
  });
});
