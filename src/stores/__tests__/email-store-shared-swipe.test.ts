import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeJmap, type FakeEmail } from './fake-jmap-server';

// #265: message, thread and folder ids are only unique within one JMAP
// account. An action still under way while the user goes from a shared inbox
// to their own (or back) must stay with the message it was made on, and must
// not take the row with the same id out of the other list.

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

vi.mock('../offline-cache-store', () => ({
  useOfflineCacheStore: {
    getState: () => ({
      hydrated: true,
      hydrate: vi.fn(),
      setAccount: vi.fn(async () => undefined),
      totalCount: () => 0,
      getEmailsInMailbox: vi.fn(async () => []),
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
import { expandThreadSelection, rowKeyOf } from '../../lib/thread-utils';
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
let holds: Array<{ match: (c: Calls) => boolean; gate: Promise<void> }> = [];
/** Hold matching requests before the server handles them. */
function hold(match: (c: Calls) => boolean) {
  let release!: () => void;
  const entry = { match, gate: new Promise<void>((r) => { release = r; }) };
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

/** What the list screen does for a delete swipe on the row at `index`. */
function swipeDelete(index: number, folder: typeof OWN): Promise<void> {
  const keys = expandThreadSelection([rowKeyOf(store().emails[index])], store().emails, false);
  return keys.length === 1
    ? store().deleteEmail(keys[0], folder.trash, folder.inbox)
    : store().deleteEmailsBatch(keys, folder.trash, folder.inbox);
}

beforeEach(async () => {
  holds = [];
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

describe('mail actions around a switch between own and shared folders (#265)', () => {
  it('deletes the swiped own message once both folders have loaded', async () => {
    await store().selectMailbox(TEAM.inbox);
    expect(subjects()).toEqual(N.map((n) => `team ${n}`));
    await store().selectMailbox(OWN.inbox);
    expect(subjects()).toEqual(N.map((n) => `own ${n}`));
    await swipeDelete(4, OWN);
    expect(trashed('c')).toEqual(['own 5']);
    expect(trashed('team')).toEqual([]);
    expect(subjects()).toEqual(['own 1', 'own 2', 'own 3', 'own 4']);
  });

  it('deletes the swiped own message while the own inbox is still reloading', async () => {
    await store().selectMailbox(OWN.inbox);
    await store().selectMailbox(TEAM.inbox);
    const release = hold(uses('Email/query', 'c'));
    const back = store().selectMailbox(OWN.inbox);
    await settle();
    expect(subjects()).toEqual(N.map((n) => `own ${n}`));
    await swipeDelete(4, OWN);
    release();
    await back;
    expect(trashed('c')).toEqual(['own 5']);
    expect(trashed('team')).toEqual([]);
  });

  it('never lists the shared rows when their load lands after going back', async () => {
    await store().selectMailbox(OWN.inbox);
    const release = hold(uses('Email/query', 'team'));
    const away = store().selectMailbox(TEAM.inbox);
    await settle();
    const back = store().selectMailbox(OWN.inbox);
    release();
    await Promise.all([away, back]);
    await settle();
    expect(subjects()).toEqual(N.map((n) => `own ${n}`));
    await swipeDelete(4, OWN);
    expect(trashed('c')).toEqual(['own 5']);
    expect(trashed('team')).toEqual([]);
  });

  it('keeps the own row when a delete from the shared inbox finishes after the switch', async () => {
    await store().selectMailbox(OWN.inbox);
    await store().selectMailbox(TEAM.inbox);
    const release = hold(uses('Email/set', 'team'));
    const deleting = swipeDelete(4, TEAM);
    await settle();
    await store().selectMailbox(OWN.inbox);
    release();
    await deleting;
    expect(trashed('team')).toEqual(['team 5']);
    expect(trashed('c')).toEqual([]);
    expect(subjects()).toEqual(N.map((n) => `own ${n}`));
  });

  // [action, run it on `keys`, the folder the messages end up in]
  const ACTIONS: Array<[string, (keys: string[], folder: typeof OWN) => Promise<void>, string]> = [
    ['deleteEmail', (k, f) => store().deleteEmail(k[0], f.trash, f.inbox), 'b'],
    ['deleteEmailsBatch', (k, f) => store().deleteEmailsBatch(k, f.trash, f.inbox), 'b'],
    ['archiveEmail', (k) => store().archiveEmail(k[0]), 'e'],
    ['archiveEmailsBatch', (k) => store().archiveEmailsBatch(k), 'e'],
    ['moveToMailbox', (k, f) => store().moveToMailbox(k[0], f.inbox, f.other), 'f'],
    ['moveEmailsToMailbox', (k, f) => store().moveEmailsToMailbox(k, f.other), 'f'],
    ['markSpam', (k) => store().markSpam(k), 'd'],
  ];
  const DIRECTIONS = [
    ['own to shared', OWN, TEAM, 'c', 'team', 'own', 'team'],
    ['shared to own', TEAM, OWN, 'team', 'c', 'team', 'own'],
  ] as const;
  const CASES = ACTIONS.flatMap(([name, run, dest]) =>
    DIRECTIONS.map(([dir, ...d]) => [`${name}, ${dir}`, run, dest, ...d] as const));
  const folderOf = (account: string, id: string) =>
    Object.keys(server.current!.accounts[account].find((e) => e.id === id)!.mailboxIds);

  it.each(CASES)('%s: finishing after the folder switch leaves the other list alone', async (_n, run, dest, first, second, acct, other, _own, shown) => {
    await store().selectMailbox(first.inbox);
    const release = hold(uses('Email/set', acct));
    const acting = run(['m5'], first);
    await settle();
    await store().selectMailbox(second.inbox);
    release();
    await acting;
    expect(folderOf(acct, 'm5')).toEqual([dest]);
    expect(folderOf(other, 'm5')).toEqual(['a']);
    expect(subjects()).toEqual(N.map((n) => `${shown} ${n}`));
  });

  it.each(CASES)('%s: waiting for an undo, it still takes the message it was made on', async (_n, run, dest, first, second, acct, other, _own, shown) => {
    await store().selectMailbox(first.inbox);
    await swipeDelete(0, first);
    const release = hold(uses('Email/set', acct));
    const undoing = store().undoLast();
    await settle();
    const acting = run(['m5'], first);
    await store().selectMailbox(second.inbox);
    release();
    await Promise.all([undoing, acting]);
    expect(folderOf(acct, 'm5')).toEqual([dest]);
    expect(folderOf(acct, 'm1')).toEqual(['a']);
    for (const n of N) expect(folderOf(other, `m${n}`)).toEqual(['a']);
    expect(subjects()).toEqual(N.map((n) => `${shown} ${n}`));
  });

  it.each(DIRECTIONS)('unmarkSpam, %s: waiting for an undo, it still takes the message it was made on', async (_n, first, second, acct, other) => {
    for (const account of ['c', 'team']) {
      for (const e of server.current!.accounts[account]) if (e.id !== 'm1') e.mailboxIds = { d: true };
    }
    const junk = (f: { inbox: string }) => (f.inbox === OWN.inbox ? 'd' : 'team:d');
    await store().selectMailbox(junk(first));
    await store().unmarkSpam(['m2']);
    const release = hold(uses('Email/set', acct));
    const undoing = store().undoLast();
    await settle();
    const acting = store().unmarkSpam(['m5']);
    await store().selectMailbox(junk(second));
    release();
    await Promise.all([undoing, acting]);
    expect(folderOf(acct, 'm5')).toEqual(['a']);
    expect(folderOf(acct, 'm2')).toEqual(['d']);
    expect(folderOf(other, 'm5')).toEqual(['d']);
    expect(store().emails.map((e) => e.id)).toEqual(['m2', 'm3', 'm4', 'm5']);
  });
});
