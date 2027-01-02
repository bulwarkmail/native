import { describe, it, expect, vi, beforeEach } from 'vitest';

const { client, detached, mailStore, calendarStore } = vi.hoisted(() => ({
  // Another login: its session, and how its server answers a call.
  detached: {
    session: null as unknown,
    answer: (_call: [string, Record<string, any>, string]): unknown => undefined,
  },
  mailStore: { emails: [] as unknown[], mailboxes: [] as unknown[] },
  calendarStore: { events: [] as unknown[], calendars: [] as unknown[] },
  client: {
    isConnected: true,
    username: 'me@example.org',
    serverUrl: 'https://mail.example.org',
    accountId: 'own',
    currentSession: null as unknown,
    request: vi.fn(),
    getStoredCredentials: vi.fn(),
  },
}));
vi.mock('../jmap-client', () => ({
  jmapClient: client,
  rewriteSessionUrl: (url: string) => url,
  extractOrigin: () => null,
}));

vi.mock('../unified-inbox', () => ({
  detachedRequestSlots: () => ({ run: (send: () => Promise<unknown>) => send() }),
  fetchDetachedSession: async () => detached.session,
  fetchWithDeadline: async (_url: string, init: { body: string }) => ({
    json: async () => ({ methodResponses: JSON.parse(init.body).methodCalls.map(detached.answer) }),
  }),
}));

vi.mock('../../stores/auth-store', () => ({ useAuthStore: { getState: () => ({ activeAccountId: null }) } }));
vi.mock('../../stores/account-store', () => ({ useAccountStore: { getState: () => ({ accounts: [] }) } }));
vi.mock('../../stores/email-store', () => ({ useEmailStore: { getState: () => mailStore } }));
vi.mock('../../stores/contacts-store', () => ({ useContactsStore: { getState: () => ({ contacts: [], addressBooks: [] }) } }));
vi.mock('../../stores/calendar-store', () => ({ useCalendarStore: { getState: () => calendarStore } }));

import { accountsFor, mailProvider, contactsProvider, calendarProvider, filesProvider, resetGlobalSearchCache } from '../global-search';
import { parseSearchQuery } from '../../lib/global-search/query-parser';
import type { CalendarHit } from '../../lib/global-search/types';
import { generateAccountId } from '../../lib/account-utils';
import { useSettingsStore } from '../../stores/settings-store';
import type { JMAPSession } from '../types';

const MAIL = 'urn:ietf:params:jmap:mail';
const CONTACTS = 'urn:ietf:params:jmap:contacts';

const session = {
  capabilities: { 'urn:ietf:params:jmap:core': {}, [MAIL]: {}, [CONTACTS]: {} },
  primaryAccounts: { [MAIL]: 'own', [CONTACTS]: 'own' },
  accounts: {
    own: { name: 'me@example.org', isPersonal: true, accountCapabilities: { [MAIL]: {}, [CONTACTS]: {} } },
    team: { name: 'Support', isPersonal: false, accountCapabilities: { [MAIL]: {} } },
  },
} as unknown as JMAPSession;

const live = {
  localAccountId: generateAccountId('me@example.org', 'https://mail.example.org'),
  label: 'Me', email: 'me@example.org', active: true,
};

beforeEach(() => {
  resetGlobalSearchCache();
  client.request.mockReset();
  client.currentSession = session;
});

describe('the JMAP accounts a login searches', () => {
  it('lists the own account first, then the shared ones that hold the kind', () => {
    expect(accountsFor(session, MAIL).map((a) => [a.id, a.primary])).toEqual([['own', true], ['team', false]]);
    expect(accountsFor(session, CONTACTS).map((a) => a.id)).toEqual(['own']);
  });
});

