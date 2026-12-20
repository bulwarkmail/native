import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestMock = vi.fn();

vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    session: { capabilities: { 'urn:ietf:params:jmap:core': {} } },
    hasAccountCapability: () => true,
    request: (...args: unknown[]) => requestMock(...args),
  },
}));

import { createAppPassword, refusedGrantPermissions } from '../account-security';

describe('refusedGrantPermissions', () => {
  it('parses Stalwart forbidden permission lists and ignores other messages', () => {
    expect(refusedGrantPermissions('You are not authorized to grant permissions: a, b and 2 more')).toEqual(['a', 'b']);
    expect(refusedGrantPermissions('You are not authorized to grant permissions: jmap-core, sieve')).toEqual(['jmap-core', 'sieve']);
    expect(refusedGrantPermissions('Permission denied')).toBeNull();
  });
});

describe('createAppPassword on a restricted grant', () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it('retries omitting only explicitly refused permissions via Disable', async () => {
    requestMock
      .mockResolvedValueOnce({
        methodResponses: [[
          'x:AppPassword/set',
          {
            notCreated: {
              new: {
                type: 'forbidden',
                description: 'You are not authorized to grant permissions: admin, tenant-manage and 1 more',
              },
            },
          },
          '0',
        ]],
      })
      .mockResolvedValueOnce({
        methodResponses: [[
          'x:AppPassword/set',
          {
            created: {
              new: { id: 'pw-1', secret: 'sec-1' },
            },
          },
          '0',
        ]],
      });

    const created = await createAppPassword({ description: 'Mail app' });
    expect(created).toEqual({ id: 'pw-1', secret: 'sec-1' });
    expect(requestMock).toHaveBeenCalledTimes(2);
    const secondCall = requestMock.mock.calls[1][0][0][1];
    expect(secondCall.create.new.permissions).toEqual({
      '@type': 'Disable',
      permissions: { admin: true, 'tenant-manage': true },
    });
  });

  it('throws immediately on non-permission errors', async () => {
    requestMock.mockResolvedValueOnce({
      methodResponses: [[
        'x:AppPassword/set',
        { notCreated: { new: { type: 'forbidden', description: 'Access denied' } } },
        '0',
      ]],
    });
    await expect(createAppPassword({ description: 'Mail app' })).rejects.toThrow('Access denied');
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});
