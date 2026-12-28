import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Signing out of the active account: the app moves on to the next signed-in
// account, and to the sign-in screen after the last one.

const { client, SessionSupersededError } = vi.hoisted(() => {
  const A = 'usera@mail.example.org';
  const B = 'userb@mail.example.org';
  const C = 'userc@mail.example.org';
  const jmapIds: Record<string, string> = { [A]: 'd', [B]: 'e', [C]: 'f' };
  const session = (jmapId: string) => ({
    apiUrl: 'https://mail.example.org/jmap/',
    downloadUrl: '',
    uploadUrl: '',
    eventSourceUrl: '',
    primaryAccounts: { 'urn:ietf:params:jmap:mail': jmapId },
    accounts: {
      [jmapId]: {
        name: jmapId,
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities: { 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:principals:owner': {} },
      },
    },
    capabilities: { 'urn:ietf:params:jmap:core': {}, 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:metadata': {} },
    state: 'b3bed0bb',
  });
  return {
    client: {
      A,
      B,
      C,
      jmapIds,
      session,
      // The local account (username@host) the client serves; null while it
      // serves none.
      served: null as string | null,
      epoch: 0,
      loadErrors: {} as Record<string, Error>,
    },
    SessionSupersededError: class SessionSupersededError extends Error {},
  };
});

vi.mock('../../api/jmap-client', () => {
  class AuthenticationError extends Error {}
  class NetworkError extends Error {}
  return {
    jmapClient: {
      get isConnected() { return client.served !== null; },
      get accountId() {
        if (!client.served) throw new Error('Not authenticated - call connect() first');
        return client.jmapIds[client.served];
      },
      get connectedAccountId() { return client.served ? client.jmapIds[client.served] : null; },
      get currentSession() { return client.served ? client.session(client.jmapIds[client.served]) : null; },
      get username() { return client.served ? client.served.split('@')[0] : null; },
      get serverUrl() { return client.served ? 'https://mail.example.org' : null; },
      loadAccount: vi.fn(async (accountId: string) => {
        const epoch = ++client.epoch;
        client.served = null;
        await Promise.resolve();
        if (epoch !== client.epoch) throw new SessionSupersededError();
        const error = client.loadErrors[accountId];
        if (error) throw error;
        client.served = accountId;
        return true;
      }),
      snapshot: vi.fn(() => ({ served: client.served })),
      restoreSnapshot: vi.fn((snap: { served: string | null }) => {
        client.epoch += 1;
        client.served = snap.served;
      }),
      reset: vi.fn(() => {
        client.epoch += 1;
        client.served = null;
      }),
      logout: vi.fn(async () => undefined),
      consumeLegacyCredentials: vi.fn(async () => null),
      clearAccountCredentials: vi.fn(async () => undefined),
      clearAllCredentials: vi.fn(async () => undefined),
      getStoredOAuthTokens: vi.fn(async () => null),
      getStoredCredentials: vi.fn(async () => null),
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
        if (!client.served) throw new Error('Not connected');
        return {
          methodResponses: calls.map(([name, args, id]) => [name, {
            accountId: args.accountId, state: 's1', list: [], notFound: [],
          }, id]),
        };
      }),
    },
    AuthenticationError,
    NetworkError,
    SessionSupersededError,
  };
});

vi.mock('../../lib/push-notifications', () => ({
  teardownPushNotifications: vi.fn(async () => undefined),
  teardownPushNotificationsForAccount: vi.fn(async () => undefined),
  forgetPushServerState: vi.fn(async () => undefined),
  forgetPushSubscriptionExpiry: vi.fn(async () => undefined),
}));

vi.mock('../../lib/app-cookies', () => ({ clearAppCookies: vi.fn(async () => undefined) }));

vi.mock('../../lib/oauth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/oauth')>();
  return { ...actual, forgetRefreshRotations: vi.fn(actual.forgetRefreshRotations) };
});

