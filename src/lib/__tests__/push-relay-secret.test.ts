import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The registration an account has with the push relay, against a relay that
// follows the rules of its README ("Record ownership") and a mail server that
// posts the verification code to the URL it was given.

vi.mock('react-native', () => ({
  Platform: { OS: 'android', Version: 30, select: <T,>(s: { default?: T; android?: T }) => s.android ?? s.default },
  NativeModules: {
    BulwarkFcm: {
      getToken: vi.fn(async () => 'fcm-token-xyz'),
      forgetNotifiedIds: vi.fn(async () => undefined),
    },
  },
  NativeEventEmitter: class {},
  PermissionsAndroid: { RESULTS: { GRANTED: 'granted' }, request: vi.fn(async () => 'granted') },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove: () => undefined }) },
  Linking: { openURL: async () => undefined },
}));

const { keychain, server } = vi.hoisted(() => ({
  keychain: new Map<string, string>(),
  server: {
    subs: [] as Array<{ id: string; deviceClientId: string; expires: string; types: string[]; url: string }>,
    nextId: 1,
    refusal: null as Error | null,
  },
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => keychain.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => void keychain.set(key, value)),
  deleteItemAsync: vi.fn(async (key: string) => void keychain.delete(key)),
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    username: 'user@example.com',
    serverUrl: 'https://mail.example.com',
    isConnected: true,
    accountId: 'jmap-primary',
    currentSession: { capabilities: { 'urn:ietf:params:jmap:core': {} } },
  },
  JMAPClient: class {},
}));

vi.mock('../../api/email', () => ({ getMailboxes: vi.fn(async () => []), getSharedMailboxes: vi.fn(async () => []) }));