describe('mail search of the signed-in login', () => {
  it('searches every folder but Trash and Junk of each account, with snippets, in one request per account', async () => {
    client.request.mockImplementation(async (calls: unknown[][]) => {
      const [method, args] = calls[0] as [string, { accountId: string }];
      if (method === 'Mailbox/get') {
        return { methodResponses: [['Mailbox/get', { list: [{ id: `${args.accountId}-in`, role: 'inbox', name: 'Inbox' }, { id: `${args.accountId}-tr`, role: 'trash', name: 'Trash' }] }, '0']] };
      }
      return {
        methodResponses: [
          ['Email/query', { ids: [`${args.accountId}-m1`] }, 'q'],
          ['Email/get', { list: [{ id: `${args.accountId}-m1`, threadId: 't', subject: 'Invoice', mailboxIds: { [`${args.accountId}-in`]: true } }] }, 'g'],
          ['SearchSnippet/get', { list: [{ emailId: `${args.accountId}-m1`, subject: '<mark>Invoice</mark>', preview: null }] }, 's'],
        ],
      };
    });
    const { hits } = await mailProvider.remote(parseSearchQuery('invoice'), live, { limit: 10, signal: new AbortController().signal });

    const query = client.request.mock.calls.find(([calls]) => calls[0][0] === 'Email/query')![0];
    expect(query[0][1].filter).toEqual({ operator: 'AND', conditions: [{ text: 'invoice' }, { inMailboxOtherThan: ['own-tr'] }] });
    expect(query.map((c: unknown[]) => c[0])).toEqual(['Email/query', 'Email/get', 'SearchSnippet/get']);
    expect(hits.map((h) => [h.id, h.jmapAccountId, h.shared, h.subtitle])).toEqual([
      ['own-m1', 'own', false, 'Inbox'],
      ['team-m1', 'team', true, 'Support · Inbox'],
    ]);
    expect(hits[0].kind === 'mail' && hits[0].snippet?.subject).toBe('<mark>Invoice</mark>');
  });
});

describe('a mail search of one folder (in:trash)', () => {
  it('lists loaded messages only when they lie in that folder of their own account', () => {
    const mail = (id: string, folder: string, jmapAccountId?: string) => ({ id, subject: 'Invoice', mailboxIds: { [folder]: true }, jmapAccountId });
    mailStore.mailboxes = [
      { id: 'a', role: 'inbox', name: 'Inbox' },
      { id: 'b', role: 'trash', name: 'Trash' },
      { id: 'team:a', originalId: 'a', role: 'trash', name: 'Trash', isShared: true, accountId: 'team' },
    ];
    mailStore.emails = [mail('in', 'a'), mail('trashed', 'b'), mail('team-trashed', 'a', 'team')];
    try {
      const found = (query: string) => mailProvider.local(parseSearchQuery(query), [live], 10).map((h) => h.id);
      expect(found('in:trash invoice')).toEqual(['trashed', 'team-trashed']);
      expect(found('invoice')).toEqual(['in', 'trashed', 'team-trashed']);
    } finally {
      mailStore.emails = [];
      mailStore.mailboxes = [];
    }
  });

  it('asks no account that has no such folder', async () => {
    client.request.mockResolvedValue({ methodResponses: [['Mailbox/get', { list: [{ id: 'in', role: 'inbox', name: 'Inbox' }] }, '0']] });
    const { hits } = await mailProvider.remote(parseSearchQuery('in:trash invoice'), live, { limit: 10, signal: new AbortController().signal });
    expect(hits).toEqual([]);
    expect(client.request.mock.calls.every(([calls]) => calls[0][0] === 'Mailbox/get')).toBe(true);
  });
});