// Device sync asks before a sign-out that would lose changes; a test answers.
vi.mock('../../device-sync/app/lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../device-sync/app/lifecycle')>();
  return { ...actual, releaseDeviceSyncBeforeSignOut: vi.fn(actual.releaseDeviceSyncBeforeSignOut) };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules } from 'react-native';
import type { JMAPSession } from '../../api/types';
import { AuthenticationError, NetworkError, jmapClient } from '../../api/jmap-client';
import { forgetRefreshRotations } from '../../lib/oauth';
import { clearAppCookies } from '../../lib/app-cookies';
import { rescueDraft, rescuedDrafts } from '../../lib/compose-rescue';
import { unsentWorkOf } from '../../lib/unsent-work';
import { releaseDeviceSyncBeforeSignOut } from '../../device-sync/app/lifecycle';
import {
  forgetActivity,
  lastActivity,
  noteActivity,
  resetSessionMemoryForTests,
  sessionEndDeferredUntil,
} from '../../lib/session-limits';
import { useToastStore } from '../toast-store';
import { account, givenPolicy } from '../../lib/__tests__/org-policy-helpers';
import { sessionFingerprint, writeServerFingerprint } from '../../lib/server-fingerprint';
import { useAccountStore } from '../account-store';
import { useAuthStore } from '../auth-store';
import { useEmailStore } from '../email-store';
import { useOutboxStore } from '../outbox-store';
import { useOfflineCacheStore } from '../offline-cache-store';
import { useVacationStore } from '../vacation-store';
import { useSearchHistoryStore } from '../search-history-store';
import { useCalendarSubscriptionsStore, type CalendarSubscription } from '../calendar-subscriptions-store';

const { A, B, C } = client;
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

async function signedIn(...accounts: string[]): Promise<void> {
  const entry = (id: string) => ({
    id, serverUrl: 'https://mail.example.org', username: id.split('@')[0], displayName: id, email: id,
    avatarColor: '#000', lastLoginAt: 0, isConnected: true, hasError: false, isDefault: id === accounts[0],
  });
  useAccountStore.setState({ accounts: accounts.map(entry), activeAccountId: accounts[0], defaultAccountId: accounts[0] });
  for (const account of accounts) {
    await writeServerFingerprint(account, sessionFingerprint(client.session(client.jmapIds[account]) as unknown as JMAPSession));
  }
  client.served = accounts[0];
  await useOutboxStore.getState().setAccount(null);
  useEmailStore.setState({ activeAccountId: null, accountSnapshots: {} });
  useEmailStore.getState().setActiveAccount(accounts[0]);
  await useOutboxStore.getState().resume(accounts[0]);
  useAuthStore.setState({
    isAuthenticated: true,
    isLoading: false,
    hasRestoredSession: true,
    session: client.session(client.jmapIds[accounts[0]]) as unknown as JMAPSession,
    activeAccountId: accounts[0],
    accountId: client.jmapIds[accounts[0]],
    serverUrl: 'https://mail.example.org',
    username: accounts[0].split('@')[0],
    client: null,
  });
}

const where = () => ({
  signedIn: useAuthStore.getState().isAuthenticated,
  auth: useAuthStore.getState().activeAccountId,
  registry: useAccountStore.getState().activeAccountId,
  email: useEmailStore.getState().activeAccountId,
  client: client.served,
});

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await AsyncStorage.clear();
  client.loadErrors = {};
});

