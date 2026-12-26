import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeJmap, type FakeEmail } from './fake-jmap-server';

// A folder's rows don't carry their JMAP account: ids are only unique within
// one, so a row that stays on screen while a folder of another account loads
// would name another message there.

const server = vi.hoisted(() => ({ current: null as null | ReturnType<typeof import('./fake-jmap-server').createFakeJmap> }));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    isConnected: true,
    accountId: 'c',
    connectedAccountId: 'c',
    username: 'me@example.com',
    serverUrl: 'https://mail.example.com',
    // No hasKeyword sort option: the list sort stays plain receivedAt and no
    // polarity probe goes out.
    currentSession: {
      apiUrl: 'https://mail.example.com/jmap/',
      accounts: {
        c: { accountCapabilities: { 'urn:ietf:params:jmap:mail': { emailQuerySortOptions: ['receivedAt'] } } },
        team: { accountCapabilities: { 'urn:ietf:params:jmap:mail': { emailQuerySortOptions: ['receivedAt'] } } },
      },
    },
    getMaxObjectsInGet: () => 500,
    getMaxObjectsInSet: () => 500,
    getMaxCallsInRequest: () => 16,
    getSharedMailAccounts: () => [{ id: 'team', name: 'Team' }],
    request: vi.fn((calls) => server.current!.request(calls)),
  },
}));

vi.mock('../locale-store', () => ({
  t: (_key: string, fallback?: string) => fallback ?? _key,
  useLocaleStore: { getState: () => ({ locale: 'en', t: (_k: string, f?: string) => f ?? _k }) },
}));

// Online, nothing queued: run the store's online path, or each op's primitive.
vi.mock('../outbox-store', async () => {
  const api = await import('../../api/email');
  type Op = { kind: string; emailId: string; accountId?: string; patch?: never; mailboxIds?: never };
  const runOp = async (op: Op) => {
    if (op.kind === 'keywords') return api.patchKeywordsForEmails([op.emailId], op.patch!, op.accountId);
    if (op.kind === 'mailboxes') return api.setEmailMailboxes(op.emailId, op.mailboxIds!, op.accountId);
    if (op.kind === 'destroy') return api.destroyEmails([op.emailId], op.accountId);
  };
  const applyOrQueueBatch = async (ops: Op[], onlineRun?: () => Promise<void>) => {
    if (onlineRun) await onlineRun();
    else for (const op of ops) await runOp(op);
    return { queued: false };
  };
  return {
    applyOrQueueBatch,
    applyOrQueue: async (op: Op, onlineRun?: () => Promise<void>) => applyOrQueueBatch([op], onlineRun),
    useOutboxStore: { getState: () => ({ setAccount: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) }) },
  };
});

vi.mock('../settings-store', () => {
  const settings: Record<string, unknown> = {};
  return {
    useSettingsStore: {
      getState: () => ({
        ...settings,
        updateSetting: (key: string, value: unknown) => { settings[key] = value; },
      }),
    },
    __settings: settings,
  };
});

const cached = vi.hoisted(() => [] as import('../../api/types').Email[]);
vi.mock('../offline-cache-store', () => ({
  useOfflineCacheStore: {
    getState: () => ({
      hydrated: true,
      hydrate: vi.fn(),
      setAccount: vi.fn(async () => undefined),
      totalCount: () => cached.length,
      getEmailsInMailbox: vi.fn(async (_id: string, _limit: number, account?: string) => (account ? [] : [...cached])),
      has: () => false,
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
      patch: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    }),
  },
}));

import { generateAccountId } from '../../lib/account-utils';
import * as settingsModule from '../settings-store';
import { useEmailStore } from '../email-store';
import type { Email, Mailbox } from '../../api/types';

const settings = (settingsModule as unknown as { __settings: Record<string, unknown> }).__settings;

function mb(id: string, role: string | null, shared?: { raw: string }): Mailbox {
  return {
    id,
    name: role ?? id,
    role,
    totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0,
    myRights: {} as Mailbox['myRights'],
    ...(shared
      ? { originalId: shared.raw, accountId: 'team', accountName: 'Team', isShared: true }
      : { accountId: 'c', isShared: false }),
  };
}

function mail(id: string, folder: string, day: number, subject: string, extra: Partial<FakeEmail> = {}): Email {
  return {
    id,
    size: 1,
    hasAttachment: false,
    threadId: `t-${id}`,
    mailboxIds: { [folder]: true },
    keywords: {},
    receivedAt: `2026-09-${String(day).padStart(2, '0')}T10:00:00Z`,
    subject,
    ...extra,
  };
}

