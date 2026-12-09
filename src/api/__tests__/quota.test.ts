import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    request: vi.fn(),
    currentSession: { capabilities: { 'urn:ietf:params:jmap:quota': {} } } as unknown,
  },
}));

import { jmapClient } from '../jmap-client';
import { fetchMailQuota } from '../quota';

const mockRequest = jmapClient.request as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('fetchMailQuota', () => {
  it('names the mail capability so Stalwart 1.2.3+ lists the mail quota', async () => {
    mockRequest.mockResolvedValue({
      methodResponses: [['Quota/get', {
        list: [{ resourceType: 'octets', used: 10, hardLimit: 100, types: ['Email'] }],
      }, '0']],
    });

    const result = await fetchMailQuota();

    expect(result).toEqual({ used: 10, total: 100 });
    const using = mockRequest.mock.calls[0][1] as string[];
    expect(using).toEqual(expect.arrayContaining([
      'urn:ietf:params:jmap:core',
      'urn:ietf:params:jmap:quota',
      'urn:ietf:params:jmap:mail',
    ]));
  });
});
