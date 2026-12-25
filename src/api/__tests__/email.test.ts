import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the jmap-client module
vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    serverUrl: 'https://mail.example.com',
    username: 'me@example.com',
    request: vi.fn(),
    getAccountName: vi.fn(() => 'me@example.com'),
    getSharedMailAccounts: vi.fn(() => []),
    getMaxCallsInRequest: vi.fn(() => 16),
    getMaxObjectsInGet: vi.fn(() => 500),
    getMaxObjectsInSet: vi.fn(() => 500),
    // Not Stalwart: sends keep their submission record (see
    // email-submission-cleanup.test.ts for Stalwart).
    hasAccountCapability: vi.fn(() => false),
  },
}));

import { jmapClient } from '../jmap-client';
import type { JMAPMethodCall } from '../types';
import {
  getMailboxes,
  getMailboxesWithState,
  getSharedMailboxes,
  queryEmails,
  queryEmailPage,
  queryEmailPagesAcrossAccounts,
  queryEmailsByFilter,
  getEmails,
  getFullEmail,
  getThread,
  patchKeywordsForEmails,
  patchKeywordsPerEmail,
  moveEmail,
  deleteEmail,
  searchEmails,
  sendEmail,
  archiveEmails,
  emptyMailbox,
  moveMailboxEmailsToTrash,
  markMailboxesAsRead,
  MAILBOX_PROPERTIES,
} from '../email';

