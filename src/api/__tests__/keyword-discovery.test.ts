import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    request: vi.fn(),
    getMaxObjectsInGet: vi.fn(() => 500),
  },
}));

import { jmapClient } from '../jmap-client';
import { discoverKeywords } from '../keyword-discovery';

const mockRequest = jmapClient.request as ReturnType<typeof vi.fn>;

// The keywords of each message, newest first; `page` is the most ids per query.
function serve(messages: string[], page: number, withTotal = true) {
  mockRequest.mockImplementation(async (calls: Array<[string, Record<string, any>, string]>) => {
    const { position, limit } = calls[0][1];
    const slice = messages.slice(position, position + Math.min(limit, page));
    return {
      methodResponses: [
        ['Email/query', { ids: slice.map((_, i) => `m${position + i}`), ...(withTotal && position === 0 ? { total: messages.length } : {}) }, '0'],
        ['Email/get', { list: slice.map((keyword) => ({ keywords: { [keyword]: true } })) }, '1'],
      ],
    };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('discoverKeywords', () => {
  it('reads on past pages shorter than asked for, with or without a total', async () => {
    const messages = ['a', 'a', 'a', 'a', 'old'];
    for (const withTotal of [true, false]) {
      serve(messages, 2, withTotal);
      await expect(discoverKeywords()).resolves.toEqual({ keywords: { a: 4, old: 1 }, scanned: 5, total: 5, complete: true });
    }
  });

  it('is not complete when the limit ends it early', async () => {
    serve(['a', 'a', 'old'], 2);
    await expect(discoverKeywords({ limit: 2 })).resolves.toMatchObject({ scanned: 2, total: 3, complete: false });
  });

  it('fails when the server refuses a part', async () => {
    const refused = ['error', { type: 'serverFail', description: 'try later' }];
    mockRequest.mockResolvedValue({ methodResponses: [[...refused, '0'], [...refused, '1']] });
    await expect(discoverKeywords()).rejects.toThrow('try later');
    mockRequest.mockResolvedValue({ methodResponses: [['Email/query', { ids: ['m0'], total: 1 }, '0'], [...refused, '1']] });
    await expect(discoverKeywords()).rejects.toThrow('try later');
  });
});