// Both accounts use the same ids on purpose.
const N = [1, 2, 3, 4, 5];
const MAILBOXES: Mailbox[] = [
  mb('a', 'inbox'), mb('b', 'trash'), mb('d', 'junk'), mb('e', 'archive'), mb('f', null),
  mb('team:a', 'inbox', { raw: 'a' }), mb('team:b', 'trash', { raw: 'b' }), mb('team:d', 'junk', { raw: 'd' }),
  mb('team:e', 'archive', { raw: 'e' }), mb('team:f', null, { raw: 'f' }),
];
const OWN = { inbox: 'a', trash: 'b', other: 'f' };
const TEAM = { inbox: 'team:a', trash: 'team:b', other: 'team:f' };

type Calls = Parameters<ReturnType<typeof createFakeJmap>['request']>[0];
let holds: Array<{ match: (c: Calls) => boolean; gate: Promise<void>; release: () => void }> = [];
/** Hold matching requests before the server handles them. */
function hold(match: (c: Calls) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const entry = { match, gate, release };
  holds.push(entry);
  return () => { holds = holds.filter((h) => h !== entry); release(); };
}
const uses = (method: string, account: string) => (calls: Calls) =>
  calls.some(([name, args]) => name === method && (args as { accountId?: string }).accountId === account);

const store = () => useEmailStore.getState();
const subjects = () => store().emails.map((e) => e.subject);
const trashed = (account: string) =>
  server.current!.accounts[account].filter((e) => !e.mailboxIds.a).map((e) => e.subject);
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(async () => {
  holds = [];
  cached.length = 0;
  const fake = createFakeJmap({
    c: N.map((n) => mail(`m${n}`, 'a', 20 - n, `own ${n}`)),
    team: N.map((n) => mail(`m${n}`, 'a', 20 - n, `team ${n}`)),
  });
  const request = fake.request;
  server.current = {
    ...fake,
    get accounts() { return fake.accounts; },
    request: async (calls: Calls) => {
      await Promise.all(holds.filter((h) => h.match(calls)).map((h) => h.gate));
      return request(calls);
    },
  } as typeof fake;
  for (const key of Object.keys(settings)) delete settings[key];
  Object.assign(settings, {
    emailsPerPage: 25, mailSortAscending: false, disableThreading: false, deleteAction: 'trash',
    permanentlyDeleteJunk: false, archiveMode: 'single', messageListOrder: [], messageListOrderScope: 'inbox',
  });
  store().reset();
  useEmailStore.setState({
    activeAccountId: generateAccountId('me@example.com', 'https://mail.example.com'),
    mailboxes: MAILBOXES, currentMailboxId: null, pendingUndo: null,
  });
});

// List loads wait for each other, also across tests.
afterEach(async () => {
  for (const h of holds) h.release();
  holds = [];
  await settle();
});

const UNREAD = { isUnread: true };
const folderOf = (account: string, id: string) =>
  Object.keys(server.current!.accounts[account].find((e) => e.id === id)!.mailboxIds);
const DIRECTIONS = [
  ['own to shared', OWN, TEAM, 'team', 'own', 'team'],
  ['shared to own', TEAM, OWN, 'c', 'team', 'own'],
] as const;

