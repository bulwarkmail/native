import { describe, it, expect, vi, beforeEach } from 'vitest';

// Bulwark Lite at /webmail on a Stalwart whose directory is an external
// OpenID Connect provider (#195): Lite has no hand-off, and Stalwart's own
// sign-in page can't sign the address in. With the typed address the app
// asks Stalwart who signs it in and signs in there with Lite's client.

const request = vi.fn(async (calls: Array<[string, Record<string, unknown>, string]>) => ({
  methodResponses: calls.map(([name, , id]) => {
    if (name === 'Identity/get') return [name, { list: [{ id: 'i1', name: 'Ada', email: 'ada@example.com' }] }, id];
    if (name === 'Mailbox/get') return [name, { list: [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }], state: 'mbs-1' }, id];
    return ['error', { type: 'forbidden' }, id];
  }),
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    connect: vi.fn(async () => ({ apiUrl: 'https://mail.example.com/jmap/' })),
    connectWithOAuth: vi.fn(async () => ({
      session: { apiUrl: 'https://mail.example.com/jmap/' },
      username: 'ada@example.com',
      accountId: 'ada@example.com@mail.example.com',
    })),
    snapshot: vi.fn(() => ({ session: null, credentials: null, accountId: null })),
    restoreSnapshot: vi.fn(),
    reset: vi.fn(),
    logout: vi.fn(async () => undefined),
    clearAccountCredentials: vi.fn(async () => undefined),
    clearAllCredentials: vi.fn(async () => undefined),
    getStoredOAuthTokens: vi.fn(async () => null),
    getStoredCredentials: vi.fn(async () => null),
    onAuthFailure: vi.fn(() => () => undefined),
    onTokenRefresh: vi.fn(() => () => undefined),
    hasAccountCapability: vi.fn(() => false),
    getAccountName: () => undefined,
    getSharedMailAccounts: () => [],
    request: (calls: Array<[string, Record<string, unknown>, string]>) => request(calls),
    accountId: 'acc-1',
    isConnected: true,
    currentSession: { apiUrl: 'https://mail.example.com/jmap/' },
    username: 'ada@example.com',
    serverUrl: 'https://mail.example.com',
  },
  AuthenticationError: class AuthenticationError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));

vi.mock('../../lib/push-notifications', () => ({
  teardownPushNotifications: vi.fn(async () => undefined),
  teardownPushNotificationsForAccount: vi.fn(async () => undefined),
}));

vi.mock('../../lib/oauth-native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/oauth-native')>()),
  probeWebmail: vi.fn(async () => false),
  discoverOAuthMetadata: vi.fn(async () => null),
  revokeRefreshToken: vi.fn(async () => undefined),
  endProviderSession: vi.fn(async () => undefined),
  discoverExternalProvider: vi.fn(async () => null),
  readWebmailClientId: vi.fn(async () => null),
  loginWithPkce: vi.fn(),
}));

import { jmapClient } from '../../api/jmap-client';
import {
  discoverExternalProvider,
  discoverOAuthMetadata,
  endProviderSession,
  loginWithPkce,
  readWebmailClientId,
  revokeRefreshToken,
  type OAuthMetadata,
} from '../../lib/oauth-native';
import { useAuthStore } from '../auth-store';
import { useAccountStore } from '../account-store';

const SERVER = 'https://mail.example.com';
const LITE = `${SERVER}/webmail`;
const PROVIDER: OAuthMetadata = {
  issuer: 'https://auth.example.com/application/o/bulwark/',
  authorization_endpoint: 'https://auth.example.com/application/o/authorize/',
  token_endpoint: 'https://auth.example.com/application/o/token/',
};
const TOKENS = { accessToken: 'at', refreshToken: 'rt', tokenEndpoint: PROVIDER.token_endpoint, clientId: 'lite-client', source: 'native' as const };

const discover = discoverExternalProvider as ReturnType<typeof vi.fn>;
const clientIdOf = readWebmailClientId as ReturnType<typeof vi.fn>;
const pkce = loginWithPkce as ReturnType<typeof vi.fn>;
const connectWithOAuth = jmapClient.connectWithOAuth as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ isAuthenticated: false, isLoading: false, error: null, session: null, pendingTotpLogin: null });
  useAccountStore.setState({ accounts: [], activeAccountId: null, defaultAccountId: null });
  pkce.mockResolvedValue(TOKENS);
});

describe('signing in through Lite with an external identity provider', () => {
  it("signs in at the provider with Lite's client and connects to the server's origin", async () => {
    discover.mockResolvedValueOnce(PROVIDER);
    clientIdOf.mockResolvedValueOnce('lite-client');
    await useAuthStore.getState().loginViaWebmail(LITE, { address: 'ada@example.com' });

    expect(discover).toHaveBeenCalledWith(LITE, 'ada@example.com');
    expect(clientIdOf).toHaveBeenCalledWith(LITE);
    expect(pkce).toHaveBeenCalledWith(SERVER, PROVIDER, { clientId: 'lite-client', addAccount: undefined });
    expect(connectWithOAuth).toHaveBeenCalledWith(SERVER, TOKENS);
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  it("uses the webmail's default client when the page names none", async () => {
    discover.mockResolvedValueOnce(PROVIDER);
    await useAuthStore.getState().loginViaWebmail(LITE, { address: 'ada@example.com', addAccount: true });

    expect(pkce).toHaveBeenCalledWith(SERVER, PROVIDER, { clientId: 'bulwark-webmail', addAccount: true });
  });

  it('keeps the old answer without an address', async () => {
    await expect(useAuthStore.getState().loginViaWebmail(LITE)).rejects.toThrow(/No Bulwark webmail/);

    expect(discover).not.toHaveBeenCalled();
    expect(pkce).not.toHaveBeenCalled();
  });

  it('signs in with the client id the user entered, before the one Lite names', async () => {
    discover.mockResolvedValueOnce(PROVIDER);
    clientIdOf.mockResolvedValueOnce('lite-client');
    await useAuthStore.getState().loginViaWebmail(LITE, { address: 'ada@example.com', clientId: ' typed-client ' });

    expect(pkce).toHaveBeenCalledWith(SERVER, PROVIDER, { clientId: 'typed-client', addAccount: undefined });
  });

  it("uses the client id the user entered at the server's own provider too", async () => {
    const own: OAuthMetadata = { authorization_endpoint: `${SERVER}/login`, token_endpoint: `${SERVER}/auth/token` };
    (discoverOAuthMetadata as ReturnType<typeof vi.fn>).mockResolvedValue(own);
    await useAuthStore.getState().loginViaWebmail(SERVER, { clientId: 'typed-client' });

    expect(pkce).toHaveBeenCalledWith(SERVER, own, { clientId: 'typed-client', addAccount: undefined });
  });

  it("names the account's address at sign-out, so its provider revokes the tokens", async () => {
    discover.mockResolvedValueOnce(PROVIDER);
    await useAuthStore.getState().loginViaWebmail(LITE, { address: 'ada@example.com' });
    (jmapClient.getStoredOAuthTokens as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(TOKENS);
    await useAuthStore.getState().logout();

    expect(revokeRefreshToken).toHaveBeenCalledWith(SERVER, TOKENS, 'ada@example.com');
    expect(endProviderSession).toHaveBeenCalledWith(SERVER, TOKENS, 'ada@example.com');
  });
});
