import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as WebBrowser from 'expo-web-browser';

// Bulwark Lite served by Stalwart, with an OpenID Connect directory (#195):
// Stalwart only accepts the external provider's tokens and does not broker
// the sign-in, so the app asks `/api/discover/<address>` who signs the
// address in and signs in there, with the client Lite names in its page.

vi.mock('../client-cert', () => {
  const fetchFn = vi.fn();
  return {
    secureFetch: fetchFn,
    fetchWithoutForeignRedirect: fetchFn,
    followedOnlyAllowedRedirects: () => true,
    mayFollowRedirect: () => true,
  };
});

import { fetchWithoutForeignRedirect } from '../client-cert';
import {
  discoverExternalProvider,
  endProviderSession,
  parseOAuthClientIdMeta,
  findWebmailClientId,
  loginWithPkce,
  readWebmailClientId,
  revokeRefreshToken,
} from '../oauth-native';
import type { OAuthTokens } from '../oauth';

const fetchMock = fetchWithoutForeignRedirect as unknown as ReturnType<typeof vi.fn>;
const browser = WebBrowser.openAuthSessionAsync as ReturnType<typeof vi.fn>;

const SERVER = 'https://mail.example.com';
const IDP = 'https://auth.example.com/application/o/bulwark';
const PROVIDER = {
  issuer: `${IDP}/`,
  authorization_endpoint: 'https://auth.example.com/application/o/authorize/',
  token_endpoint: 'https://auth.example.com/application/o/token/',
  revocation_endpoint: 'https://auth.example.com/application/o/revoke/',
  end_session_endpoint: `${IDP}/end-session/`,
  scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
};
const OWN = {
  issuer: SERVER,
  authorization_endpoint: `${SERVER}/login`,
  token_endpoint: `${SERVER}/auth/token`,
  revocation_endpoint: `${SERVER}/auth/revoke`,
  end_session_endpoint: `${SERVER}/auth/logout`,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const html = (body: string) => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } });
const LITE_PAGE = '<!doctype html><html><head><base href="/webmail/"><meta name="oauth-client-id" content="lite-client" /></head></html>';

// Stalwart answering for itself at the origin, and for the address with `discover`.
function stalwart(discover: unknown, own: unknown = OWN) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith(`${SERVER}/api/discover/`)) return json(discover);
    if (url === `${SERVER}/.well-known/oauth-authorization-server`) return json(own);
    if (url.startsWith(`${SERVER}/webmail`)) return html(LITE_PAGE);
    return json({}, 404);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  browser.mockResolvedValue({ type: 'dismiss' });
});

describe('discoverExternalProvider', () => {
  it("returns the provider that signs the address in, asked at the server's origin", async () => {
    stalwart(PROVIDER);
    const found = await discoverExternalProvider(`${SERVER}/webmail`, ' ada@example.com ');

    expect(found).toEqual(PROVIDER);
    expect(fetchMock.mock.calls[0][0]).toBe(`${SERVER}/api/discover/ada%40example.com`);
  });

  it('returns null when the server signs the address in itself', async () => {
    for (const own of [
      { authorization_endpoint: '/login', token_endpoint: '/auth/token' },
      OWN,
    ]) {
      stalwart(own);
      expect(await discoverExternalProvider(SERVER, 'ada@example.com')).toBeNull();
    }
  });

  it('returns null for the address Stalwart is configured with behind a proxy', async () => {
    const internal = {
      authorization_endpoint: 'https://stalwart.internal.example.net/login',
      token_endpoint: 'https://stalwart.internal.example.net/auth/token',
    };
    stalwart(internal, internal);
    expect(await discoverExternalProvider(SERVER, 'ada@example.com')).toBeNull();
  });

  it('refuses a provider whose endpoints are not https', async () => {
    stalwart({ ...PROVIDER, token_endpoint: 'http://auth.example.com/application/o/token/' });
    expect(await discoverExternalProvider(SERVER, 'ada@example.com')).toBeNull();
  });

  it("finds a provider on a subdomain of the server's own host", async () => {
    const apex = 'https://example.com';
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith(`${apex}/api/discover/`) ? json(PROVIDER) : json({}, 404));
    expect(await discoverExternalProvider(apex, 'ada@example.com')).toEqual(PROVIDER);
  });

  it('does not ask over plain http, where anyone on the way could name a provider', async () => {
    fetchMock.mockResolvedValue(json(PROVIDER));
    expect(await discoverExternalProvider('http://mail.example.com', 'ada@example.com')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps that the provider promises its issuer in the callback, so one without it is refused', async () => {
    stalwart({ ...PROVIDER, authorization_response_iss_parameter_supported: true });
    const found = await discoverExternalProvider(SERVER, 'ada@example.com');
    expect(found?.authorization_response_iss_parameter_supported).toBe(true);

    browser.mockImplementation(async (url: string) => ({
      type: 'success',
      url: `bulwarkmobile://auth/callback?code=c&state=${new URL(url).searchParams.get('state')}`,
    }));
    await expect(loginWithPkce(SERVER, found!, { clientId: 'lite-client' })).rejects.toThrow(/issuer mismatch/);
  });

  it('returns null when the server has no discover endpoint or answers with a page', async () => {
    fetchMock.mockResolvedValue(json({}, 404));
    expect(await discoverExternalProvider(SERVER, 'ada@example.com')).toBeNull();
    fetchMock.mockResolvedValue(html(LITE_PAGE));
    expect(await discoverExternalProvider(SERVER, 'ada@example.com')).toBeNull();
  });
});

