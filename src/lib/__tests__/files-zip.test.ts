import { beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';

const { client, fetched } = vi.hoisted(() => ({
  client: {
    login: 'ann',
    token: 'a-1',
    // As the client does: only for the login it holds now.
    authHeaderFor(login: string) {
      if (login !== this.login) throw Object.assign(new Error('Another account was opened'), { name: 'SessionSupersededError' });
      return this.authHeader;
    },
    get authHeader() { return `Bearer ${this.token}`; },
    ensureFreshToken: vi.fn(async () => undefined),
    forceRefreshToken: vi.fn(async () => false),
  },
  fetched: vi.fn(),
}));
vi.mock('../../api/jmap-client', () => ({ jmapClient: client }));
vi.mock('../../api/files', () => ({
  getFileNodeDownloadUrl: (node: { name: string }) => `https://${client.login}.example.com/${node.name}`,
}));
vi.mock('../client-cert', () => ({ secureFetch: fetched }));

import { zipFiles } from '../files-zip';

const entries = ['a.txt', 'b.txt'].map((name) => ({ node: { id: name, name } as never, path: `docs/${name}` }));
const file = (text: string) => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(text).buffer });
const requests = () => fetched.mock.calls.map(([url, init]) => `${url} ${init.headers.Authorization}`);

beforeEach(() => {
  client.login = 'ann';
  client.token = 'a-1';
  fetched.mockReset();
  client.forceRefreshToken.mockReset().mockResolvedValue(false);
});

describe('zipFiles', () => {
  it('puts every file under its path, each with the token of the moment', async () => {
    fetched.mockImplementationOnce(async () => { client.token = 'a-2'; return file('one'); });
    fetched.mockImplementationOnce(async () => file('two'));
    const seen: number[] = [];
    const zip = await JSZip.loadAsync(await zipFiles(entries, (n) => seen.push(n)));

    expect(await zip.file('docs/a.txt')!.async('string')).toBe('one');
    expect(await zip.file('docs/b.txt')!.async('string')).toBe('two');
    expect(seen).toEqual([1, 2]);
    expect(requests()).toEqual(['https://ann.example.com/a.txt Bearer a-1', 'https://ann.example.com/b.txt Bearer a-2']);
  });

  it('fetches a file again with a renewed token when the old one ran out', async () => {
    fetched.mockImplementationOnce(async () => file('one'));
    fetched.mockImplementationOnce(async () => ({ ok: false, status: 401 }));
    fetched.mockImplementationOnce(async () => file('two'));
    client.forceRefreshToken.mockImplementationOnce(async () => { client.token = 'a-2'; return true; });
    const zip = await JSZip.loadAsync(await zipFiles(entries, () => undefined));

    expect(await zip.file('docs/b.txt')!.async('string')).toBe('two');
    expect(requests().slice(1)).toEqual(['https://ann.example.com/b.txt Bearer a-1', 'https://ann.example.com/b.txt Bearer a-2']);
  });

  it('keeps files apart whose names differ in case only', async () => {
    fetched.mockImplementationOnce(async () => file('one'));
    fetched.mockImplementationOnce(async () => file('two'));
    const pair = ['Report.pdf', 'report.pdf'].map((name) => ({ node: { id: name, name } as never, path: name }));
    const zip = await JSZip.loadAsync(await zipFiles(pair, () => undefined));

    expect(await zip.file('Report.pdf')!.async('string')).toBe('one');
    expect(await zip.file('report (1).pdf')!.async('string')).toBe('two');
  });

  it('stays with the account it was started for', async () => {
    fetched.mockImplementation(async () => { client.login = 'bob'; return file('one'); });
    await expect(zipFiles(entries, () => undefined)).rejects.toMatchObject({ name: 'SessionSupersededError' });
    expect(requests()).toEqual(['https://ann.example.com/a.txt Bearer a-1']);
  });
});