describe('signing out of the active account (Stalwart 1.0)', () => {
  it('shows the sign-in screen after the last account', async () => {
    await signedIn(A);

    await useAuthStore.getState().logout();

    expect(where()).toEqual({ signedIn: false, auth: null, registry: null, email: null, client: null });
    expect(useAccountStore.getState().accounts).toEqual([]);
  });

  it('moves on to the next account', async () => {
    await signedIn(A, B);

    await useAuthStore.getState().logout();
    await settle();

    expect(where()).toEqual({ signedIn: true, auth: B, registry: B, email: B, client: B });
    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([B]);
  });

  it('shows the next account offline when its server does not answer, not the one signed out', async () => {
    await signedIn(A, B);
    client.loadErrors = { [B]: new NetworkError('Network request failed') };

    await useAuthStore.getState().logout();
    await settle();

    expect(where()).toEqual({ signedIn: true, auth: B, registry: B, email: B, client: null });
    expect(useAuthStore.getState().session).toBeNull();
    expect(useOutboxStore.getState().activeAccountId).toBe(B);
  });

  it('skips a next account whose sign-in is refused, which stays for a new sign-in', async () => {
    await signedIn(A, B, C);
    client.loadErrors = { [B]: new AuthenticationError('Invalid credentials') };

    await useAuthStore.getState().logout();
    await settle();

    expect(where()).toEqual({ signedIn: true, auth: C, registry: C, email: C, client: C });
    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([B, C]);
    expect(useAccountStore.getState().getAccountById(B)?.needsSignIn).toBe(true);
    // Landing on C does not open a sign-in to B; its row offers it.
    expect(useAuthStore.getState().reauth).toBeNull();
  });
});