describe("Lite's client id", () => {
  it('reads it from the meta tag Stalwart writes, entities decoded', () => {
    expect(parseOAuthClientIdMeta(LITE_PAGE)).toBe('lite-client');
    expect(parseOAuthClientIdMeta('<meta content=\'my&quot;client\' name="oauth-client-id">')).toBe('my"client');
  });

  it('is null when the page names none or leaves it empty', () => {
    expect(parseOAuthClientIdMeta('<meta name="description" content="x">')).toBeNull();
    expect(parseOAuthClientIdMeta('<meta name="oauth-client-id" content="">')).toBeNull();
  });

  it("is fetched from the webmail's page and not from a JSON answer", async () => {
    stalwart(PROVIDER);
    expect(await readWebmailClientId(`${SERVER}/webmail`)).toBe('lite-client');
    expect(fetchMock.mock.calls[0][0]).toBe(`${SERVER}/webmail/`);

    fetchMock.mockResolvedValue(json({ client_id: 'x' }));
    expect(await readWebmailClientId(`${SERVER}/webmail`)).toBeNull();
  });
});

describe("the client id from Lite's usual mounts", () => {
  const page = (byUrl: Record<string, string>) =>
    fetchMock.mockImplementation(async (url: string) =>
      byUrl[url] ? html(byUrl[url]) : new Response('not found', { status: 404 }));

  it('is found at /webmail when only the origin is known', async () => {
    page({ [`${SERVER}/webmail/`]: LITE_PAGE });
    expect(await findWebmailClientId(SERVER)).toBe('lite-client');
  });

  it('is found at /mail when only the origin is known', async () => {
    page({ [`${SERVER}/mail/`]: LITE_PAGE });
    expect(await findWebmailClientId(SERVER)).toBe('lite-client');
  });

  it('comes from the given address first', async () => {
    page({
      [`${SERVER}/custom/`]: LITE_PAGE,
      [`${SERVER}/webmail/`]: LITE_PAGE.replace('lite-client', 'other-client'),
    });
    expect(await findWebmailClientId(`${SERVER}/custom`)).toBe('lite-client');
  });

  it('loads each page once, with or without a trailing slash', async () => {
    page({ [`${SERVER}/webmail/`]: LITE_PAGE });
    expect(await findWebmailClientId(`${SERVER}/webmail/`)).toBe('lite-client');
    expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([`${SERVER}/mail/`, `${SERVER}/webmail/`]);
  });

  it("skips Stalwart's own apps, whose page names no client", async () => {
    page({ [`${SERVER}/`]: '<meta name="oauth-client-id" content="" />' });
    expect(await findWebmailClientId(SERVER)).toBeNull();
  });
});

describe("sign-out of the provider's tokens", () => {
  const external: OAuthTokens = {
    accessToken: 'at',
    refreshToken: 'rt',
    idToken: 'id.token.sig',
    tokenEndpoint: PROVIDER.token_endpoint,
    clientId: 'lite-client',
    source: 'native',
    adminClient: true,
  };

  it("sends the refresh token and the id token to none of the mail server's endpoints", async () => {
    stalwart(PROVIDER);
    await revokeRefreshToken(SERVER, external);
    await endProviderSession(SERVER, external);

    const posted = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posted).toEqual([]);
    expect(browser).not.toHaveBeenCalled();
  });

  it("revokes them at the provider that signs the account's address in and ends its session there", async () => {
    stalwart(PROVIDER);
    await revokeRefreshToken(SERVER, external, 'ada@example.com');
    await endProviderSession(SERVER, external, 'ada@example.com');

    const posted = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posted.map(([url]) => url)).toEqual([PROVIDER.revocation_endpoint]);
    expect(String((posted[0][1] as RequestInit).body)).toContain('client_id=lite-client');
    const logout = new URL(browser.mock.calls[0][0] as string);
    expect(logout.origin + logout.pathname).toBe(PROVIDER.end_session_endpoint);
    expect(logout.searchParams.get('id_token_hint')).toBe('id.token.sig');
    // Not on file for the admin's client: the provider would refuse the logout.
    expect(logout.searchParams.has('post_logout_redirect_uri')).toBe(false);
  });

  it("revokes at the endpoint the provider's own metadata names when Stalwart's answer leaves it out", async () => {
    const { revocation_endpoint: revocation, ...withoutRevocation } = PROVIDER;
    stalwart(withoutRevocation);
    const discover = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url === `${IDP}/.well-known/openid-configuration` ? json(PROVIDER) : discover(url, init));
    await revokeRefreshToken(SERVER, external, 'ada@example.com');

    const posted = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posted.map(([url]) => url)).toEqual([revocation]);
  });

  it('revokes nothing when the provider for the address is not the one that issued them', async () => {
    stalwart({ ...PROVIDER, token_endpoint: 'https://other.example.com/token/', revocation_endpoint: 'https://other.example.com/revoke/' });
    await revokeRefreshToken(SERVER, external, 'ada@example.com');

    const posted = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posted).toEqual([]);
  });

  it("still revokes the server's own tokens there", async () => {
    stalwart(PROVIDER);
    await revokeRefreshToken(SERVER, { ...external, tokenEndpoint: OWN.token_endpoint });

    const posted = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posted.map(([url]) => url)).toEqual([OWN.revocation_endpoint]);
  });
});
