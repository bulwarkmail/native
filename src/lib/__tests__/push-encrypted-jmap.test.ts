// Encrypted JMAP push subscription negotiation against servers that mandate
// RFC 8291 keys (Fastmail), across UnifiedPush, FCM and APNs.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { PLATFORM_STATE, IOS_TOKEN, DETACHED_SERVERS } = vi.hoisted(() => ({
  PLATFORM_STATE: { OS: 'android' as 'android' | 'ios', Version: 30 },
  IOS_TOKEN: { value: 'ab'.repeat(32) },
  DETACHED_SERVERS: new Map<string, { username: string; accountId: string; request: (...args: any[]) => Promise<any> }>(),
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() { return PLATFORM_STATE.OS; },
    get Version() { return PLATFORM_STATE.Version; },
    select: <T,>(s: { default?: T; android?: T; ios?: T }) =>
      (PLATFORM_STATE.OS === 'ios' ? s.ios : s.android) ?? s.default,
  },
  NativeModules: {
    BulwarkFcm: {
      getToken: vi.fn(async () => 'fcm-token-xyz-0123456789'),
      deleteToken: vi.fn(async () => undefined),
      forgetNotifiedIds: vi.fn(async () => undefined),
    },
    BulwarkUnifiedPush: {
      getDistributors: vi.fn(async () => ['io.heckel.ntfy']),
      getSavedDistributor: vi.fn(async () => 'io.heckel.ntfy'),
      getAckDistributor: vi.fn(async () => 'io.heckel.ntfy'),
      saveDistributor: vi.fn(async () => undefined),
      register: vi.fn(async () => undefined),
      unregister: vi.fn(async () => undefined),
      getEndpoint: vi.fn(async () => ({
        url: 'https://ntfy.sh/upAbCdEf?up=1',
        p256dh: 'B'.repeat(87),
        auth: 'a'.repeat(22),
      })),
    },
  },
  NativeEventEmitter: class {
    addListener() { return { remove: () => undefined }; }
  },
  PermissionsAndroid: { RESULTS: { GRANTED: 'granted' }, request: vi.fn(async () => 'granted') },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove: () => undefined }) },
  Linking: { openURL: async () => undefined },
}));

vi.mock('expo-notifications', () => ({
  getPermissionsAsync: vi.fn(async () => ({ granted: true })),
  requestPermissionsAsync: vi.fn(async () => ({ granted: true })),
  getDevicePushTokenAsync: vi.fn(async () => ({ data: IOS_TOKEN.value })),
  getLastNotificationResponseAsync: vi.fn(async () => null),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: () => undefined })),
  DEFAULT_ACTION_IDENTIFIER: 'default',
}));

vi.mock('../ios-push-shared', () => ({
  apnsEnvironment: () => 'production' as const,
  writeIosPushAccount: vi.fn(async () => undefined),
  removeIosPushAccount: vi.fn(async () => undefined),
}));

vi.mock('../../api/jmap-client', () => ({
  possibleCredentialsKeys: (id: string) => [`jmap_credentials__${id}`],
  jmapClient: {
    username: 'alice@fastmail.example',
    serverUrl: 'https://api.fastmail.com',
    isConnected: true,
    accountId: 'u-fastmail',
    currentSession: { capabilities: { 'urn:ietf:params:jmap:core': {} } },
    request: vi.fn(),
    hasCapability: vi.fn(() => false),
  },
  JMAPClient: class {
    private loaded: { username: string; accountId: string; request: (...args: any[]) => Promise<any> } | null = null;
    async loadAccount(id: string) {
      this.loaded = DETACHED_SERVERS.get(id) ?? {
        username: 'alice@fastmail.example',
        accountId: 'u-fastmail',
        request: async () => ({ methodResponses: [] }),
      };
      return true;
    }
    reset() {}
    get username() { return this.loaded?.username ?? 'alice@fastmail.example'; }
    get accountId() { return this.loaded?.accountId ?? 'u-fastmail'; }
    get currentSession() { return { capabilities: { 'urn:ietf:params:jmap:core': {} } }; }
    hasCapability() { return false; }
    async request(...args: any[]) { return this.loaded ? this.loaded.request(...args) : { methodResponses: [] }; }
  },
  storedCredentialsKey: vi.fn(async (id: string) => `cred:${id}`),
}));

