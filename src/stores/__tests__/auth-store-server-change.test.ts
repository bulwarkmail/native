import { describe, it, expect, vi, beforeEach } from 'vitest';

// Restoring the session after the server at the account's address was
// replaced (Stalwart 1.0 installed fresh where 0.16.23 ran): the states the
// app persisted from the old server must never reach the new one.

const { client } = vi.hoisted(() => {
  const accountCaps = (version: string): Record<string, unknown> => ({
    'urn:ietf:params:jmap:mail': {},
    'urn:stalwart:jmap': {},
    ...(version === '1.0' ? { 'urn:ietf:params:jmap:principals:owner': {}, 'urn:ietf:params:jmap:metadata': {} } : {}),
  });
  const session = (version: string) => ({
    apiUrl: 'https://mail.example.com/jmap/',
    downloadUrl: '',
    uploadUrl: '',
    eventSourceUrl: '',
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'f' },
    accounts: { f: { name: 'user', isPersonal: true, isReadOnly: false, accountCapabilities: accountCaps(version) } },
    capabilities: {
      'urn:ietf:params:jmap:core': {},
      'urn:ietf:params:jmap:mail': {},
      ...(version === '1.0' ? { 'urn:ietf:params:jmap:metadata': {} } : {}),
    },
    state: 'b3bed0bb',
  });
  return {
    client: {
      session,
      requests: [] as Array<Array<[string, Record<string, unknown>, string]>>,
      // Milliseconds each request takes (0: answered on the next tick).
      latency: 0,
      // The new server takes the old states, and skips the changes since.
      acceptsOldStates: false,
      // What the new server's Mailbox/get lists.
      mailboxes: [] as unknown[],
    },
  };
});

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    loadAccount: vi.fn(async () => true),
    loadAccountFromCache: vi.fn(async () => false),
    revalidateSession: vi.fn(async () => null),
    getStoredCredentials: vi.fn(async () => null),
    consumeLegacyCredentials: vi.fn(async () => null),
    clearAccountCredentials: vi.fn(async () => undefined),
    reset: vi.fn(),
    snapshot: vi.fn(() => ({ session: null, credentials: null, accountId: null })),
    restoreSnapshot: vi.fn(),
    onAuthFailure: vi.fn(() => () => undefined),
    onTokenRefresh: vi.fn(() => () => undefined),
    hasAccountCapability: vi.fn(() => true),
    hasCapability: vi.fn(() => false),
    getMaxObjectsInGet: () => 500,
    getMaxObjectsInSet: () => 500,
    getMaxCallsInRequest: () => 16,
    getSharedMailAccounts: () => [],
    getAccountName: () => 'user',
    request: vi.fn(async (calls: Array<[string, Record<string, unknown>, string]>) => {
      client.requests.push(calls);
      if (client.latency) await new Promise((r) => setTimeout(r, client.latency));
      // The 1.0 server knows nothing of the 0.16.23 states.
      return {
        methodResponses: calls.map(([name, args, id]) => (name.endsWith('/changes')
          ? (client.acceptsOldStates
            ? [name, {
              accountId: args.accountId, oldState: args.sinceState, newState: 'sfy',
              created: [], updated: [], destroyed: [], hasMoreChanges: false,
            }, id]
            : ['error', { type: 'cannotCalculateChanges' }, id])
          : [name, {
            accountId: args.accountId, state: 'sfy', list: name === 'Mailbox/get' ? client.mailboxes : [], notFound: [],
            ...(name === 'Email/set'
              ? { updated: Object.fromEntries(Object.keys((args.update ?? {}) as object).map((k) => [k, null])) }
              : {}),
          }, id])),
      };
    }),
    getStoredOAuthTokens: vi.fn(async () => null),
    accountId: 'f',
    connectedAccountId: 'f',
    isConnected: true,
    currentSession: client.session('1.0'),
    username: 'user',
    serverUrl: 'https://mail.example.com',
  },
  AuthenticationError: class AuthenticationError extends Error {},
  NetworkError: class NetworkError extends Error {},
  SessionSupersededError: class SessionSupersededError extends Error {},
}));