describe('a search that goes on after the app went to another login', () => {
  const mailbox = (call: [string, Record<string, any>, string]) => ['Mailbox/get', { list: [{ id: 'in', role: 'inbox', name: 'Inbox' }] }, call[2]];
  const search = (call: [string, Record<string, any>, string]) => {
    const { accountId } = call[1];
    if (call[0] === 'Mailbox/get') return mailbox(call);
    if (call[0] === 'Email/query') return [call[0], { ids: [`${accountId}-m`] }, call[2]];
    if (call[0] === 'Email/get') return [call[0], { list: [{ id: `${accountId}-m`, threadId: 't', mailboxIds: { in: true } }] }, call[2]];
    return [call[0], { list: [] }, call[2]];
  };

  it.each([
    ['between two requests', false],
    ['while a request waits to go out', true],
  ])('asks the rest with its own sign-in: %s', async (_when, overtaken) => {
    client.getStoredCredentials.mockResolvedValue({ username: 'me@example.org', password: 'x', serverUrl: 'https://mail.example.org' });
    detached.session = { ...session, apiUrl: 'https://mail.example.org/jmap/' };
    const detachedAccounts: string[] = [];
    detached.answer = (call) => {
      detachedAccounts.push(call[1].accountId);
      return search(call);
    };
    client.request.mockImplementationOnce(async (calls: Array<[string, Record<string, any>, string]>) => {
      client.username = 'someone-else';
      if (overtaken) throw Object.assign(new Error('Another account was opened'), { name: 'SessionSupersededError' });
      return { methodResponses: calls.map(mailbox) };
    });
    try {
      const { hits } = await mailProvider.remote(parseSearchQuery('invoice'), live, { limit: 10, signal: new AbortController().signal });
      expect(hits.map((h) => [h.localAccountId, h.id])).toEqual([[live.localAccountId, 'own-m'], [live.localAccountId, 'team-m']]);
      expect(client.request).toHaveBeenCalledTimes(1);
      expect(new Set(detachedAccounts)).toEqual(new Set(['own', 'team']));
    } finally {
      client.username = 'me@example.org';
    }
  });
});

describe('contact search of the signed-in login', () => {
  it('asks ContactCard/query with the text and names the card by the id the contacts list uses', async () => {
    client.request.mockResolvedValue({
      methodResponses: [
        ['ContactCard/query', { ids: ['c1'] }, 'q'],
        ['ContactCard/get', { list: [{ id: 'c1', addressBookIds: { b1: true }, name: { full: 'Anna Berg' }, emails: { e: { address: 'anna@x.example' } } }] }, 'g'],
        ['AddressBook/get', { list: [{ id: 'b1', name: 'Personal' }] }, 'b'],
      ],
    });
    const { hits } = await contactsProvider.remote(parseSearchQuery('anna'), live, { limit: 10, signal: new AbortController().signal });
    expect(client.request.mock.calls[0][0][0]).toEqual(['ContactCard/query', { accountId: 'own', filter: { text: 'anna' }, limit: 11 }, 'q']);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ kind: 'contacts', id: 'c1', storeId: 'c1', subtitle: 'Personal · anna@x.example' });
  });
});

describe('file search of another login', () => {
  const FILES = 'urn:ietf:params:jmap:filenode';
  const other = { ...live, localAccountId: 'other@mail.example.net', label: 'Other', email: 'other@example.net', active: false };
  const names = async (query: string) => {
    const { hits } = await filesProvider.remote(parseSearchQuery(query), other, { limit: 10, signal: new AbortController().signal });
    return hits.map((h) => h.title);
  };

  beforeEach(() => {
    client.getStoredCredentials.mockResolvedValue({ username: 'other@example.net', password: 'x', serverUrl: 'https://mail.example.net' });
    detached.session = {
      apiUrl: 'https://mail.example.net/jmap/',
      capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet: 2, maxCallsInRequest: 1 }, [FILES]: {} },
      primaryAccounts: { [FILES]: 'o' },
      accounts: { o: { name: 'other@example.net', isPersonal: true, accountCapabilities: { [FILES]: {} } } },
    };
  });

  // 0.16 cuts a listing over maxObjectsInGet, 1.0 refuses it.
  it.each([['cut', false], ['refused', true]])('finds files past the server limit when the full listing is %s', async (_how, refuses) => {
    const nodes = [
      { id: 'n1', '@type': 'Directory', name: 'Docs', parentId: null },
      { id: 'n2', '@type': 'File', mediaType: 'text/plain', blobId: 'b2', name: 'notes.txt', parentId: 'n1' },
      { id: 'n3', '@type': 'SymLink', name: 'report link', parentId: null },
      { id: 'n4', '@type': 'File', mediaType: 'application/pdf', blobId: 'b4', name: 'late%20report.pdf', parentId: 'n1' },
    ];
    detached.answer = ([method, args, id]) => {
      if (method === 'FileNode/query') return [method, { ids: nodes.slice(args.position).map((n) => n.id), total: nodes.length }, id];
      if (args.ids === null && refuses) return ['error', { type: 'requestTooLarge' }, id];
      return [method, { list: args.ids ? nodes.filter((n) => args.ids.includes(n.id)) : nodes.slice(0, 2) }, id];
    };
    expect(await names('report')).toEqual(['late report.pdf']);
    expect(await names('late report')).toEqual(['late report.pdf']);
  });
});