const mockRequest = jmapClient.request as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('email operations', () => {
  describe('getMailboxes', () => {
    it('should fetch all mailboxes', async () => {
      const mailboxes = [
        { id: 'mb-1', name: 'Inbox', role: 'inbox', totalEmails: 10, unreadEmails: 3 },
        { id: 'mb-2', name: 'Sent', role: 'sent', totalEmails: 5, unreadEmails: 0 },
      ];
      mockRequest.mockResolvedValue({
        methodResponses: [['Mailbox/get', { list: mailboxes }, '0']],
      });

      const result = await getMailboxes();

      // Own folders keep their raw ids and pick up ownership metadata.
      expect(result).toEqual(mailboxes.map((m) => ({
        ...m,
        accountId: 'acc-1',
        accountName: 'me@example.com',
        isShared: false,
      })));
      expect(mockRequest).toHaveBeenCalledWith(
        [['Mailbox/get', { accountId: 'acc-1', properties: MAILBOX_PROPERTIES }, '0']],
      );
    });
  });

  describe('getSharedMailboxes', () => {
    const mockShared = jmapClient.getSharedMailAccounts as ReturnType<typeof vi.fn>;

    it('returns nothing when the session has no shared accounts', async () => {
      mockShared.mockReturnValue([]);

      expect(await getSharedMailboxes()).toEqual([]);
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it('prefixes ids and parent links per owning account', async () => {
      mockShared.mockReturnValue([{ id: 'grp-1', name: 'Support' }]);
      mockRequest.mockResolvedValue({
        methodResponses: [['Mailbox/get', {
          list: [
            { id: 'mb-1', name: 'Inbox', role: 'inbox', totalEmails: 4, unreadEmails: 2 },
            { id: 'mb-2', name: 'Escalations', parentId: 'mb-1', totalEmails: 1, unreadEmails: 0 },
          ],
        }, '0']],
      });

      const result = await getSharedMailboxes();

      expect(mockRequest).toHaveBeenCalledWith(
        [['Mailbox/get', { accountId: 'grp-1', properties: MAILBOX_PROPERTIES }, '0']],
      );
      expect(result).toEqual([
        {
          id: 'grp-1:mb-1',
          originalId: 'mb-1',
          name: 'Inbox',
          role: 'inbox',
          parentId: undefined,
          totalEmails: 4,
          unreadEmails: 2,
          accountId: 'grp-1',
          accountName: 'Support',
          isShared: true,
        },
        {
          id: 'grp-1:mb-2',
          originalId: 'mb-2',
          name: 'Escalations',
          parentId: 'grp-1:mb-1',
          totalEmails: 1,
          unreadEmails: 0,
          accountId: 'grp-1',
          accountName: 'Support',
          isShared: true,
        },
      ]);
    });

    it('maps each response back to its account and skips the ones that errored', async () => {
      mockShared.mockReturnValue([
        { id: 'grp-1', name: 'Support' },
        { id: 'grp-2', name: 'Sales' },
      ]);
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['error', { type: 'accountNotFound' }, '0'],
          ['Mailbox/get', { list: [{ id: 'mb-9', name: 'Inbox', role: 'inbox' }] }, '1'],
        ],
      });

      const failed: string[] = [];
      const result = await getSharedMailboxes((id) => failed.push(id));

      expect(result.map((m) => m.id)).toEqual(['grp-2:mb-9']);
      expect(result[0].accountName).toBe('Sales');
      // It has no folders for this user, which is an answer.
      expect(failed).toEqual([]);
    });

    it('names the account whose folders could not be read for the moment', async () => {
      mockShared.mockReturnValue([{ id: 'grp-1', name: 'Support' }, { id: 'grp-2', name: 'Sales' }]);
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['error', { type: 'serverUnavailable' }, '0'],
          ['Mailbox/get', { list: [{ id: 'mb-9', name: 'Inbox', role: 'inbox' }] }, '1'],
        ],
      });
      const failed: string[] = [];
      await getSharedMailboxes((id) => failed.push(id));
      expect(failed).toEqual(['grp-1']);
    });

    it('chunks requests to maxCallsInRequest', async () => {
      mockShared.mockReturnValue([
        { id: 'grp-1', name: 'Support' },
        { id: 'grp-2', name: 'Sales' },
        { id: 'grp-3', name: 'Billing' },
      ]);
      (jmapClient.getMaxCallsInRequest as ReturnType<typeof vi.fn>).mockReturnValue(2);
      mockRequest.mockResolvedValue({ methodResponses: [] });

      await getSharedMailboxes();

      expect(mockRequest).toHaveBeenCalledTimes(2);
      expect(mockRequest.mock.calls[0][0]).toHaveLength(2);
      expect(mockRequest.mock.calls[1][0]).toHaveLength(1);
    });
  });

  // #1502: Mailbox/get without ids over maxObjectsInGet is cut on 0.16 and
  // refused with requestTooLarge on 1.0.
  describe('folder lists over the get limit', () => {
    const mockMaxGet = jmapClient.getMaxObjectsInGet as ReturnType<typeof vi.fn>;
    const mockMaxCalls = jmapClient.getMaxCallsInRequest as ReturnType<typeof vi.fn>;
    const mockShared = jmapClient.getSharedMailAccounts as ReturnType<typeof vi.fn>;
    const folders = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `mb-${i}`, name: `Folder ${i}` }));

    /** A server with `all` folders that caps a get without ids at `cap` the 0.16 or 1.0 way. */
    function fakeServer(all: ReturnType<typeof folders>, cap: number, mode: '0.16' | '1.0', states: string[] = ['s1']) {
      let gets = 0;
      mockRequest.mockImplementation(async (calls: [string, Record<string, any>, string][]) => {
        const out: unknown[] = [];
        let lastIds: string[] = [];
        for (const [name, args, callId] of calls) {
          if (name === 'Mailbox/query') {
            const position = args.position ?? 0;
            lastIds = all.slice(position, position + args.limit).map((m) => m.id);
            out.push(['Mailbox/query', { ids: lastIds, queryState: 'q1', position, ...(args.calculateTotal ? { total: all.length } : {}) }, callId]);
          } else if (name === 'Mailbox/get') {
            const ids: string[] | undefined = args['#ids'] ? lastIds : args.ids;
            const state = states[Math.min(gets++, states.length - 1)];
            if (!ids) {
              if (all.length > cap) {
                out.push(mode === '1.0'
                  ? ['error', { type: 'requestTooLarge' }, callId]
                  : ['Mailbox/get', { list: all.slice(0, cap), state }, callId]);
              } else {
                out.push(['Mailbox/get', { list: all, state }, callId]);
              }
            } else {
              out.push(['Mailbox/get', { list: all.filter((m) => ids.includes(m.id)), notFound: [], state }, callId]);
            }
          }
        }
        return { methodResponses: out };
      });
    }

    it.each(['0.16', '1.0'] as const)('pages through Mailbox/query on Stalwart %s and returns every folder', async (mode) => {
      mockMaxGet.mockReturnValue(4);
      mockMaxCalls.mockReturnValue(16);
      fakeServer(folders(10), 4, mode);

      const { list, state } = await getMailboxesWithState();

      expect(list.map((m) => m.id)).toEqual(folders(10).map((m) => m.id));
      expect(state).toBe('s1');
      const queries = mockRequest.mock.calls.flatMap(([calls]) => calls).filter(([n]: JMAPMethodCall) => n === 'Mailbox/query');
      expect(queries.map(([, a]: JMAPMethodCall) => a.position)).toEqual([0, 4, 8]);
    });

    it('asks for each page by id on a server that takes one call per request', async () => {
      mockMaxGet.mockReturnValue(4);
      mockMaxCalls.mockReturnValue(1);
      fakeServer(folders(6), 4, '1.0');

      const { list } = await getMailboxesWithState();

      expect(list).toHaveLength(6);
      for (const [calls] of mockRequest.mock.calls) expect(calls).toHaveLength(1);
    });

    it('starts again when the folder state moves mid-load', async () => {
      mockMaxGet.mockReturnValue(4);
      mockMaxCalls.mockReturnValue(16);
      // The first get (capped) and the first page see s1, the second page s2,
      // then the retry sees s2 throughout.
      fakeServer(folders(6), 4, '0.16', ['s1', 's1', 's2', 's2']);

      const { list, state } = await getMailboxesWithState();

      expect(list).toHaveLength(6);
      expect(state).toBe('s2');
    });

    it('keeps the single get below the limit', async () => {
      mockMaxGet.mockReturnValue(4);
      mockMaxCalls.mockReturnValue(16);
      fakeServer(folders(3), 4, '1.0');

      expect((await getMailboxesWithState()).list).toHaveLength(3);
      expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    it('pages a shared account whose folder list is over the limit', async () => {
      mockMaxGet.mockReturnValue(4);
      mockMaxCalls.mockReturnValue(16);
      mockShared.mockReturnValue([{ id: 'grp-1', name: 'Support' }]);
      fakeServer(folders(9), 4, '1.0');

      const result = await getSharedMailboxes();

      expect(result.map((m) => m.id)).toEqual(folders(9).map((m) => `grp-1:${m.id}`));
      mockShared.mockReturnValue([]);
    });

    it('also reads a cut 0.16 list of a shared account to the end', async () => {
      mockMaxGet.mockReturnValue(4);
      mockMaxCalls.mockReturnValue(16);
      mockShared.mockReturnValue([{ id: 'grp-1', name: 'Support' }]);
      fakeServer(folders(5), 4, '0.16');

      expect(await getSharedMailboxes()).toHaveLength(5);
      mockShared.mockReturnValue([]);
    });

    afterEach(() => {
      mockMaxGet.mockReturnValue(500);
      mockMaxCalls.mockReturnValue(16);
      mockRequest.mockReset();
    });
  });

  describe('queryEmailsByFilter', () => {
    it('asks on until it has everything when the server gives smaller pages', async () => {
      const all = ['e1', 'e2', 'e3', 'e4', 'e5'];
      mockRequest.mockImplementation(async ([[, args]]: Array<[string, { position: number; limit: number }]>) => ({
        methodResponses: [['Email/query', {
          ids: all.slice(args.position, args.position + Math.min(args.limit, 2)), total: all.length,
        }, '0']],
      }));
      try {
        expect(await queryEmailsByFilter({ after: '2026-01-01T00:00:00Z' }, 100)).toEqual(all);
        expect(mockRequest).toHaveBeenCalledTimes(3);
        expect(await queryEmailsByFilter({}, 3)).toEqual(['e1', 'e2', 'e3']);
      } finally {
        mockRequest.mockReset();
      }
    });
  });

  describe('queryEmails', () => {
    it('should query emails with default options', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/query', { ids: ['e1', 'e2'], total: 2 }, '0']],
      });

      const result = await queryEmails('mb-1');

      expect(result).toEqual({ ids: ['e1', 'e2'], total: 2 });
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toEqual({ inMailbox: 'mb-1' });
      expect(call[1].limit).toBe(50);
      expect(call[1].position).toBe(0);
    });

    it('should support custom sort and limit', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/query', { ids: ['e1'], total: 1 }, '0']],
      });

      await queryEmails('mb-1', {
        limit: 10,
        sort: [{ property: 'subject', isAscending: true }],
      });

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].limit).toBe(10);
      expect(call[1].sort).toEqual([{ property: 'subject', isAscending: true }]);
    });

    it('should merge additional filter options', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/query', { ids: [], total: 0 }, '0']],
      });

      await queryEmails('mb-1', {
        filter: { hasKeyword: '$flagged' },
      });

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toEqual({ inMailbox: 'mb-1', hasKeyword: '$flagged' });
    });

    it('should AND-wrap a FilterOperator instead of spreading it', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/query', { ids: [], total: 0 }, '0']],
      });

      const userFilter = {
        operator: 'AND',
        conditions: [{ inMailbox: 'mb-1' }, { notKeyword: '$seen' }],
      };
      await queryEmails('mb-1', { filter: userFilter });

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toEqual({
        operator: 'AND',
        conditions: [{ inMailbox: 'mb-1' }, userFilter],
      });
    });
  });

  describe('queryEmailPage', () => {
    it('chains Email/query, Email/get and Thread/get in one request', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['Email/query', { ids: ['e2', 'e1'], total: 7, queryState: 'q-1' }, '0'],
          // Email/get may answer in another order than the query's.
          ['Email/get', { list: [{ id: 'e1', threadId: 't1' }, { id: 'e2', threadId: 't1' }], state: 's-1' }, '1'],
          ['Thread/get', { list: [{ id: 't1', emailIds: ['e1', 'e2', 'e3'] }] }, '2'],
        ],
      });

      const result = await queryEmailPage('mb-1', { limit: 25, position: 50, threads: true });

      expect(mockRequest).toHaveBeenCalledTimes(1);
      const calls = mockRequest.mock.calls[0][0];
      expect(calls).toEqual([
        ['Email/query', expect.objectContaining({
          accountId: 'acc-1', filter: { inMailbox: 'mb-1' }, position: 50, limit: 25, calculateTotal: true,
        }), '0'],
        ['Email/get', expect.objectContaining({
          accountId: 'acc-1',
          '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' },
        }), '1'],
        ['Thread/get', {
          accountId: 'acc-1',
          '#ids': { resultOf: '1', name: 'Email/get', path: '/list/*/threadId' },
        }, '2'],
      ]);
      expect(calls[1][1].properties).toContain('preview');
      expect(calls[1][1].properties).not.toContain('bodyStructure');
      expect(result).toEqual({
        ids: ['e2', 'e1'],
        total: 7,
        queryState: 'q-1',
        list: [{ id: 'e2', threadId: 't1' }, { id: 'e1', threadId: 't1' }],
        state: 's-1',
        threads: [{ id: 't1', emailIds: ['e1', 'e2', 'e3'] }],
      });
    });

    it('asks several accounts for a folder-less page in one request (#1082)', async () => {
      (jmapClient.getMaxCallsInRequest as ReturnType<typeof vi.fn>).mockReturnValueOnce(16);
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['Email/query', { ids: ['e1'], total: 3 }, '0:q'],
          ['Email/get', { list: [{ id: 'e1', threadId: 't1' }] }, '0:g'],
          ['Thread/get', { list: [{ id: 't1', emailIds: ['e1'] }] }, '0:t'],
          ['error', { type: 'forbidden' }, '1:q'],
          ['error', { type: 'invalidResultReference' }, '1:g'],
          ['error', { type: 'invalidResultReference' }, '1:t'],
        ],
      });
      const sort = [{ property: 'receivedAt', isAscending: false }];

      const pages = await queryEmailPagesAcrossAccounts(
        [{ position: 2, sort }, { accountId: 'grp-1', position: 0, sort }],
        { limit: 25, filter: { text: 'zephyr' }, threads: true },
      );

      expect(mockRequest).toHaveBeenCalledTimes(1);
      const calls = mockRequest.mock.calls[0][0];
      expect(calls.map((c: unknown[]) => [c[0], (c[1] as { accountId: string }).accountId, c[2]])).toEqual([
        ['Email/query', 'acc-1', '0:q'], ['Email/get', 'acc-1', '0:g'], ['Thread/get', 'acc-1', '0:t'],
        ['Email/query', 'grp-1', '1:q'], ['Email/get', 'grp-1', '1:g'], ['Thread/get', 'grp-1', '1:t'],
      ]);
      expect(calls[0][1]).toMatchObject({ filter: { text: 'zephyr' }, position: 2, limit: 25, sort });
      expect(calls[4][1]['#ids']).toEqual({ resultOf: '1:q', name: 'Email/query', path: '/ids' });
      expect(pages[0]).toEqual({
        accountId: undefined, ok: true, total: 3,
        list: [{ id: 'e1', threadId: 't1' }], threads: [{ id: 't1', emailIds: ['e1'] }],
      });
      expect(pages[1]).toMatchObject({ accountId: 'grp-1', ok: false, error: { type: 'forbidden' } });
    });

    it('splits the accounts over requests by maxCallsInRequest', async () => {
      (jmapClient.getMaxCallsInRequest as ReturnType<typeof vi.fn>).mockReturnValueOnce(4);
      mockRequest.mockImplementation(async (calls: Array<[string, Record<string, unknown>, string]>) => ({
        methodResponses: calls.map(([name, , id]) => (name === 'Email/query'
          ? [name, { ids: [], total: 0 }, id]
          : [name, { list: [] }, id])),
      }));
      const sort = [{ property: 'receivedAt', isAscending: false }];

      const pages = await queryEmailPagesAcrossAccounts(
        [{ position: 0, sort }, { accountId: 'g1', position: 0, sort }, { accountId: 'g2', position: 0, sort }],
        { limit: 10 },
      );

      // Two calls per account without threads: two accounts fit in one request.
      expect(mockRequest.mock.calls.map((c) => c[0].length)).toEqual([4, 2]);
      expect(pages.map((p) => p.ok)).toEqual([true, true, true]);
      mockRequest.mockReset();
    });

    it("sends each account's own filter in the shared request", async () => {
      (jmapClient.getMaxCallsInRequest as ReturnType<typeof vi.fn>).mockReturnValueOnce(16);
      mockRequest.mockImplementation(async (calls: Array<[string, Record<string, unknown>, string]>) => ({
        methodResponses: calls.map(([name, , id]) => (name === 'Email/query'
          ? [name, { ids: [], total: 0 }, id]
          : [name, { list: [] }, id])),
      }));
      const sort = [{ property: 'receivedAt', isAscending: false }];
      const own = { operator: 'AND', conditions: [{ text: 'x' }, { inMailboxOtherThan: ['trash'] }] };

      await queryEmailPagesAcrossAccounts(
        [{ position: 0, sort, filter: own }, { accountId: 'g1', position: 0, sort }],
        { limit: 10, filter: { text: 'x' } },
      );

      expect(mockRequest).toHaveBeenCalledTimes(1);
      const queries = mockRequest.mock.calls[0][0].filter((c: unknown[]) => c[0] === 'Email/query');
      expect(queries.map((c: unknown[]) => (c[1] as { filter: unknown }).filter)).toEqual([own, { text: 'x' }]);
      mockRequest.mockReset();
    });

    it('leaves Thread/get out unless asked, and targets a shared account', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['Email/query', { ids: [], total: 0, queryState: 'q-1' }, '0'],
          ['Email/get', { list: [], state: 's-1' }, '1'],
        ],
      });

      const result = await queryEmailPage('mb-1', { accountId: 'grp-1' });

      const calls = mockRequest.mock.calls[0][0];
      expect(calls.map((c: unknown[]) => c[0])).toEqual(['Email/query', 'Email/get']);
      expect(calls[0][1].accountId).toBe('grp-1');
      expect(calls[1][1].accountId).toBe('grp-1');
      // An empty page still reports the Email state.
      expect(result).toMatchObject({ list: [], state: 's-1', threads: [] });
    });

    it('keeps the page when Thread/get fails, and fails with the query', async () => {
      mockRequest.mockResolvedValueOnce({
        methodResponses: [
          ['Email/query', { ids: ['e1'], total: 1 }, '0'],
          ['Email/get', { list: [{ id: 'e1', threadId: 't1' }], state: 's-1' }, '1'],
          ['error', { type: 'serverFail' }, '2'],
        ],
      });
      const result = await queryEmailPage('mb-1', { threads: true });
      expect(result.list).toEqual([{ id: 'e1', threadId: 't1' }]);
      expect(result.threads).toEqual([]);

      mockRequest.mockResolvedValueOnce({
        methodResponses: [
          ['error', { type: 'unsupportedSort' }, '0'],
          ['error', { type: 'invalidResultReference' }, '1'],
          ['error', { type: 'invalidResultReference' }, '2'],
        ],
      });
      await expect(queryEmailPage('mb-1', { threads: true })).rejects.toMatchObject({ type: 'unsupportedSort' });
    });

    it('caps the page at the server\'s maxObjectsInGet', async () => {
      (jmapClient.getMaxObjectsInGet as ReturnType<typeof vi.fn>).mockReturnValueOnce(100);
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['Email/query', { ids: [], total: 0 }, '0'],
          ['Email/get', { list: [], state: 's-1' }, '1'],
        ],
      });

      await queryEmailPage('mb-1', { limit: 250 });

      expect(mockRequest.mock.calls[0][0][0][1].limit).toBe(100);
    });
  });

  describe('getEmails', () => {
    it('should fetch emails by id with list properties', async () => {
      const emails = [{ id: 'e1', subject: 'Test' }];
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/get', { list: emails }, '0']],
      });

      const result = await getEmails(['e1']);

      expect(result).toEqual(emails);
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].ids).toEqual(['e1']);
      expect(call[1].properties).toContain('subject');
      expect(call[1].properties).toContain('preview');
      expect(call[1].properties).not.toContain('bodyStructure');
    });
  });

  describe('getFullEmail', () => {
    it('should fetch full email with body values', async () => {
      const email = { id: 'e1', subject: 'Test', htmlBody: [{ partId: 'html' }] };
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/get', { list: [email] }, '0']],
      });

      const result = await getFullEmail('e1');

      expect(result).toEqual(email);
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].fetchHTMLBodyValues).toBe(true);
      expect(call[1].fetchTextBodyValues).toBe(true);
      expect(call[1].properties).toContain('bodyStructure');
    });
  });

  describe('getThread', () => {
    it('should fetch thread by id', async () => {
      const thread = { id: 't1', emailIds: ['e1', 'e2'] };
      mockRequest.mockResolvedValue({
        methodResponses: [['Thread/get', { list: [thread] }, '0']],
      });

      const result = await getThread('t1');
      expect(result).toEqual(thread);
    });
  });

  describe('keyword patches', () => {
    // A whole `keywords` map on update replaces it and erased stars and tags
    // the local copy didn't have; only per-keyword pointers may go out.
    it('patches only the named keywords, clearing with null', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['Email/set', { updated: { e1: null, e2: null } }, '0']] });

      await patchKeywordsForEmails(['e1', 'e2'], { $seen: true, $flagged: false, '$label:work/clients': null }, 'grp-1');

      expect(mockRequest).toHaveBeenCalledTimes(1);
      expect(mockRequest.mock.calls[0][0]).toEqual([['Email/set', {
        accountId: 'grp-1',
        update: {
          e1: { 'keywords/$seen': true, 'keywords/$flagged': null, 'keywords/$label:work~1clients': null },
          e2: { 'keywords/$seen': true, 'keywords/$flagged': null, 'keywords/$label:work~1clients': null },
        },
      }, '0']]);
    });

    it('sends the rest of a long selection only while the same login is served', async () => {
      const served = jmapClient as unknown as Record<string, unknown>;
      Object.assign(served, { isConnected: true, username: 'me', serverUrl: 'https://a.example.com' });
      (jmapClient.getMaxObjectsInSet as ReturnType<typeof vi.fn>).mockReturnValueOnce(1);
      mockRequest.mockImplementationOnce(async () => {
        served.serverUrl = 'https://b.example.com';
        return { methodResponses: [['Email/set', { updated: { e1: null } }, '0']] };
      });
      try {
        await expect(patchKeywordsForEmails(['e1', 'e2'], { $seen: true })).rejects.toMatchObject({ name: 'LoginMovedError' });
        expect(mockRequest).toHaveBeenCalledTimes(1);
      } finally {
        for (const key of ['isConnected', 'username', 'serverUrl']) delete served[key];
      }
    });

    it('applies a separate patch to each message in one Email/set', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['Email/set', { updated: { e1: null, e2: null } }, '0']] });

      await patchKeywordsPerEmail([
        { id: 'e1', patch: { $junk: null, $notjunk: true } },
        { id: 'e2', patch: { $junk: null, $notjunk: null } },
      ]);

      expect(mockRequest).toHaveBeenCalledTimes(1);
      expect(mockRequest.mock.calls[0][0]).toEqual([['Email/set', {
        accountId: 'acc-1',
        update: {
          e1: { 'keywords/$junk': null, 'keywords/$notjunk': true },
          e2: { 'keywords/$junk': null, 'keywords/$notjunk': null },
        },
      }, '0']]);
    });
  });

  describe('moveEmail', () => {
    it('should move email between mailboxes using path patches', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['Email/set', { updated: {} }, '0']] });

      await moveEmail('e1', 'inbox', 'archive');

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].update.e1).toEqual({
        'mailboxIds/inbox': null,
        'mailboxIds/archive': true,
      });
    });
  });

  describe('deleteEmail', () => {
    it('should move to trash if not already in trash', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['Email/set', { updated: {} }, '0']] });

      await deleteEmail('e1', 'trash', 'inbox');

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].update.e1).toEqual({
        'mailboxIds/inbox': null,
        'mailboxIds/trash': true,
      });
    });

    it('should permanently destroy if already in trash', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['Email/set', { destroyed: ['e1'] }, '0']] });

      await deleteEmail('e1', 'trash', 'trash');

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].destroy).toEqual(['e1']);
    });
  });

  describe('work on a whole folder', () => {
    type Call = [string, Record<string, any>, string];
    const client = jmapClient as unknown as { username: string };
    const mockMaxInSet = jmapClient.getMaxObjectsInSet as ReturnType<typeof vi.fn>;
    let folder: string[];
    let sent: Call[];

    // Two messages a batch; `after` runs once the server has answered a request.
    const serve = (after: () => void = () => undefined) => {
      mockRequest.mockImplementation(async (calls: Call[]) => {
        sent.push(...calls);
        let ids: string[] = [];
        const methodResponses = calls.map(([name, args, id]) => {
          if (name === 'Email/query') {
            ids = folder.slice(0, args.limit);
            return [name, { ids }, id];
          }
          const done = args.update ? Object.keys(args.update) : ids;
          folder = folder.filter((m) => !done.includes(m));
          return [name, args.update ? { updated: Object.fromEntries(done.map((m) => [m, null])) } : { destroyed: done }, id];
        });
        after();
        return { methodResponses };
      });
    };

    beforeEach(() => {
      folder = ['m1', 'm2', 'm3', 'm4', 'm5'];
      sent = [];
      client.username = 'me@example.com';
      mockMaxInSet.mockReturnValue(2);
    });
    afterEach(() => {
      client.username = 'me@example.com';
      mockMaxInSet.mockReturnValue(500);
    });

    it('goes on batch by batch while the login stays', async () => {
      serve();
      await expect(emptyMailbox('trash')).resolves.toBe(5);
      expect(folder).toEqual([]);
    });

    it('names the refusal once the rest of the folder is gone', async () => {
      const refuseM1 = (gone: 'destroyed' | 'updated') => mockRequest.mockImplementation(async (calls: Call[]) => ({
        methodResponses: calls.map(([name, args, id]) => {
          const page = folder.slice(0, 2);
          if (name === 'Email/query') return [name, { ids: page }, id];
          const done = (args.update ? Object.keys(args.update) : page).filter((m) => m !== 'm1');
          folder = folder.filter((m) => !done.includes(m));
          return gone === 'destroyed'
            ? [name, { destroyed: done, notDestroyed: { m1: { type: 'forbidden' } } }, id]
            : [name, { updated: Object.fromEntries(done.map((m) => [m, null])), notUpdated: { m1: { type: 'forbidden' } } }, id];
        }),
      }));
      refuseM1('destroyed');
      await expect(emptyMailbox('trash')).rejects.toMatchObject({ type: 'forbidden' });
      expect(folder).toEqual(['m1']);
      folder = ['m1', 'm2', 'm3'];
      refuseM1('updated');
      await expect(moveMailboxEmailsToTrash('box', 'trash')).rejects.toMatchObject({ type: 'forbidden' });
      expect(folder).toEqual(['m1']);
    });

    it('stops emptying once another login is active', async () => {
      serve(() => { client.username = 'other@example.com'; });
      await expect(emptyMailbox('trash')).rejects.toMatchObject({ name: 'LoginSwitchedError' });
      expect(folder).toEqual(['m3', 'm4', 'm5']);
    });

    it('moves nothing to the trash of another login', async () => {
      serve(() => { client.username = 'other@example.com'; });
      await expect(moveMailboxEmailsToTrash('box', 'trash')).rejects.toMatchObject({ name: 'LoginSwitchedError' });
      expect(sent.map(([name]) => name)).toEqual(['Email/query']);
    });

    it('marks no further folder as read in another login', async () => {
      folder = ['m1'];
      serve(() => { if (sent.length === 2) client.username = 'other@example.com'; });
      await expect(markMailboxesAsRead([{ id: 'a' }, { id: 'b' }])).rejects.toMatchObject({ name: 'LoginSwitchedError' });
      expect(sent).toHaveLength(2);
    });
  });

  describe('archiving into year and month folders', () => {
    type Call = [string, Record<string, any>, string];
    const message = { id: 'm1', receivedAt: '2026-05-15T12:00:00Z' };
    const taken = { type: 'invalidProperties', description: 'A mailbox with this name already exists.' };
    let folders: Array<{ id: string; name: string; parentId: string | null }>;
    let filed: Record<string, string>;

    // Refuses a second folder of the same name, and a message for a folder that wasn't made.
    beforeEach(() => {
      folders = [{ id: 'arc', name: 'Archive', parentId: null }];
      filed = {};
      mockRequest.mockImplementation(async (calls: Call[]) => {
        const made: Record<string, string> = {};
        const real = (id: string) => (id.startsWith('#') ? made[id.slice(1)] : id);
        return {
          methodResponses: calls.map(([name, args, id]) => {
            if (name === 'Mailbox/get') return [name, { list: folders, state: 's' }, id];
            if (name === 'Mailbox/set') {
              const out = { created: {} as Record<string, unknown>, notCreated: {} as Record<string, unknown> };
              for (const [cid, props] of Object.entries(args.create as Record<string, any>)) {
                const parentId = real(props.parentId);
                if (!parentId || folders.some((f) => f.name === props.name && f.parentId === parentId)) {
                  out.notCreated[cid] = taken;
                  continue;
                }
                made[cid] = `f-${props.name}`;
                folders.push({ id: made[cid], name: props.name, parentId });
                out.created[cid] = { id: made[cid] };
              }
              return [name, out, id];
            }
            const notUpdated: Record<string, unknown> = {};
            for (const [mail, patch] of Object.entries(args.update as Record<string, any>)) {
              const to = real(Object.keys(patch.mailboxIds)[0]);
              if (to) filed[mail] = to;
              else notUpdated[mail] = { type: 'invalidProperties' };
            }
            return [name, { notUpdated }, id];
          }),
        };
      });
    });

    it('uses the folders the archive before made, though the list at hand lacks them', async () => {
      const listed = folders.map((f) => ({ ...f })) as any[];
      await archiveEmails([message], 'arc', 'month', listed);
      await archiveEmails([{ ...message, id: 'm2' }], 'arc', 'month', listed);
      expect(filed).toEqual({ m1: 'f-05', m2: 'f-05' });
      expect(folders).toHaveLength(3);
    });

    it('still fails when the server refuses a folder that is not there', async () => {
      const answer = mockRequest.getMockImplementation() as (calls: Call[]) => Promise<unknown>;
      mockRequest.mockImplementation(async (calls: Call[]) => (calls[0][0] === 'Mailbox/set'
        ? { methodResponses: [['Mailbox/set', { notCreated: { 'year-2026': { type: 'forbidden' } } }, '0'], ['Email/set', {}, '1']] }
        : answer(calls)));
      await expect(archiveEmails([message], 'arc', 'year', folders as any[])).rejects.toThrow('forbidden');
      expect(filed).toEqual({});
    });
  });

  describe('searchEmails', () => {
    // Stalwart 1.0 reads a value ending in `*` as one prefix over the whole
    // string, so the text goes out as typed (P1-7).
    it('should search with the text as typed', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/query', { ids: ['e1'] }, '0']],
      });

      const result = await searchEmails('test query');

      expect(result).toEqual(['e1']);
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toEqual({ text: 'test query' });
    });

    it('should include mailbox filter if specified', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/query', { ids: [] }, '0']],
      });

      await searchEmails('query', 'mb-1');

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toEqual({ inMailbox: 'mb-1', text: 'query' });
    });

    it('ANDs quoted phrases with the folder without mixing operator and property keys', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['Email/query', { ids: [] }, '0']],
      });

      await searchEmails('"annual report" 2024', 'mb-1');

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toEqual({
        operator: 'AND',
        conditions: [
          { inMailbox: 'mb-1' },
          { operator: 'AND', conditions: [{ text: '"annual report"' }, { text: '2024' }] },
        ],
      });
    });
  });

  describe('sendEmail', () => {
    it('should create email and submission in one request', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['Email/set', { created: { draft: { id: 'e-new' } } }, '0'],
          ['EmailSubmission/set', { created: { 'sub-1': { id: 's-1' } } }, '1'],
        ],
      });

      await sendEmail(
        {
          from: [{ email: 'me@example.com' }],
          to: [{ email: 'you@example.com' }],
          subject: 'Hello',
          textBody: 'Hi there',
        },
        'identity-1',
        'sent-mb',
      );

      expect(mockRequest).toHaveBeenCalledTimes(1);
      const calls = mockRequest.mock.calls[0][0];
      expect(calls).toHaveLength(3);
      expect(calls[0][0]).toBe('Email/set');
      expect(calls[1][0]).toBe('EmailSubmission/set');
      expect(calls[1][1].create['sub-1'].emailId).toBe('#draft');
      // The new submission's delivery status, named by its creation id.
      expect(calls[2]).toEqual(['EmailSubmission/get', { accountId: 'acc-1', ids: ['#sub-1'], properties: ['id', 'deliveryStatus'] }, '2']);
    });

    it('should use htmlBody when provided', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['Email/set', { created: { draft: { id: 'e-new' } } }, '0'],
          ['EmailSubmission/set', { created: { 'sub-1': { id: 's-1' } } }, '1'],
        ],
      });

      await sendEmail(
        {
          from: [{ email: 'me@example.com' }],
          to: [{ email: 'you@example.com' }],
          subject: 'Hello',
          htmlBody: '<p>Hi there</p>',
        },
        'identity-1',
        'sent-mb',
      );

      const emailCreate = mockRequest.mock.calls[0][0][0][1].create.draft;
      expect(emailCreate.htmlBody).toEqual([{ partId: 'html', type: 'text/html' }]);
      expect(emailCreate.bodyValues).toEqual({ html: { value: '<p>Hi there</p>' } });
    });

    it('should set reply headers when inReplyTo is provided', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [
          ['Email/set', { created: { draft: { id: 'e-new' } } }, '0'],
          ['EmailSubmission/set', { created: { 'sub-1': { id: 's-1' } } }, '1'],
        ],
      });

      await sendEmail(
        {
          from: [{ email: 'me@example.com' }],
          to: [{ email: 'you@example.com' }],
          subject: 'Re: Hello',
          textBody: 'replying',
          inReplyTo: ['<msg-1@example.com>'],
          references: ['<msg-0@example.com>', '<msg-1@example.com>'],
        },
        'identity-1',
        'sent-mb',
      );

      const emailCreate = mockRequest.mock.calls[0][0][0][1].create.draft;
      // RFC 8621 §4.1.2.3: JMAP arrays of bare msg-ids, brackets stripped.
      expect(emailCreate.inReplyTo).toEqual(['msg-1@example.com']);
      expect(emailCreate.references).toEqual(['msg-0@example.com', 'msg-1@example.com']);
      expect(emailCreate['header:In-Reply-To:asText']).toBeUndefined();
    });
  });
});