vi.mock('../../lib/push-notifications', () => ({
  teardownPushNotifications: vi.fn(async () => undefined),
  teardownPushNotificationsForAccount: vi.fn(async () => undefined),
  forgetPushServerState: vi.fn(async () => undefined),
  forgetPushSubscriptionExpiry: vi.fn(async () => undefined),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { forgetPushSubscriptionExpiry } from '../../lib/push-notifications';
import { useAuthStore } from '../auth-store';
import { useAccountStore } from '../account-store';
import { useEmailStore } from '../email-store';
import { useOfflineCacheStore } from '../offline-cache-store';
import { useOutboxStore } from '../outbox-store';
import { readServerFingerprint, sessionFingerprint, writeServerFingerprint } from '../../lib/server-fingerprint';
import type { JMAPSession } from '../../api/types';
import { jmapClient as mockedClient } from '../../api/jmap-client';

// What the auth store registered for a sign-in refused later on.
const signInRefused = vi.mocked(mockedClient.onAuthFailure).mock.calls[0][0] as unknown as () => void;

const ACCOUNT = 'user@mail.example.com';
const session = (version: string) => client.session(version) as unknown as JMAPSession;
const OUTBOX_KEY = `webmail:outbox:v1:${ACCOUNT}`;
// An edit made offline in the last session: mark message "b" read.
const QUEUED = [{ id: 'q1', createdAt: 1, attempts: 0, op: { kind: 'keywords', emailId: 'b', patch: { $seen: true } } }];

const emailSets = () => client.requests.flat().filter(([name]) => name === 'Email/set');

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await AsyncStorage.clear();
  client.requests.length = 0;
  client.latency = 0;
  client.acceptsOldStates = false;
  client.mailboxes = [];
  // A cold start: nothing is attached yet.
  await useOutboxStore.getState().setAccount(null);
  await useOfflineCacheStore.getState().setAccount(null);
  useAccountStore.setState({
    accounts: [{
      id: ACCOUNT, serverUrl: 'https://mail.example.com', username: 'user', displayName: 'user', email: 'user',
      avatarColor: '#000', lastLoginAt: 0, isConnected: false, hasError: false, isDefault: true,
    }],
    activeAccountId: ACCOUNT,
    defaultAccountId: ACCOUNT,
  });
  // The cached view the 0.16.23 server left, as a cold start rehydrates it.
  useEmailStore.setState({
    activeAccountId: ACCOUNT,
    accountSnapshots: {},
    mailboxes: [{ id: 'a', name: 'Inbox', role: 'inbox', totalEmails: 1, unreadEmails: 0, totalThreads: 1, unreadThreads: 0, myRights: {} as never }],
    mailboxState: 's1iaq',
    emailStates: { a: 's1iaq' },
    currentMailboxId: 'a',
    mailboxSnapshots: { a: { emails: [{ id: 'b' } as never], total: 1, queryState: 's1iaq' } },
    emails: [{ id: 'b' } as never],
    totalEmails: 1,
    queryState: 's1iaq',
  });
  useAuthStore.setState({ isAuthenticated: false, session: null, activeAccountId: null, client: null });
});

describe('restoring the session on a replaced server', () => {
  it('drops the persisted 0.16.23 states before anything is sent to Stalwart 1.0', async () => {
    await writeServerFingerprint(ACCOUNT, sessionFingerprint(session('0.16.23')));
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(QUEUED));

    expect(await useAuthStore.getState().restoreSession()).toBe(true);
    // Let the fire-and-forget refetch run.
    await new Promise((r) => setTimeout(r, 20));

    const sent = client.requests.flat();
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent)).not.toContain('s1iaq');
    expect(sent.some(([name]) => name === 'Mailbox/changes')).toBe(false);
    expect(await readServerFingerprint(ACCOUNT)).toBe(sessionFingerprint(session('1.0')));
    // "b" is another message on the new server: the edit never goes out.
    expect(emailSets()).toEqual([]);
    expect(useOutboxStore.getState().activeAccountId).toBe(ACCOUNT);
    expect(useOutboxStore.getState().entries).toEqual([]);
    expect(await AsyncStorage.getItem(OUTBOX_KEY)).toBeNull();
  });

  it('keeps the cached view and syncs from it when the server is the same (Stalwart 1.0)', async () => {
    await writeServerFingerprint(ACCOUNT, sessionFingerprint(session('1.0')));

    expect(await useAuthStore.getState().restoreSession()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    const changes = client.requests.flat().filter(([name]) => name === 'Mailbox/changes');
    expect(changes.map(([, args]) => args.sinceState)).toEqual(['s1iaq']);
  });

  it('loads the outbox of the restored account and sends it when the server is the same (Stalwart 1.0)', async () => {
    // The persisted view already shows the account, so the email store has
    // no switch to make; the outbox and the offline cache attach anyway.
    await writeServerFingerprint(ACCOUNT, sessionFingerprint(session('1.0')));
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(QUEUED));

    expect(await useAuthStore.getState().restoreSession()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    expect(emailSets().map(([, args]) => args)).toEqual([
      { accountId: 'f', update: { b: { 'keywords/$seen': true } } },
    ]);
    expect(useOutboxStore.getState().entries).toEqual([]);
    expect(JSON.parse((await AsyncStorage.getItem(OUTBOX_KEY))!)).toEqual([]);
    expect(useOfflineCacheStore.getState().activeAccountId).toBe(ACCOUNT);
  });

  it('keeps the outbox of a restored account the server cannot be reached for (Stalwart 0.16.23)', async () => {
    await writeServerFingerprint(ACCOUNT, sessionFingerprint(session('0.16.23')));
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(QUEUED));
    const { jmapClient, NetworkError } = await import('../../api/jmap-client');
    vi.mocked(jmapClient.loadAccount).mockRejectedValueOnce(new NetworkError('offline'));

    expect(await useAuthStore.getState().restoreSession()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    // No session, no check: nothing is dropped and nothing is sent.
    expect(emailSets()).toEqual([]);
    expect(useOutboxStore.getState().entries.map((e) => e.op.emailId)).toEqual(['b']);
    expect(await AsyncStorage.getItem(OUTBOX_KEY)).not.toBeNull();
  });

  it('sends none of the queue the build before left, the first time this one sees the server (Stalwart 1.0)', async () => {
    // No fingerprint: the released build never recorded one, and the server
    // may have been replaced before this one ran. "b" can be another message.
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(QUEUED));

    expect(await useAuthStore.getState().restoreSession()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    expect(emailSets()).toEqual([]);
    expect(useOutboxStore.getState().entries).toEqual([]);
    expect(await AsyncStorage.getItem(OUTBOX_KEY)).toBeNull();
    expect(forgetPushSubscriptionExpiry).toHaveBeenCalledWith(ACCOUNT);
    expect(await readServerFingerprint(ACCOUNT)).toBe(sessionFingerprint(session('1.0')));
  });
});