describe('what a sign-out leaves behind', () => {
  // Pairing bundles aren't revoked, so no request goes out.
  const tokensOf = (id: string) => ({
    accessToken: `at-${id}`,
    refreshToken: `rt-${id}`,
    tokenEndpoint: 'https://mail.example.org/auth/token',
    clientId: 'swc1.x',
    source: 'pairing' as const,
  });

  beforeEach(() => {
    vi.mocked(forgetRefreshRotations).mockClear();
    vi.mocked(jmapClient.getStoredOAuthTokens).mockImplementation(async (id: string) => tokensOf(id));
  });

  it("drops the account's token rotations on each kind of sign-out", async () => {
    await signedIn(A, B, C);
    await useAuthStore.getState().removeAccount(C);
    await settle();
    expect(vi.mocked(forgetRefreshRotations).mock.calls).toEqual([[`rt-${C}`]]);

    await useAuthStore.getState().logout();
    await settle();
    expect(vi.mocked(forgetRefreshRotations).mock.calls.at(-1)).toEqual([`rt-${A}`]);

    await useAuthStore.getState().logoutAll();
    expect(vi.mocked(forgetRefreshRotations).mock.calls.at(-1)).toEqual([`rt-${B}`]);
  });

  const feed = (localAccountId: string): CalendarSubscription => ({
    id: `sub-${localAccountId}`,
    name: 'Team',
    url: 'https://cal.example.org/feed?token=secret',
    calendarId: 'c1',
    localAccountId,
    lastSyncAt: null,
    lastError: null,
  });
  const leftovers = () => ({
    searches: useSearchHistoryStore.getState().recentSearches,
    feeds: useCalendarSubscriptionsStore.getState().subscriptions.map((s) => s.id),
  });
  beforeEach(() => vi.mocked(clearAppCookies).mockClear());

  it("keeps the recent searches and the other accounts' calendar feeds while an account is still signed in", async () => {
    await signedIn(A, B);
    useSearchHistoryStore.setState({ recentSearches: ['invoice'] });
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A), feed(B)] });

    await useAuthStore.getState().logout();
    await settle();

    expect(leftovers()).toEqual({ searches: ['invoice'], feeds: [`sub-${B}`] });
    // Account B may sit behind the same proxy, whose cookie it still needs.
    expect(clearAppCookies).not.toHaveBeenCalled();
  });

  it("drops a removed account's calendar feeds right away", async () => {
    await signedIn(A, B, C);
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A), feed(B), feed(C)] });

    await useAuthStore.getState().removeAccount(C);

    expect(leftovers().feeds).toEqual([`sub-${A}`, `sub-${B}`]);
  });

  it('keeps the feeds of an account whose sign-in is refused on the switch to it', async () => {
    await signedIn(A, B);
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A), feed(B)] });
    client.loadErrors = { [B]: new AuthenticationError('Invalid credentials') };

    await useAuthStore.getState().switchAccount(B);

    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([A, B]);
    expect(leftovers().feeds).toEqual([`sub-${A}`, `sub-${B}`]);
  });

  it('keeps them when a switch to the last account is refused', async () => {
    // Signed out of the active account while the last one's server was
    // away; it is refused when the user picks it.
    await signedIn(A);
    useAuthStore.setState({ isAuthenticated: false, session: null, activeAccountId: null, accountId: null });
    client.served = null;
    useSearchHistoryStore.setState({ recentSearches: ['invoice'] });
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A)] });
    client.loadErrors = { [A]: new AuthenticationError('Invalid credentials') };

    await useAuthStore.getState().switchAccount(A);

    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([A]);
    expect(leftovers()).toEqual({ searches: ['invoice'], feeds: [`sub-${A}`] });
  });

  it('keeps them when the restore on launch is refused', async () => {
    await signedIn(A);
    useAuthStore.setState({ isAuthenticated: false, session: null, activeAccountId: null, accountId: null });
    useSearchHistoryStore.setState({ recentSearches: ['invoice'] });
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A)] });
    client.loadErrors = { [A]: new AuthenticationError('Invalid credentials') };

    // The cached mail shows while the app asks for a new sign-in.
    expect(await useAuthStore.getState().restoreSession()).toBe(true);

    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([A]);
    expect(useAuthStore.getState().reauth?.accountId).toBe(A);
    expect(leftovers()).toEqual({ searches: ['invoice'], feeds: [`sub-${A}`] });
  });

  it('keeps them when a session retry is refused', async () => {
    await signedIn(A);
    useAuthStore.setState({ session: null });
    useSearchHistoryStore.setState({ recentSearches: ['invoice'] });
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A)] });
    client.loadErrors = { [A]: new AuthenticationError('Invalid credentials') };

    expect(await useAuthStore.getState().retrySession()).toBe(false);

    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([A]);
    expect(useAuthStore.getState().reauth?.accountId).toBe(A);
    expect(leftovers()).toEqual({ searches: ['invoice'], feeds: [`sub-${A}`] });
  });

  it('clears them when the last account signs out', async () => {
    await signedIn(A);
    useSearchHistoryStore.setState({ recentSearches: ['invoice'] });
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A)] });

    await useAuthStore.getState().logout();

    expect(leftovers()).toEqual({ searches: [], feeds: [] });
    expect(clearAppCookies).toHaveBeenCalled();
  });

  it('clears them when everyone signs out at once', async () => {
    await signedIn(A, B);
    useSearchHistoryStore.setState({ recentSearches: ['invoice'] });
    useCalendarSubscriptionsStore.setState({ subscriptions: [feed(A), feed(B)] });

    await useAuthStore.getState().logoutAll();

    expect(leftovers()).toEqual({ searches: [], feeds: [] });
    expect(clearAppCookies).toHaveBeenCalled();
  });

  it('clears the removed account outbox queue without touching other accounts', async () => {
    await signedIn(A, B);
    const clearAccountSpy = vi.spyOn(useOutboxStore.getState(), 'clearAccount');

    await useAuthStore.getState().removeAccount(B);
    expect(clearAccountSpy).toHaveBeenCalledWith(B);
    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([A]);
    clearAccountSpy.mockRestore();
  });
});

describe('the out-of-office reply of an account that signs out', () => {
  it.each(['logout', 'logoutAll'] as const)('is not shown after %s', async (signOut) => {
    await signedIn(A);
    useVacationStore.setState({ hasLoaded: true, isEnabled: true, subject: 'Away' });

    await useAuthStore.getState()[signOut]();

    expect(useVacationStore.getState()).toMatchObject({ hasLoaded: false, isEnabled: false, subject: '' });
  });
});

