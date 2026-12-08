import { describe, it, expect, vi, beforeEach } from 'vitest';

// A folder sync after new mail used to be two requests in a row:
// Mailbox/changes, then a Mailbox/get of what it reported. The get now rides
// along by result reference.

vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'f',
    request: vi.fn(),
    hasAccountCapability: vi.fn(() => false),
    getAccountName: vi.fn(() => 'userc@example.org'),
    getMaxObjectsInGet: vi.fn(() => 500),
  },
}));

import { jmapClient } from '../jmap-client';
import { getMailboxChanges, MAILBOX_PROPERTIES } from '../email';

const mockRequest = jmapClient.request as ReturnType<typeof vi.fn>;

const changed = { accountId: 'f', oldState: 's1', newState: 's2', hasMoreChanges: false, created: ['n'], updated: ['a'], destroyed: ['x'] };

beforeEach(() => {
  mockRequest.mockReset();
});

describe('getMailboxChanges', () => {
  it('reads the created and updated folders in the same request', async () => {
    mockRequest.mockResolvedValue({
      methodResponses: [
        ['Mailbox/changes', changed, '0'],
        ['Mailbox/get', { accountId: 'f', state: 's2', list: [{ id: 'n', name: 'New' }], notFound: [] }, 'c'],
        ['Mailbox/get', { accountId: 'f', state: 's2', list: [{ id: 'a', name: 'Inbox', role: 'inbox' }], notFound: [] }, 'u'],
      ],
    });

    const result = await getMailboxChanges('s1');

    expect(mockRequest).toHaveBeenCalledTimes(1);
    const calls = mockRequest.mock.calls[0][0];
    expect(calls.slice(1)).toEqual([
      ['Mailbox/get', { accountId: 'f', '#ids': { resultOf: '0', name: 'Mailbox/changes', path: '/created' }, properties: MAILBOX_PROPERTIES }, 'c'],
      ['Mailbox/get', { accountId: 'f', '#ids': { resultOf: '0', name: 'Mailbox/changes', path: '/updated' }, properties: MAILBOX_PROPERTIES }, 'u'],
    ]);
    expect(result?.destroyed).toEqual(['x']);
    expect(result?.fetched?.map((m) => [m.id, m.name, m.accountId, m.isShared])).toEqual([
      ['n', 'New', 'f', false],
      ['a', 'Inbox', 'f', false],
    ]);
  });

  it('leaves the folders to a separate read when a chained get failed', async () => {
    mockRequest.mockResolvedValue({
      methodResponses: [
        ['Mailbox/changes', changed, '0'],
        ['error', { type: 'requestTooLarge' }, 'c'],
        ['Mailbox/get', { accountId: 'f', state: 's2', list: [], notFound: [] }, 'u'],
      ],
    });

    const result = await getMailboxChanges('s1');

    expect(result?.created).toEqual(['n']);
    expect(result?.fetched).toBeUndefined();
  });
});