describe('rows of another account while a filtered folder loads', () => {
  it.each(DIRECTIONS)('%s: leaves none on screen, so nothing can hit the same id there', async (_n, first, second, acct, before, after) => {
    await store().selectMailbox(first.inbox);
    store().setFilters(UNREAD);
    await settle();
    expect(subjects()).toEqual(N.map((n) => `${before} ${n}`));
    const release = hold(uses('Email/query', acct));
    const opening = store().selectMailbox(second.inbox);
    await settle();
    expect(subjects()).toEqual([]);
    await store().deleteEmailsBatch(['m5'], second.trash, second.inbox);
    expect(folderOf(acct, 'm5')).toEqual(['a']);
    release();
    await opening;
    expect(subjects()).toEqual(N.map((n) => `${after} ${n}`));
  });

  it('leaves none either when the folder can\'t be loaded', async () => {
    await store().selectMailbox(OWN.inbox);
    store().setFilters(UNREAD);
    await settle();
    const request = server.current!.request;
    server.current!.request = async (calls: Calls) => {
      if (uses('Email/query', 'team')(calls)) throw new Error('unavailable');
      return request(calls);
    };
    await store().selectMailbox(TEAM.inbox);
    expect(subjects()).toEqual([]);
  });

  it('shows no cached mail of the open folder when the folder a filter lists can\'t be loaded', async () => {
    cached.push(mail('m5', 'a', 1, 'cached own 5'));
    await store().selectMailbox(TEAM.inbox);
    store().setFilters({ folder: TEAM.other });
    await settle();
    expect(subjects()).toEqual([]);
    const request = server.current!.request;
    server.current!.request = async (calls: Calls) => {
      if (calls.some(([name]) => name === 'Email/query')) throw new Error('unavailable');
      return request(calls);
    };
    await store().selectMailbox(OWN.inbox);
    expect(subjects()).toEqual([]);
    expect(store().error).toBe('unavailable');
  });

  it('drops them when a filter picks a folder of another account, and when it is taken off', async () => {
    await store().selectMailbox(OWN.inbox);
    useEmailStore.setState({ mailboxSnapshots: {} });
    const releaseTeam = hold(uses('Email/query', 'team'));
    store().setFilters({ folder: TEAM.inbox });
    expect(subjects()).toEqual([]);
    releaseTeam();
    await settle();
    expect(subjects()).toEqual(N.map((n) => `team ${n}`));
    hold(uses('Email/query', 'c'));
    useEmailStore.setState({ mailboxSnapshots: {} });
    store().clearSearchAndFilters();
    expect(subjects()).toEqual([]);
  });

  it('keeps the results within one account, and those that carry their account', async () => {
    await store().selectMailbox(OWN.inbox);
    store().setFilters(UNREAD);
    await settle();
    hold(uses('Email/query', 'c'));
    void store().selectMailbox(OWN.other);
    await settle();
    expect(subjects()).toEqual(N.map((n) => `own ${n}`));

    useEmailStore.setState({
      currentMailboxId: OWN.inbox,
      emails: [{ ...mail('m1', 'a', 1, 'hit'), jmapAccountId: 'team' }],
    });
    void store().selectMailbox(TEAM.inbox);
    await settle();
    expect(subjects()).toEqual(['hit']);
  });
});

describe('a shared folder whose share is withdrawn while it is open', () => {
  it.each([
    ['archive', () => store().archiveEmail('m5')],
    ['archive several', () => store().archiveEmailsBatch(['m5', 'm4'])],
    ['spam', () => store().markSpam(['m5'])],
    ['star', () => store().toggleStar('m5', true)],
    ['delete', () => store().deleteEmail('m5', OWN.trash, TEAM.inbox)],
  ] as Array<[string, () => Promise<void>]>)('%s leaves the own message with the same id alone', async (_name, act) => {
    await store().selectMailbox(TEAM.inbox);
    useEmailStore.setState({ mailboxes: MAILBOXES.filter((m) => !m.isShared) });
    const made = vi.spyOn(server.current!, 'request');
    await act().catch(() => undefined);
    expect(made.mock.calls.flatMap(([calls]) => calls).filter(([name]) => name === 'Mailbox/set')).toEqual([]);
    for (const n of N) {
      expect(folderOf('c', `m${n}`)).toEqual(['a']);
      expect(server.current!.accounts.c.find((e) => e.id === `m${n}`)!.keywords).toEqual({});
    }
  });
});

describe('a delete in a filtered folder of another account that waits for an undo', () => {
  it('takes the message it was made on once the filter is gone', async () => {
    await store().selectMailbox(OWN.inbox);
    store().setFilters({ folder: TEAM.inbox });
    await settle();
    expect(subjects()).toEqual(N.map((n) => `team ${n}`));
    await store().deleteEmailsBatch(['m1'], TEAM.trash, OWN.inbox);
    const release = hold(uses('Email/set', 'team'));
    const undoing = store().undoLast();
    await settle();
    const deleting = store().deleteEmailsBatch(['m5'], TEAM.trash, OWN.inbox);
    store().clearSearchAndFilters();
    await settle();
    release();
    await Promise.all([undoing, deleting]);
    expect(folderOf('team', 'm5')).toEqual(['b']);
    expect(folderOf('team', 'm1')).toEqual(['a']);
    for (const n of N) expect(folderOf('c', `m${n}`)).toEqual(['a']);
  });
});