describe('the mail notifications of an account that signs out', () => {
  // What the tray holds when each account's notifications are cleared: its
  // credentials have to be gone by then, so that no push finds new mail.
  const cleared: string[] = [];
  const registered: number[] = [];
  const startedWith: string[][] = [];
  const credentialsGone = new Set<string>();

  beforeEach(() => {
    cleared.length = 0;
    registered.length = 0;
    startedWith.length = 0;
    credentialsGone.clear();
    vi.mocked(jmapClient.clearAccountCredentials).mockImplementation(async (id) => { credentialsGone.add(id); });
    vi.mocked(jmapClient.clearAllCredentials).mockImplementation(async (ids) => { ids?.forEach((id) => credentialsGone.add(id)); });
    (NativeModules as Record<string, unknown>).BulwarkFcm = {
      clearMailNotifications: async (id: string) => {
        cleared.push(id === 'plain' || credentialsGone.has(id) ? id : `${id} too early`);
        registered.push(useAccountStore.getState().accounts.length);
      },
      clearOtherMailNotifications: async (ids: string[]) => { startedWith.push(ids); },
    };
  });
  afterEach(() => {
    delete (NativeModules as Record<string, unknown>).BulwarkFcm;
    vi.mocked(jmapClient.clearAccountCredentials).mockImplementation(async () => undefined);
    vi.mocked(jmapClient.clearAllCredentials).mockImplementation(async () => undefined);
  });

  it('go when the active account signs out, and the next one keeps its own', async () => {
    await signedIn(A, B);
    await useAuthStore.getState().logout();
    await settle();
    expect(cleared).toEqual([A]);
  });

  it('go when another account is removed', async () => {
    await signedIn(A, B);
    await useAuthStore.getState().removeAccount(B);
    expect(cleared).toEqual([B]);
  });

  it('go for every account when all sign out, with those that name none', async () => {
    await signedIn(A, B);
    await useAuthStore.getState().logoutAll({ keepUnsent: true });
    expect(cleared).toEqual([A, B, 'plain']);
    // Both before the first one leaves the registry.
    expect(registered.slice(0, 2)).toEqual([2, 2]);
  });

  it('go at a start when they are of an account that is not registered any more', async () => {
    await signedIn(A, B);
    await useAuthStore.getState().restoreSession();
    expect(startedWith).toEqual([[A, B]]);
  });

  it('stay when the sign-in of an account is refused', async () => {
    await signedIn(A, B);
    client.loadErrors = { [B]: new AuthenticationError('Invalid credentials') };
    await useAuthStore.getState().switchAccount(B);
    expect(useAccountStore.getState().getAccountById(B)?.needsSignIn).toBe(true);
    expect(cleared).toEqual([]);
  });
});

describe('the offline mail of an account that signs out', () => {
  const offline = () => useOfflineCacheStore.getState();
  const storedFor = async (id: string) =>
    (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith('webmail:offline-cache:') && key.includes(id));

  async function keepsMail(...ids: string[]): Promise<void> {
    for (const id of ids) {
      await offline().setAccount(id);
      await offline().put({ id: 'm1', receivedAt: '2026-01-01T00:00:00Z' } as never, 10);
      offline().setChoice(id, { days: 7 });
    }
    await offline().setAccount(client.served);
    await settle();
  }

  it('goes when the active account signs out, and the next one keeps its own', async () => {
    await signedIn(A, B);
    await keepsMail(A, B);
    expect(await storedFor(A)).toHaveLength(2);

    await useAuthStore.getState().logout();
    await settle();

    expect(await storedFor(A)).toEqual([]);
    expect(offline().choices[A]).toBeUndefined();
    expect(await storedFor(B)).toHaveLength(2);
    expect(offline().choices[B]).toEqual({ days: 7 });
  });

  it('goes when another account is removed', async () => {
    await signedIn(A, B);
    await keepsMail(A, B);

    await useAuthStore.getState().removeAccount(B);

    expect(await storedFor(B)).toEqual([]);
    expect(await storedFor(A)).toHaveLength(2);
  });

  it('goes for every account when all sign out', async () => {
    await signedIn(A, B);
    await keepsMail(A, B);

    await useAuthStore.getState().logoutAll();

    expect([...await storedFor(A), ...await storedFor(B)]).toEqual([]);
    expect(offline().choices).toEqual({});
  });
});