describe('reading the session again after a refused sign-in', () => {
  it('holds the outbox until the server was checked', async () => {
    await writeServerFingerprint(ACCOUNT, sessionFingerprint(session('1.0')));
    expect(await useAuthStore.getState().restoreSession()).toBe(true);
    await vi.waitFor(() => expect(useOutboxStore.getState().resumed).toBe(true));
    let load!: () => void;
    vi.mocked(mockedClient.loadAccount).mockReturnValueOnce(new Promise((resolve) => { load = () => resolve(true); }));

    signInRefused();
    useOutboxStore.getState().enqueue({ kind: 'destroy', emailId: 'b' });
    await useOutboxStore.getState().flush();
    expect(emailSets()).toEqual([]);

    load();
    await vi.waitFor(() => expect(emailSets()).toHaveLength(1));
    expect(useOutboxStore.getState()).toMatchObject({ resumed: true, entries: [] });
  });
});

// A start from the session saved at the last connect sends its reads with
// that session, before the server answered. Until the server confirmed the
// session and its check ran, the queue waits; on a replaced server what the
// early reads bring back is dropped with the rest, never kept.
describe('starting from the saved session', () => {
  async function startFromSavedSession(server: string) {
    const { jmapClient } = await import('../../api/jmap-client');
    vi.mocked(jmapClient.loadAccountFromCache).mockResolvedValueOnce(true);
    let confirm!: () => void;
    vi.mocked(jmapClient.revalidateSession).mockReturnValueOnce(
      new Promise((resolve) => { confirm = () => resolve(session(server)); }),
    );
    expect(await useAuthStore.getState().restoreSession()).toBe(true);
    return confirm;
  }

  it('sends the queue only once the server confirmed the saved session (Stalwart 1.0)', async () => {
    await writeServerFingerprint(ACCOUNT, sessionFingerprint(session('1.0')));
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(QUEUED));

    const confirm = await startFromSavedSession('1.0');
    await new Promise((r) => setTimeout(r, 20));
    // The reads went out without waiting; the queue did not.
    expect(client.requests.flat().some(([name]) => name === 'Mailbox/changes')).toBe(true);
    expect(emailSets()).toEqual([]);

    confirm();
    await vi.waitFor(() => expect(emailSets()).toHaveLength(1));
    expect(emailSets()[0][1]).toEqual({ accountId: 'f', update: { b: { 'keywords/$seen': true } } });
  });

  it('keeps nothing the early reads brought back from a replaced server (Stalwart 0.16.23 to 1.0)', async () => {
    await writeServerFingerprint(ACCOUNT, sessionFingerprint(session('0.16.23')));
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(QUEUED));
    // The early reads are still on their way when the session arrives, and
    // the new server answers the old folder state with "no changes".
    client.latency = 40;
    client.acceptsOldStates = true;
    client.mailboxes = [{
      id: 'm1', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0,
      totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: {}, isSubscribed: true,
    }];

    const confirm = await startFromSavedSession('1.0');
    confirm();
    await vi.waitFor(async () => expect(await readServerFingerprint(ACCOUNT)).toBe(sessionFingerprint(session('1.0'))));
    await new Promise((r) => setTimeout(r, 150));

    const email = useEmailStore.getState();
    expect(JSON.stringify([email.mailboxState, email.emailStates, email.queryState, email.mailboxSnapshots])).not.toContain('s1iaq');
    // The folder list was read again after the drop, from the new server.
    expect(email.mailboxes.map((m) => m.id)).toEqual(['m1']);
    expect(emailSets()).toEqual([]);
    expect(useOutboxStore.getState().entries).toEqual([]);
    expect(await AsyncStorage.getItem(OUTBOX_KEY)).toBeNull();
  });
});