vi.mock('../../api/push', () => ({
  listPushSubscriptions: vi.fn(async () => server.subs.map(({ url: _url, ...listed }) => listed)),
  createPushSubscription: vi.fn(async (params: { deviceClientId: string; url: string; types: string[] }) => {
    if (server.refusal) throw server.refusal;
    const id = `sub-${server.nextId++}`;
    const expires = new Date(Date.now() + 7 * 86400000).toISOString();
    server.subs.push({ id, deviceClientId: params.deviceClientId, url: params.url, types: params.types, expires });
    await fetch(params.url, { method: 'POST', body: JSON.stringify({ verificationCode: `code-${id}` }) });
    return { id, expires };
  }),
  verifyPushSubscription: vi.fn(async (id: string, code: string) => {
    if (code !== `code-${id}`) throw new Error('wrong code');
  }),
  destroyPushSubscription: vi.fn(async (id: string) => {
    server.subs = server.subs.filter((s) => s.id !== id);
  }),
  updatePushSubscription: vi.fn(async () => undefined),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { createPushSubscription } from '../../api/push';
import { JMAPSetError } from '../../api/jmap-result';
import { generateAccountId } from '../account-utils';
import {
  deviceClientIdKey,
  listPushDevices,
  setupPushNotifications,
  teardownPushNotificationsForAccount,
} from '../push-notifications';
import { relayPushKey } from '../push-relay-registration';

const RELAY = 'https://relay.example.com';
const ACCOUNT_ID = generateAccountId('user@example.com', 'https://mail.example.com');
const SUB_KEY = `push:subscriptionId:v2:${ACCOUNT_ID}`;
const OLD_ID = 'a'.repeat(32);

const relay = {
  knowsSecrets: true,
  records: new Map<string, { secret?: string; code: string | null }>(),
  requests: [] as Array<{ method: string; path: string; authorization?: string; body?: Record<string, unknown> }>,
};

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const pushKeyOf = (secret: string) =>
  createHash('sha256').update(`bulwark-relay-push-key-v1:${secret}`).digest('base64url');

async function relayFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
  const authorization = new Headers(init?.headers).get('authorization') ?? undefined;
  relay.requests.push({ method, path: url.pathname, authorization, body });
  const id = String(body?.subscriptionId ?? url.pathname.split('/').at(-1));
  const record = relay.records.get(id);
  const refused = answer(403, { error: 'Wrong or missing secret for this subscription' });
  if (url.pathname === '/api/push/register') {
    const secret = relay.knowsSecrets ? (body?.secret as string | undefined) : undefined;
    if (record?.secret && record.secret !== secret) return refused;
    if (secret && ((record && !record.secret) || id.length < 40)) {
      return answer(409, { error: 'This subscription id cannot take a secret; register a new id of 40 characters or more with it' });
    }
    relay.records.set(id, { secret, code: null });
    return answer(200, secret ? { ok: true, owned: true } : { ok: true });
  }
  if (!record) return answer(404, { error: 'Unknown subscription' });
  if (url.pathname.startsWith('/api/push/active/')) return answer(200, { active: true });
  if (url.pathname.startsWith('/api/push/jmap/')) {
    if (record.secret && url.searchParams.get('k') !== pushKeyOf(record.secret)) return refused;
    record.code = String(body?.verificationCode);
    return answer(200, { ok: true });
  }
  if (record.secret && authorization !== `Bearer ${record.secret}`) return refused;
  if (method === 'DELETE') relay.records.delete(id);
  return answer(200, { verificationCode: record.code });
}

/** An account set up by an app that registered without a secret. */
async function setUpWithoutSecret(id = OLD_ID): Promise<void> {
  await AsyncStorage.setItem(deviceClientIdKey(ACCOUNT_ID), id);
  await AsyncStorage.setItem(SUB_KEY, 'old');
  await AsyncStorage.setItem('push:relayBaseUrl:v1', RELAY);
  relay.records.set(id, { code: null });
  server.subs.push({
    id: 'old',
    deviceClientId: id,
    url: `${RELAY}/api/push/jmap/${id}`,
    types: ['EmailDelivery', 'Email'],
    expires: new Date(Date.now() + 5 * 86400000).toISOString(),
  });
}

const inUse = () => AsyncStorage.getItem(deviceClientIdKey(ACCOUNT_ID));
const setup = () => setupPushNotifications({ relayBaseUrl: RELAY });

beforeEach(async () => {
  vi.clearAllMocks();
  await AsyncStorage.clear();
  keychain.clear();
  Object.assign(server, { subs: [], nextId: 1, refusal: null });
  Object.assign(relay, { knowsSecrets: true, records: new Map(), requests: [] });
  global.fetch = vi.fn(relayFetch) as typeof fetch;
});

describe('relayPushKey', () => {
  it("gives the values of the relay's README", () => {
    expect(relayPushKey('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8')).toBe('j5u1SE4uZtEqYP6s1cBnuAyp6AeXXZzlUO2d2N1yHX4');
    expect(relayPushKey('-_'.repeat(64))).toBe('NYzeMuKHzCMv54rOjyAWixIcpOUb6s7Otgp4-ONFwk8');
  });
});

describe('an account set up for the first time', () => {
  it('registers with a secret that only the relay gets and the keychain keeps', async () => {
    expect((await setup()).verified).toBe(true);

    const id = (await inUse())!;
    const secret = relay.records.get(id)!.secret!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(server.subs.map((s) => s.url)).toEqual([`${RELAY}/api/push/jmap/${id}?k=${pushKeyOf(secret)}`]);
    const stored = await AsyncStorage.multiGet([...(await AsyncStorage.getAllKeys())]);
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect([...keychain.values()].join()).toContain(secret);

    // The devices of the account ask for one another without it.
    await listPushDevices({ accountId: ACCOUNT_ID, relayBaseUrl: RELAY });
    expect(relay.requests.find((r) => r.path.includes('/active/'))).toMatchObject({ authorization: undefined });

    await teardownPushNotificationsForAccount(ACCOUNT_ID);
    expect(relay.records.size).toBe(0);
    expect(keychain.size).toBe(0);
  });

  it("works with a relay that doesn't know secrets, and doesn't send it one again", async () => {
    relay.knowsSecrets = false;

    expect((await setup()).verified).toBe(true);
    await teardownPushNotificationsForAccount(ACCOUNT_ID);

    expect(relay.requests.every((r) => r.authorization === undefined)).toBe(true);
    expect(relay.records.size).toBe(0);
  });
});

describe('an account set up without a secret', () => {
  it('changes to an id with one, and ends the old registration once that is verified', async () => {
    await setUpWithoutSecret();

    expect(await setup()).toEqual({ subscriptionId: 'sub-1', verified: true });

    const id = (await inUse())!;
    expect(id).not.toBe(OLD_ID);
    expect(relay.records.get(id)?.secret).toBeTruthy();
    expect([...relay.records.keys()]).toEqual([id]);
    expect(server.subs.map((s) => s.deviceClientId)).toEqual([id]);
    expect(await AsyncStorage.getItem(SUB_KEY)).toBe('sub-1');
    // The old id is never registered with a secret.
    const old = relay.requests.filter((r) => r.body?.subscriptionId === OLD_ID);
    expect(old.length).toBeGreaterThan(0);
    expect(old.every((r) => r.body?.secret === undefined)).toBe(true);

    // Both ids go by one label, which says nothing about whose they are.
    const labels = new Set(relay.requests.flatMap((r) => (r.path === '/api/push/register' ? [r.body?.accountLabel] : [])));
    expect(labels.size).toBe(1);
    expect([...labels][0]).toMatch(/^[A-Za-z0-9_-]{22}$/);

    // Once: the next run renews the registration it finds.
    expect(await setup()).toEqual({ subscriptionId: 'sub-1', verified: true });
    expect(createPushSubscription).toHaveBeenCalledTimes(1);
  });

  it('keeps the old registration working when the change fails, and tries again next time', async () => {
    await setUpWithoutSecret();
    server.refusal = new JMAPSetError('overQuota', 'There are too many push subscriptions.');

    expect(await setup()).toEqual({ subscriptionId: 'old', verified: true });

    expect(await inUse()).toBe(OLD_ID);
    expect(await AsyncStorage.getItem(SUB_KEY)).toBe('old');
    expect(server.subs.map((s) => s.id)).toEqual(['old']);
    expect([...relay.records.keys()]).toEqual([OLD_ID]);

    server.refusal = null;
    expect((await setup()).subscriptionId).toBe('sub-1');
    expect(await inUse()).not.toBe(OLD_ID);
  });
});

describe('a relay that refuses the registration', () => {
  it('gets a new id when it has the id from before it knew secrets', async () => {
    relay.knowsSecrets = false;
    await setup();
    const before = (await inUse())!;
    relay.knowsSecrets = true;

    expect((await setup()).verified).toBe(true);

    const id = (await inUse())!;
    expect(id).not.toBe(before);
    expect(relay.records.get(id)?.secret).toBeTruthy();
    expect([...relay.records.keys()]).toEqual([id]);
    expect(server.subs.map((s) => s.deviceClientId)).toEqual([id]);
  });

  it("gets a new id when another phone holds the one in use, whose registration stays", async () => {
    const shared = 'b'.repeat(64);
    await setUpWithoutSecret(shared);
    relay.records.set(shared, { secret: 'x'.repeat(43), code: null });

    expect((await setup()).subscriptionId).toBe('sub-1');

    const id = (await inUse())!;
    expect(id).not.toBe(shared);
    expect([...relay.records.keys()].sort()).toEqual([shared, id].sort());
    expect(server.subs.map((s) => s.id)).toEqual(['old', 'sub-1']);
  });
});