describe('what was not sent yet when everyone signs out', () => {
  const unsent = async (id: string) => {
    await useOutboxStore.getState().setAccount(id);
    const queued = useOutboxStore.getState().entries.length;
    await useOutboxStore.getState().setAccount(null);
    return { queued, drafts: (await rescuedDrafts(id)).length };
  };

  async function leaveUnsent(...ids: string[]): Promise<void> {
    for (const id of ids) {
      await useOutboxStore.getState().setAccount(id);
      useOutboxStore.getState().enqueue({ kind: 'destroy', emailId: 'm1' });
      await rescueDraft(id, { id: 'c1', savedAt: 0, outgoing: {} as never, draftsMailboxId: 'd' });
    }
    await useOutboxStore.getState().setAccount(client.served);
  }

  it('is dropped for every account when the user signs out', async () => {
    await signedIn(A, B);
    await leaveUnsent(A, B);
    // What the sign-out dialog warns of.
    expect(await unsentWorkOf([A, B])).toEqual({ messages: 2, changes: 2 });

    await useAuthStore.getState().logoutAll();

    expect(await unsent(A)).toEqual({ queued: 0, drafts: 0 });
    expect(await unsent(B)).toEqual({ queued: 0, drafts: 0 });
  });

  it('waits for the next sign-in when a session limit signs out', async () => {
    await signedIn(A, B);
    await leaveUnsent(A, B);

    await useAuthStore.getState().logoutAll({ keepUnsent: true });

    expect(await unsent(A)).toEqual({ queued: 1, drafts: 1 });
    expect(await unsent(B)).toEqual({ queued: 1, drafts: 1 });
  });
});

describe("a sign-out the organisation's session limits ask for (Stalwart 1.0)", () => {
  const MIN = 60 * 1000;

  beforeEach(() => {
    resetSessionMemoryForTests();
    useToastStore.setState({ toasts: [] } as never);
    vi.mocked(releaseDeviceSyncBeforeSignOut).mockClear();
  });

  it('forgets the time of use when everyone signs out, so the next sign-in starts afresh', async () => {
    await signedIn(A);
    noteActivity(Date.now() - 31 * MIN);

    await useAuthStore.getState().logoutAll();
    await settle();

    expect(lastActivity()).toBeNull();
  });

  it('reports a sign-out the user turned down, and stays signed in', async () => {
    await signedIn(A);
    vi.mocked(releaseDeviceSyncBeforeSignOut).mockResolvedValueOnce(false);

    expect(await useAuthStore.getState().logoutAll()).toBe(false);

    expect(where()).toMatchObject({ signedIn: true, auth: A });
    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual([A]);
    expect(await useAuthStore.getState().logoutAll()).toBe(true);
  });

  it('finishes the start when the user stays signed in past the idle time, and asks again shortly', async () => {
    givenPolicy({ organisation: { session: { idleMinutes: 30 } } }, { accounts: [account(A, 'usera')] });
    await writeServerFingerprint(A, sessionFingerprint(client.session(client.jmapIds[A]) as unknown as JMAPSession));
    useAuthStore.setState({ isAuthenticated: false, isLoading: false, hasRestoredSession: false, activeAccountId: null, session: null });
    client.served = null;
    noteActivity(Date.now() - 31 * MIN);
    await settle();
    resetSessionMemoryForTests();
    vi.mocked(releaseDeviceSyncBeforeSignOut).mockResolvedValueOnce(false);

    const before = Date.now();
    expect(await useAuthStore.getState().restoreSession()).toBe(true);

    expect(useAuthStore.getState()).toMatchObject({ isLoading: false, isAuthenticated: true, activeAccountId: A });
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(sessionEndDeferredUntil()).toBeGreaterThan(before);
    forgetActivity();
  });
});