// Stalwart 0.16 can keep listing an account in the session after the share
// that put it there is gone: every contacts and calendar call there answers
// forbidden ("You do not have access to account e").
describe('a shared account that refuses the search', () => {
  const CALENDARS = 'urn:ietf:params:jmap:calendars';
  const caps = { [MAIL]: {}, [CONTACTS]: {}, [CALENDARS]: {} };
  const withStale = {
    capabilities: { 'urn:ietf:params:jmap:core': {}, ...caps },
    primaryAccounts: { [MAIL]: 'own', [CONTACTS]: 'own', [CALENDARS]: 'own' },
    accounts: {
      own: { name: 'me@example.org', isPersonal: true, accountCapabilities: caps },
      gone: { name: 'other@example.org', isPersonal: false, accountCapabilities: caps },
    },
  } as unknown as JMAPSession;
  const refused = (accountId: string, ids: string[]) => ids.map((id) => ['error', { type: 'forbidden', description: `You do not have access to account ${accountId}` }, id]);
  const options = () => ({ limit: 10, signal: new AbortController().signal });

  beforeEach(() => {
    client.currentSession = withStale;
  });

  it('leaves it out of the contact search and still finds the own contacts', async () => {
    client.request.mockImplementation(async (calls: unknown[][]) => {
      const accountId = (calls[0][1] as { accountId: string }).accountId;
      if (accountId === 'gone') return { methodResponses: refused(accountId, ['q', 'g', 'b']) };
      return {
        methodResponses: [
          ['ContactCard/query', { ids: ['c1'] }, 'q'],
          ['ContactCard/get', { list: [{ id: 'c1', addressBookIds: { b1: true }, name: { full: 'Anna Berg' } }] }, 'g'],
          ['AddressBook/get', { list: [{ id: 'b1', name: 'Personal' }] }, 'b'],
        ],
      };
    });
    const { hits } = await contactsProvider.remote(parseSearchQuery('anna'), live, options());
    expect(hits.map((h) => [h.id, h.jmapAccountId])).toEqual([['c1', 'own']]);
  });

  it('leaves it out of the calendar search and still finds the own events', async () => {
    client.request.mockImplementation(async (calls: unknown[][]) => {
      const accountId = (calls[0][1] as { accountId: string }).accountId;
      if (accountId === 'gone') return { methodResponses: refused(accountId, ['q', 'g', 'c']) };
      return {
        methodResponses: [
          ['CalendarEvent/query', { ids: ['e1'] }, 'q'],
          ['CalendarEvent/get', { list: [{ id: 'e1', calendarIds: { k1: true }, title: 'Anna lunch', start: '2027-06-01T12:00:00' }] }, 'g'],
          ['Calendar/get', { list: [{ id: 'k1', name: 'Home' }] }, 'c'],
        ],
      };
    });
    const { hits } = await calendarProvider.remote(parseSearchQuery('anna'), live, options());
    expect(hits.map((h) => [h.id, h.jmapAccountId])).toEqual([['e1', 'own']]);
  });

  // Stalwart 1.4 gives `role` and `isOwner`; the mark on a guest came with an outside invitation.
  it('reads the people of an event from Stalwart 1.4', async () => {
    client.request.mockImplementation(async (calls: unknown[][]) => {
      const { accountId } = calls[0][1] as { accountId: string };
      if (accountId === 'gone') return { methodResponses: refused(accountId, ['q', 'g', 'c']) };
      const event: Record<string, unknown> = {
        id: 'e1', calendarIds: {}, title: 'Anna lunch', start: '2027-06-01T12:00:00', organizerCalendarAddress: 'mailto:anna@example.org',
        participants: {
          o: { calendarAddress: 'mailto:anna@example.org', isOwner: true },
          g: { calendarAddress: 'mailto:guest@example.org', role: 'optional', isOwner: true },
        },
      };
      const { properties } = calls[1][1] as { properties: string[] };
      const asked = Object.fromEntries(Object.entries(event).filter(([name]) => properties.includes(name)));
      return { methodResponses: [['CalendarEvent/query', { ids: ['e1'] }, 'q'], ['CalendarEvent/get', { list: [asked] }, 'g'], ['Calendar/get', { list: [] }, 'c']] };
    });
    const { hits } = await calendarProvider.remote(parseSearchQuery('anna'), live, options());
    const { participants } = (hits[0] as CalendarHit).event;
    expect([participants?.o.roles, participants?.g.roles]).toEqual([{ owner: true }, { optional: true }]);
  });

  it('dates an event by the day the calendar shows it on', async () => {
    useSettingsStore.setState({ calendarTimeZone: 'Europe/Berlin' });
    client.request.mockImplementation(async (calls: unknown[][]) => {
      const accountId = (calls[0][1] as { accountId: string }).accountId;
      if (accountId === 'gone') return { methodResponses: refused(accountId, ['q', 'g', 'c']) };
      return {
        methodResponses: [
          ['CalendarEvent/query', { ids: ['late', 'day'] }, 'q'],
          ['CalendarEvent/get', { list: [
            { id: 'late', calendarIds: {}, title: 'Anna call', start: '2027-06-01T23:00:00', timeZone: 'America/New_York' },
            { id: 'day', calendarIds: {}, title: 'Anna day off', start: '2027-06-01T00:00:00', showWithoutTime: true },
          ] }, 'g'],
          ['Calendar/get', { list: [] }, 'c'],
        ],
      };
    });
    const { hits } = await calendarProvider.remote(parseSearchQuery('anna'), live, options());
    expect(hits.map((h) => new Date(h.date!).getDate())).toEqual([2, 1]);
    useSettingsStore.setState({ calendarTimeZone: 'auto' });
  });

  it('still fails when the own account refuses', async () => {
    client.request.mockResolvedValue({ methodResponses: refused('own', ['q', 'g', 'b']) });
    await expect(contactsProvider.remote(parseSearchQuery('anna'), live, options())).rejects.toThrow('You do not have access to account own');
  });

  it('matches in-range local calendar events on date-only queries and skips undated ones', () => {
    calendarStore.calendars = [{ id: 'k1', name: 'Home' }];
    calendarStore.events = [
      { id: 'e-before', uid: 'u-before', calendarIds: { k1: true }, title: 'May sync', start: '2026-05-31T10:00:00' },
      { id: 'e-in', uid: 'u-in', calendarIds: { k1: true }, title: 'June sync', start: '2026-06-15T10:00:00' },
      { id: 'e-after', uid: 'u-after', calendarIds: { k1: true }, title: 'July sync', start: '2026-07-01T10:00:00' },
      { id: 'e-undated', uid: 'u-undated', calendarIds: { k1: true }, title: 'Undated', start: '' },
    ];
    try {
      const parsed = parseSearchQuery('in:events after:2026-06-01 before:2026-06-30');
      const hits = calendarProvider.local(parsed, [live], 10);
      expect(hits.map((h) => h.id)).toEqual(['e-in']);
      expect(calendarProvider.local(parseSearchQuery('in:events'), [live], 10)).toEqual([]);
    } finally {
      calendarStore.calendars = [];
      calendarStore.events = [];
    }
  });
});