vi.mock('../../api/email', () => ({
  getMailboxes: vi.fn(async () => [{ id: 'inbox', role: 'inbox', accountId: 'u-fastmail' }]),
  getSharedMailboxes: vi.fn(async () => []),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { jmapClient } from '../../api/jmap-client';
import {
  deviceClientIdKey,
  disablePushForAccount,
  enablePushFromSettings,
  forgetPushServerState,
  getStoredRelayBaseUrl,
  PushSetupError,
  renewOtherPushAccounts,
  resyncPushNotifications,
  setStoredPushTransport,
  setupPushNotifications,
  teardownPushNotificationsForAccount,
} from '../push-notifications';
import { generateAccountId } from '../account-utils';

const RELAY_NEW = 'https://relay-new.example.org';
const RELAY_OLD = 'https://relay-old.example.org';
const RELAY_TWO = 'https://relay-two.example.org';

const KEYS_A = {
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
};
const KEYS_B = {
  p256dh: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  auth: 'DGv6ra1nlYgDCS1FRnbzlw',
};

const FASTMAIL_ACCOUNT = generateAccountId('alice@fastmail.example', 'https://api.fastmail.com');
const STALWART_ACCOUNT = generateAccountId('bob@stalwart.example', 'https://mail.stalwart.example');

interface FakeSub {
  id: string;
  deviceClientId: string;
  url: string;
  keys: { p256dh: string; auth: string } | null;
  expires: string;
  types: string[];
  verified: boolean;
}

/**
 * In-memory JMAP server that speaks PushSubscription/get and /set. When
 * `requireKeys` is true, it refuses keyless creates with Fastmail's exact
 * SetError from bulwarkmail/native#345.
 */
function makeFakeJmapServer(options: { requireKeys?: boolean; refuseKeys?: boolean; failDestroyOnce?: Set<string> }) {
  let seq = 0;
  const subs = new Map<string, FakeSub>();
  const createPayloads: Array<Record<string, unknown>> = [];
  const destroyed: string[] = [];
  const failOnce = options.failDestroyOnce ?? new Set<string>();

  const handleRequest = vi.fn(async (calls: Array<[string, Record<string, any>, string]>) => {
    const methodResponses = calls.map(([method, args, callId]) => {
      if (method === 'PushSubscription/get') {
        const list = [...subs.values()].map(({ id, deviceClientId, expires, types }) => ({
          id,
          deviceClientId,
          expires,
          types,
        }));
        return [method, { list }, callId];
      }
      if (method === 'PushSubscription/set') {
        if (args.create?.new) {
          const payload = args.create.new as Record<string, any>;
          createPayloads.push(payload);
          if (options.requireKeys && (!payload.keys || !payload.keys.p256dh || !payload.keys.auth)) {
            return [method, {
              notCreated: {
                new: {
                  type: 'invalidProperties',
                  properties: ['keys'],
                  description: "Field 'keys' in 'pushSubscription' is not valid: keys must be present — Web Push delivery is always encrypted (RFC 8291)",
                },
              },
            }, callId];
          }
          if (options.refuseKeys && payload.keys) {
            return [method, {
              notCreated: {
                new: {
                  type: 'invalidProperties',
                  properties: ['keys'],
                  description: 'keys are not supported by this server',
                },
              },
            }, callId];
          }
          const id = `sub-${++seq}`;
          const expires = new Date(Date.now() + 7 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
          subs.set(id, {
            id,
            deviceClientId: payload.deviceClientId,
            url: payload.url,
            keys: payload.keys ?? null,
            expires,
            types: payload.types,
            verified: false,
          });
          return [method, { created: { new: { id, expires } } }, callId];
        }
        if (args.update) {
          const updated: Record<string, null> = {};
          for (const [id, patch] of Object.entries<Record<string, any>>(args.update)) {
            const sub = subs.get(id);
            if (!sub) return [method, { notUpdated: { [id]: { type: 'notFound' } } }, callId];
            if (patch.verificationCode) sub.verified = true;
            if (patch.expires) sub.expires = new Date(Date.now() + 7 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
            updated[id] = null;
          }
          return [method, { updated }, callId];
        }
        if (args.destroy) {
          const done: string[] = [];
          const notDestroyed: Record<string, { type: string; description: string }> = {};
          for (const id of args.destroy as string[]) {
            if (failOnce.delete(id)) {
              notDestroyed[id] = { type: 'serverFail', description: 'transient destroy error' };
            } else {
              subs.delete(id);
              destroyed.push(id);
              done.push(id);
            }
          }
          return [
            method,
            {
              ...(done.length > 0 ? { destroyed: done } : {}),
              ...(Object.keys(notDestroyed).length > 0 ? { notDestroyed } : {}),
            },
            callId,
          ];
        }
      }
      return ['error', { type: 'unknownMethod' }, callId];
    });
    return { methodResponses };
  });

  return { subs, createPayloads, destroyed, handleRequest };
}

function installRelayFetch(
  keysByBase: Record<string, { p256dh: string; auth: string } | null>,
  opts?: { onVerifyPoll?: () => Promise<string> },
) {
  const registeredRoutes: string[] = [];
  const events: Array<{ method: string; url: string }> = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    events.push({ method, url });
    const base = Object.keys(keysByBase).find((b) => url.startsWith(b));
    if (url.includes('/api/push/vapid-public-key')) {
      return { ok: true, status: 200, json: async () => ({ publicKey: 'VAPID' }) } as Response;
    }
    if (url.includes('/api/push/register') && init?.method === 'POST') {
      registeredRoutes.push(url);
      const jmapKeys = base ? keysByBase[base] : null;
      const body = jmapKeys ? { ok: true, jmapKeys } : { ok: true };
      return { ok: true, status: 200, json: async () => body } as Response;
    }
    if (url.includes('/api/push/register/') && init?.method === 'DELETE') {
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
    }
    if (url.includes('/api/push/verify/')) {
      const code = opts?.onVerifyPoll ? await opts.onVerifyPoll() : 'FM-VERIFY-123';
      return { ok: true, status: 200, json: async () => ({ verificationCode: code }) } as Response;
    }
    if (url.includes('/api/push/active/')) {
      return { ok: false, status: 404, json: async () => ({ error: 'Unknown subscription' }) } as Response;
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return { registeredRoutes, events };
}

function selectAccount(username: string, serverUrl: string, accountId: string) {
  (jmapClient as any).username = username;
  (jmapClient as any).serverUrl = serverUrl;
  (jmapClient as any).accountId = accountId;
}

describe('encrypted JMAP push subscriptions (Fastmail)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await AsyncStorage.clear();
    DETACHED_SERVERS.clear();
    PLATFORM_STATE.OS = 'android';
    PLATFORM_STATE.Version = 30;
    selectAccount('alice@fastmail.example', 'https://api.fastmail.com', 'u-fastmail');
  });

  it('tries keyless first on Fastmail, retries with relay keys, remembers it, and keeps Stalwart keyless with zero extra requests', async () => {
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A });

    // First setup on Fastmail: keyless refused -> retries with relay keys.
    const first = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(first.verified).toBe(true);
    expect(fastmail.createPayloads).toHaveLength(2);
    expect(fastmail.createPayloads[0].keys).toBeUndefined();
    expect(fastmail.createPayloads[1].keys).toEqual(KEYS_A);
    // RFC 8620 §1.4 normalized UTCDate (no fractional seconds).
    expect(fastmail.createPayloads[1].expires).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(fastmail.subs.get(first.subscriptionId)?.verified).toBe(true);

    // Renewal with the same relay keys reuses the subscription without recreating.
    const reused = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(reused.subscriptionId).toBe(first.subscriptionId);
    expect(fastmail.createPayloads).toHaveLength(2);

    // Later recreation goes straight with keys on the first try.
    const recreated = await setupPushNotifications({ relayBaseUrl: RELAY_NEW, forceRecreate: true });
    expect(recreated.verified).toBe(true);
    expect(fastmail.createPayloads).toHaveLength(3);
    expect(fastmail.createPayloads[2].keys).toEqual(KEYS_A);

    // Separate Stalwart account on the same phone stays keyless with one create call.
    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    const stalwart = makeFakeJmapServer({ requireKeys: false });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(stalwart.handleRequest);
    const stalwartRes = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(stalwartRes.verified).toBe(true);
    expect(stalwart.createPayloads).toHaveLength(1);
    expect(stalwart.createPayloads[0].keys).toBeUndefined();
    expect(STALWART_ACCOUNT).not.toBe(FASTMAIL_ACCOUNT);
  });

  it('tells the user to update an older relay that returns no keys, and rolls back a failed relay move', async () => {
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_OLD]: null, [RELAY_NEW]: KEYS_A });

    // Older relay from scratch: plain actionable message.
    const err = await setupPushNotifications({ relayBaseUrl: RELAY_OLD }).catch((e) => e);
    expect(err).toBeInstanceOf(PushSetupError);
    expect(err.phase).toBe('relay');
    expect(err.message).toBe(
      "This mail server only sends encrypted notifications, and your relay can't read them yet. Update the relay.",
    );

    // Working on the new relay, then trying to switch to the older relay: fails and rolls back.
    const ok = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(ok.verified).toBe(true);
    const moved = await enablePushFromSettings({ relayBaseUrl: RELAY_OLD, forceRecreate: true });
    expect(moved.error).toBeInstanceOf(PushSetupError);
    expect((moved.error as Error).message).toBe(
      "This mail server only sends encrypted notifications, and your relay can't read them yet. Update the relay.",
    );
    expect(moved.relayBaseUrl).toBe(RELAY_NEW);
    expect(await getStoredRelayBaseUrl()).toBe(RELAY_NEW);
  });

  it('replaces the subscription when the relay key changes or the user moves to another new relay', async () => {
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A, [RELAY_TWO]: KEYS_B });

    const first = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(first.verified).toBe(true);

    // Relay rotates/loses its record and hands back KEYS_B -> app replaces the subscription even without forceRecreate.
    installRelayFetch({ [RELAY_NEW]: KEYS_B, [RELAY_TWO]: KEYS_B });
    const rotated = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(rotated.subscriptionId).not.toBe(first.subscriptionId);
    expect(fastmail.createPayloads.at(-1)?.keys).toEqual(KEYS_B);
    expect(fastmail.destroyed).toContain(first.subscriptionId);
  });

  it('works across UnifiedPush, FCM and APNs', async () => {
    for (const transport of ['unifiedpush', 'fcm', 'apns'] as const) {
      await AsyncStorage.clear();
      const fastmail = makeFakeJmapServer({ requireKeys: true });
      (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
      const { registeredRoutes } = installRelayFetch({ [RELAY_NEW]: KEYS_A });

      if (transport === 'apns') {
        PLATFORM_STATE.OS = 'ios';
      } else {
        PLATFORM_STATE.OS = 'android';
        await setStoredPushTransport(transport);
      }

      const res = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
      expect(res.verified).toBe(true);
      expect(fastmail.createPayloads).toHaveLength(2);
      expect(fastmail.createPayloads[1].keys).toEqual(KEYS_A);

      const expectedSuffix = transport === 'apns'
        ? '/api/push/register/apns'
        : transport === 'unifiedpush'
          ? '/api/push/register/unifiedpush'
          : '/api/push/register';
      expect(registeredRoutes.at(-1)).toBe(RELAY_NEW + expectedSuffix);
    }
  });

  it('clears remembered key state on sign-out teardown and server change', async () => {
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A });

    await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    await teardownPushNotificationsForAccount(FASTMAIL_ACCOUNT);

    // After teardown the account probes keyless again first.
    fastmail.createPayloads.length = 0;
    await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(fastmail.createPayloads).toHaveLength(2);
    expect(fastmail.createPayloads[0].keys).toBeUndefined();
    expect(fastmail.createPayloads[1].keys).toEqual(KEYS_A);

    // forgetPushServerState also clears remembered key state.
    await forgetPushServerState(FASTMAIL_ACCOUNT);
    fastmail.createPayloads.length = 0;
    await setupPushNotifications({ relayBaseUrl: RELAY_NEW, forceRecreate: true });
    expect(fastmail.createPayloads).toHaveLength(2);
    expect(fastmail.createPayloads[0].keys).toBeUndefined();
  });

  it('forgets requiresKeys when a keyless subscription succeeds and when the server refuses keys', async () => {
    // Seed an account that previously needed keys.
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A, [RELAY_OLD]: null });
    await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(await AsyncStorage.getItem(`push:requiresKeys:v1:${FASTMAIL_ACCOUNT}`)).toBe('1');

    // Case 1: server now accepts keyless subscriptions and the user recreates on an older relay -> forgets requiresKeys.
    const plainServer = makeFakeJmapServer({ requireKeys: false });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(plainServer.handleRequest);
    const plainRes = await setupPushNotifications({ relayBaseUrl: RELAY_OLD, forceRecreate: true });
    expect(plainRes.verified).toBe(true);
    expect(plainServer.createPayloads).toHaveLength(1);
    expect(plainServer.createPayloads[0].keys).toBeUndefined();
    expect(await AsyncStorage.getItem(`push:requiresKeys:v1:${FASTMAIL_ACCOUNT}`)).toBeNull();
    expect(await AsyncStorage.getItem(`push:subscriptionKeys:v1:${FASTMAIL_ACCOUNT}`)).toBeNull();

    // Case 2: requiresKeys is remembered, but the server now refuses `keys` -> forgets requiresKeys and retries keyless.
    await AsyncStorage.setItem(`push:requiresKeys:v1:${FASTMAIL_ACCOUNT}`, '1');
    const refusingServer = makeFakeJmapServer({ refuseKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(refusingServer.handleRequest);
    const retried = await setupPushNotifications({ relayBaseUrl: RELAY_NEW, forceRecreate: true });
    expect(retried.verified).toBe(true);
    expect(refusingServer.createPayloads).toHaveLength(2);
    expect(refusingServer.createPayloads[0].keys).toEqual(KEYS_A);
    expect(refusingServer.createPayloads[1].keys).toBeUndefined();
    expect(await AsyncStorage.getItem(`push:requiresKeys:v1:${FASTMAIL_ACCOUNT}`)).toBeNull();

    // Next recreate goes straight keyless without sending keys first.
    refusingServer.createPayloads.length = 0;
    await setupPushNotifications({ relayBaseUrl: RELAY_NEW, forceRecreate: true });
    expect(refusingServer.createPayloads).toHaveLength(1);
    expect(refusingServer.createPayloads[0].keys).toBeUndefined();
  });

  it('recovers an inactive encrypted account in renewOtherPushAccounts when the relay lost its key', async () => {
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A });

    // Set up encrypted push while Fastmail is on screen.
    const first = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(first.verified).toBe(true);
    expect(fastmail.subs.get(first.subscriptionId)?.keys).toEqual(KEYS_A);

    // User switches to another account (Stalwart) so Fastmail is now off-screen.
    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    DETACHED_SERVERS.set(FASTMAIL_ACCOUNT, {
      username: 'alice@fastmail.example',
      accountId: 'u-fastmail',
      request: fastmail.handleRequest,
    });

    // While keys still match, renewOtherPushAccounts does NOT recreate the subscription.
    const createsBefore = fastmail.createPayloads.length;
    await renewOtherPushAccounts();
    expect(fastmail.createPayloads).toHaveLength(createsBefore);

    // Relay loses the record and issues KEYS_B on the next daily confirmation -> renewOtherPushAccounts replaces & verifies it.
    const prevReg = JSON.parse((await AsyncStorage.getItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`))!);
    await AsyncStorage.setItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`, JSON.stringify({ ...prevReg, registeredAt: Date.now() - 25 * 3600_000 }));
    installRelayFetch({ [RELAY_NEW]: KEYS_B });
    await renewOtherPushAccounts();

    expect(fastmail.createPayloads).toHaveLength(createsBefore + 1);
    expect(fastmail.createPayloads.at(-1)?.keys).toEqual(KEYS_B);
    expect(fastmail.destroyed).toContain(first.subscriptionId);
    const newSubId = await AsyncStorage.getItem(`push:subscriptionId:v2:${FASTMAIL_ACCOUNT}`);
    expect(newSubId).toBeTruthy();
    expect(newSubId).not.toBe(first.subscriptionId);
    expect(fastmail.subs.get(newSubId!)?.verified).toBe(true);
    expect(JSON.parse((await AsyncStorage.getItem(`push:subscriptionKeys:v1:${FASTMAIL_ACCOUNT}`))!)).toEqual(KEYS_B);

    // A subsequent renewal sees matching KEYS_B and does not recreate again.
    await renewOtherPushAccounts();
    expect(fastmail.createPayloads).toHaveLength(createsBefore + 1);
  });

  it('keeps the live relay record on a failed move to an alias URL of the same relay, and deletes only unused relays', async () => {
    const RELAY_ALIAS = 'https://relay-alias.example.org';
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    const { events } = installRelayFetch({
      [RELAY_NEW]: KEYS_A,
      [RELAY_ALIAS]: KEYS_A,
      [RELAY_TWO]: KEYS_B,
    });

    const first = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(first.verified).toBe(true);

    // Mail server refuses the new URL on PushSubscription/set create.
    const refuseNewUrl = vi.fn(async (calls: Array<[string, Record<string, any>, string]>) => {
      if (calls.some(([m, a]) => m === 'PushSubscription/set' && a.create?.new)) {
        return {
          methodResponses: calls.map(([m, , cid]) => [
            m,
            { notCreated: { new: { type: 'invalidProperties', properties: ['url'], description: 'refused' } } },
            cid,
          ]),
        };
      }
      return fastmail.handleRequest(calls);
    });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(refuseNewUrl);

    // Move to alias of the SAME relay (returns KEYS_A): restores previous relay and sends NO DELETE.
    events.length = 0;
    const aliasMove = await enablePushFromSettings({ relayBaseUrl: RELAY_ALIAS, forceRecreate: true });
    expect(aliasMove.error).toBeInstanceOf(PushSetupError);
    expect(await getStoredRelayBaseUrl()).toBe(RELAY_NEW);
    expect(events.filter((e) => e.method === 'DELETE')).toHaveLength(0);
    expect(events.some((e) => e.method === 'POST' && e.url.startsWith(RELAY_NEW))).toBe(true);

    // Move to a DIFFERENT relay (returns KEYS_B): restores previous relay FIRST, then DELETEs the unused relay.
    events.length = 0;
    const otherMove = await enablePushFromSettings({ relayBaseUrl: RELAY_TWO, forceRecreate: true });
    expect(otherMove.error).toBeInstanceOf(PushSetupError);
    expect(await getStoredRelayBaseUrl()).toBe(RELAY_NEW);
    const restoreIdx = events.findIndex((e) => e.method === 'POST' && e.url.startsWith(RELAY_NEW));
    const deleteIdx = events.findIndex((e) => e.method === 'DELETE' && e.url.startsWith(RELAY_TWO));
    expect(restoreIdx).toBeGreaterThan(-1);
    expect(deleteIdx).toBeGreaterThan(restoreIdx);
  });

  it('serializes overlapping renewOtherPushAccounts and foreground setupPushNotifications per account', async () => {
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A });

    const first = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(first.verified).toBe(true);

    // Switch to another account so Fastmail is renewed in the background.
    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    DETACHED_SERVERS.set(FASTMAIL_ACCOUNT, {
      username: 'alice@fastmail.example',
      accountId: 'u-fastmail',
      request: fastmail.handleRequest,
    });

    // Gate verification poll so two renewOtherPushAccounts runs and a foreground setup all overlap.
    let pollStarted!: () => void;
    const pollWaiting = new Promise<void>((r) => { pollStarted = r; });
    let releasePoll!: (code: string) => void;
    const pollResult = new Promise<string>((r) => { releasePoll = r; });
    installRelayFetch({ [RELAY_NEW]: KEYS_B }, {
      onVerifyPoll: async () => {
        pollStarted();
        return pollResult;
      },
    });

    const createsBefore = fastmail.createPayloads.length;
    const prevReg = JSON.parse((await AsyncStorage.getItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`))!);
    await AsyncStorage.setItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`, JSON.stringify({ ...prevReg, registeredAt: Date.now() - 25 * 3600_000 }));
    const renew1 = renewOtherPushAccounts();
    await pollWaiting;

    // Second background renew overlaps while the first waits for verification.
    const renew2 = renewOtherPushAccounts();
    // User switches back to Fastmail and foreground setup starts while background renew is still waiting.
    selectAccount('alice@fastmail.example', 'https://api.fastmail.com', 'u-fastmail');
    const foreground = setupPushNotifications({ relayBaseUrl: RELAY_NEW });

    releasePoll('FM-CODE-CONCURRENT');
    const [, , fgResult] = await Promise.all([renew1, renew2, foreground]);

    // Only ONE replacement subscription was created across all three overlapping callers.
    expect(fastmail.createPayloads).toHaveLength(createsBefore + 1);
    expect(fastmail.subs.size).toBe(1);
    const liveSub = [...fastmail.subs.values()][0];
    expect(liveSub.verified).toBe(true);
    expect(liveSub.keys).toEqual(KEYS_B);
    expect(fgResult).toEqual({ subscriptionId: liveSub.id, verified: true });
  });

  it('takes back the new subscription if push is turned off during renewOtherPushAccounts wait', async () => {
    const fastmail = makeFakeJmapServer({ requireKeys: true });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A });

    const first = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(first.verified).toBe(true);

    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    DETACHED_SERVERS.set(FASTMAIL_ACCOUNT, {
      username: 'alice@fastmail.example',
      accountId: 'u-fastmail',
      request: fastmail.handleRequest,
    });

    let pollStarted!: () => void;
    const pollWaiting = new Promise<void>((r) => { pollStarted = r; });
    let releasePoll!: (code: string) => void;
    const pollResult = new Promise<string>((r) => { releasePoll = r; });
    installRelayFetch({ [RELAY_NEW]: KEYS_B }, {
      onVerifyPoll: async () => {
        pollStarted();
        return pollResult;
      },
    });

    const prevReg = JSON.parse((await AsyncStorage.getItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`))!);
    await AsyncStorage.setItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`, JSON.stringify({ ...prevReg, registeredAt: Date.now() - 25 * 3600_000 }));
    const renew = renewOtherPushAccounts();
    await pollWaiting;

    // User disables push for Fastmail while renewPushAccount is waiting for the code.
    await disablePushForAccount(FASTMAIL_ACCOUNT);
    releasePoll('FM-CODE-AFTER-DISABLE');
    await renew;

    // Draft subscription was taken back without verifying or resurrecting AsyncStorage state.
    expect(fastmail.subs.size).toBe(0);
    expect(await AsyncStorage.getItem(`push:optedOut:v1:${FASTMAIL_ACCOUNT}`)).not.toBeNull();
    expect(await AsyncStorage.getItem(`push:subscriptionId:v2:${FASTMAIL_ACCOUNT}`)).toBeNull();
    expect(await AsyncStorage.getItem(`push:subscriptionKeys:v1:${FASTMAIL_ACCOUNT}`)).toBeNull();
  });

  it('records failed deletes in pendingDestroyKey and reaps device leftovers on the next renewal', async () => {
    const failOnce = new Set<string>();
    const fastmail = makeFakeJmapServer({ requireKeys: true, failDestroyOnce: failOnce });
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(fastmail.handleRequest);
    installRelayFetch({ [RELAY_NEW]: KEYS_A });

    const first = await setupPushNotifications({ relayBaseUrl: RELAY_NEW });
    expect(first.verified).toBe(true);
    const dcid = (await AsyncStorage.getItem(deviceClientIdKey(FASTMAIL_ACCOUNT)))!;
    expect(dcid).toBeTruthy();

    // Seed an unverified leftover subscription for this same deviceClientId on the server.
    fastmail.subs.set('sub-leftover', {
      id: 'sub-leftover',
      deviceClientId: dcid,
      url: `${RELAY_NEW}/api/push/jmap/${dcid}`,
      keys: KEYS_A,
      expires: new Date(Date.now() + 86400_000).toISOString(),
      types: ['EmailDelivery'],
      verified: false,
    });
    // Make destroying the old subscription fail once after replacement verifies.
    failOnce.add(first.subscriptionId);

    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    DETACHED_SERVERS.set(FASTMAIL_ACCOUNT, {
      username: 'alice@fastmail.example',
      accountId: 'u-fastmail',
      request: fastmail.handleRequest,
    });
    const prevReg = JSON.parse((await AsyncStorage.getItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`))!);
    await AsyncStorage.setItem(`push:relayRegistration:v1:${FASTMAIL_ACCOUNT}`, JSON.stringify({ ...prevReg, registeredAt: Date.now() - 25 * 3600_000 }));
    installRelayFetch({ [RELAY_NEW]: KEYS_B });

    await renewOtherPushAccounts();

    // Leftover was reaped before create, replacement is live, and the failed destroy was queued.
    expect(fastmail.destroyed).toContain('sub-leftover');
    expect(fastmail.subs.has('sub-leftover')).toBe(false);
    expect(fastmail.subs.has(first.subscriptionId)).toBe(true);
    expect(JSON.parse((await AsyncStorage.getItem(`push:pendingDestroy:v1:${FASTMAIL_ACCOUNT}`)) ?? '[]')).toEqual([
      first.subscriptionId,
    ]);

    // Next renewal drains pendingDestroyKey and deletes the old subscription from the server.
    await renewOtherPushAccounts();
    expect(fastmail.subs.has(first.subscriptionId)).toBe(false);
    expect(fastmail.subs.size).toBe(1);
    expect(await AsyncStorage.getItem(`push:pendingDestroy:v1:${FASTMAIL_ACCOUNT}`)).toBeNull();
  });

  it('recreates an unencrypted account subscription on its own resync after another account changed the relay URL', async () => {
    const stalwartA = makeFakeJmapServer({ requireKeys: false });
    const stalwartB = makeFakeJmapServer({ requireKeys: false });
    installRelayFetch({ [RELAY_OLD]: null, [RELAY_NEW]: null });

    // Set up account B on RELAY_OLD first.
    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(stalwartB.handleRequest);
    const subB1 = await setupPushNotifications({ relayBaseUrl: RELAY_OLD });
    expect(subB1.verified).toBe(true);
    expect(stalwartB.subs.get(subB1.subscriptionId)?.url).toContain(RELAY_OLD);

    // Set up account A on RELAY_OLD, then move the relay URL to RELAY_NEW from account A.
    selectAccount('alice@fastmail.example', 'https://api.fastmail.com', 'u-fastmail');
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(stalwartA.handleRequest);
    await setupPushNotifications({ relayBaseUrl: RELAY_OLD });
    await setupPushNotifications({ relayBaseUrl: RELAY_NEW, forceRecreate: true });

    // Background renewal registers B at RELAY_NEW without touching B's JMAP subscription.
    DETACHED_SERVERS.set(STALWART_ACCOUNT, {
      username: 'bob@stalwart.example',
      accountId: 'u-stalwart',
      request: stalwartB.handleRequest,
    });
    const bCreatesBeforeRenew = stalwartB.createPayloads.length;
    await renewOtherPushAccounts();
    expect(stalwartB.createPayloads).toHaveLength(bCreatesBeforeRenew);
    expect(stalwartB.subs.get(subB1.subscriptionId)?.url).toContain(RELAY_OLD);

    // Switching back to B and running its own resync (without forceRecreate) detects
    // that B's JMAP subscription still points at RELAY_OLD and replaces it on RELAY_NEW.
    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(stalwartB.handleRequest);
    const resynced = await resyncPushNotifications({ relayBaseUrl: RELAY_NEW });

    expect(resynced?.verified).toBe(true);
    expect(resynced?.subscriptionId).not.toBe(subB1.subscriptionId);
    expect(stalwartB.subs.has(subB1.subscriptionId)).toBe(false);
    expect(stalwartB.subs.get(resynced!.subscriptionId)?.url).toContain(RELAY_NEW);
  });

  it('backfills subscriptionRelay for an upgraded inactive account so a later relay move recreates its subscription on switch', async () => {
    const stalwartA = makeFakeJmapServer({ requireKeys: false });
    const stalwartB = makeFakeJmapServer({ requireKeys: false });
    installRelayFetch({ [RELAY_OLD]: null, [RELAY_NEW]: null });

    // Set up B and A on RELAY_OLD, then strip the new tracking keys on B to simulate an upgraded device.
    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(stalwartB.handleRequest);
    const subB1 = await setupPushNotifications({ relayBaseUrl: RELAY_OLD });
    await AsyncStorage.multiRemove([
      `push:subscriptionRelay:v1:${STALWART_ACCOUNT}`,
      `push:relayRegistration:v1:${STALWART_ACCOUNT}`,
    ]);

    selectAccount('alice@fastmail.example', 'https://api.fastmail.com', 'u-fastmail');
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(stalwartA.handleRequest);
    await setupPushNotifications({ relayBaseUrl: RELAY_OLD });

    // First launch after upgrade while still on RELAY_OLD: background renewal runs for inactive B.
    DETACHED_SERVERS.set(STALWART_ACCOUNT, {
      username: 'bob@stalwart.example',
      accountId: 'u-stalwart',
      request: stalwartB.handleRequest,
    });
    await renewOtherPushAccounts();

    // User changes the relay URL on A before ever switching to B, then background renewal runs on RELAY_NEW.
    await setupPushNotifications({ relayBaseUrl: RELAY_NEW, forceRecreate: true });
    await renewOtherPushAccounts();
    expect(stalwartB.subs.get(subB1.subscriptionId)?.url).toContain(RELAY_OLD);

    // Later the user switches to B: its own resync must replace the RELAY_OLD subscription with RELAY_NEW.
    selectAccount('bob@stalwart.example', 'https://mail.stalwart.example', 'u-stalwart');
    (jmapClient.request as ReturnType<typeof vi.fn>).mockImplementation(stalwartB.handleRequest);
    const resynced = await resyncPushNotifications({ relayBaseUrl: RELAY_NEW });

    expect(resynced?.verified).toBe(true);
    expect(resynced?.subscriptionId).not.toBe(subB1.subscriptionId);
    expect(stalwartB.subs.has(subB1.subscriptionId)).toBe(false);
    expect(stalwartB.subs.get(resynced!.subscriptionId)?.url).toContain(RELAY_NEW);
  });
});
