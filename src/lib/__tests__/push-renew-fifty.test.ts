import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { TOKEN, UP_ENDPOINT, COUNTS, SERVER_EXPIRES, LOAD_HOOK } = vi.hoisted(() => ({
  TOKEN: { value: 'fcm-token-initial' },
  UP_ENDPOINT: { url: 'https://ntfy.sh/up-initial', p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
  COUNTS: {
    loads: 0,
    jmapRequests: 0,
    inFlight: 0,
    maxInFlight: 0,
    relayPosts: 0,
    loadsByHost: new Map<string, number>(),
  },
  SERVER_EXPIRES: new Map<string, string>(),
  LOAD_HOOK: { fn: null as ((id: string) => Promise<boolean | undefined>) | null },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android', Version: 30, select: <T,>(s: { default?: T; android?: T }) => s.android ?? s.default },
  NativeModules: {
    BulwarkFcm: {
      getToken: vi.fn(async () => TOKEN.value),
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
      getEndpoint: vi.fn(async () => ({ ...UP_ENDPOINT })),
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

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    username: 'user0@example.org',
    serverUrl: 'https://mail.example.org',
    isConnected: true,
    accountId: 'jmap-0',
    currentSession: { capabilities: { 'urn:ietf:params:jmap:core': {} } },
  },
  JMAPClient: class {
    private id = '';
    get currentSession() { return { capabilities: { 'urn:ietf:params:jmap:core': {} }, apiUrl: 'https://mail.example.org/jmap/' }; }
    get username() { return this.id.split('@')[0] + '@example.org'; }
    get accountId() { return `jmap-${this.id}`; }
    async loadAccount(id: string) {
      this.id = id;
      COUNTS.loads += 1;
      const host = id.slice(id.lastIndexOf('@') + 1);
      COUNTS.loadsByHost.set(host, (COUNTS.loadsByHost.get(host) ?? 0) + 1);
      COUNTS.inFlight += 1;
      COUNTS.maxInFlight = Math.max(COUNTS.maxInFlight, COUNTS.inFlight);
      try {
        if (LOAD_HOOK.fn) {
          const override = await LOAD_HOOK.fn(id);
          if (override !== undefined) return override;
        }
        await new Promise((r) => setTimeout(r, 2));
        return true;
      } finally {
        COUNTS.inFlight -= 1;
      }
    }
    reset() {}
    async request(calls: Array<[string, Record<string, any>, string]>) {
      COUNTS.jmapRequests += 1;
      COUNTS.inFlight += 1;
      COUNTS.maxInFlight = Math.max(COUNTS.maxInFlight, COUNTS.inFlight);
      await new Promise((r) => setTimeout(r, 2));
      COUNTS.inFlight -= 1;
      const dcid = `dcid-${this.id}`.padEnd(32, '0');
      const methodResponses = calls.map(([name, args, callId]) => {
        if (name === 'PushSubscription/get') {
          const subId = args.ids?.[0] ?? 'sub-1';
          const expires = SERVER_EXPIRES.get(this.id) ?? new Date(Date.now() + 7 * 86400_000).toISOString();
          return [name, { list: [{ id: subId, deviceClientId: dcid, expires, types: ['EmailDelivery', 'Email'] }] }, callId];
        }
        if (name === 'PushSubscription/set') {
          if (args.create?.new) {
            const expires = new Date(Date.now() + 7 * 86400_000).toISOString();
            SERVER_EXPIRES.set(this.id, expires);
            return [name, { created: { new: { id: `sub-new-${this.id}`, expires } } }, callId];
          }
          if (args.update) {
            const target = Object.keys(args.update)[0];
            if (args.update[target].expires) {
              SERVER_EXPIRES.set(this.id, new Date(Date.now() + 7 * 86400_000).toISOString());
            }
            return [name, { updated: { [target]: null } }, callId];
          }
          if (args.destroy) {
            return [name, { destroyed: args.destroy }, callId];
          }
        }
        return [name, {}, callId];
      });
      return { methodResponses };
    }
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  deviceClientIdKey,
  renewOtherPushAccounts,
  setStoredPushTransport,
  setStoredRelayBaseUrl,
} from '../push-notifications';

const RELAY = 'https://relay.example.org';
const RELAY_NEW = 'https://relay-two.example.org';
const ACCOUNTS = Array.from({ length: 50 }, (_, i) => `user${i}@example.org@mail.example.org`);
const inDays = (days: number) => new Date(Date.now() + days * 86400_000).toISOString();

function resetCounts() {
  COUNTS.loads = 0;
  COUNTS.jmapRequests = 0;
  COUNTS.inFlight = 0;
  COUNTS.maxInFlight = 0;
  COUNTS.relayPosts = 0;
  COUNTS.loadsByHost.clear();
}

async function seedFiftyAccounts(expires: string | null) {
  await AsyncStorage.setItem('push:relayBaseUrl:v1', RELAY);
  await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify(ACCOUNTS));
  for (const acc of ACCOUNTS) {
    await AsyncStorage.setItem(`push:subscriptionId:v2:${acc}`, 'sub-1');
    await AsyncStorage.setItem(deviceClientIdKey(acc), `dcid-${acc}`.padEnd(32, '0'));
    if (expires) {
      await AsyncStorage.setItem(`push:subscriptionExpires:v1:${acc}`, expires);
      SERVER_EXPIRES.set(acc, expires);
    }
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  await AsyncStorage.clear();
  SERVER_EXPIRES.clear();
  LOAD_HOOK.fn = null;
  TOKEN.value = 'fcm-token-initial';
  UP_ENDPOINT.url = 'https://ntfy.sh/up-initial';
  resetCounts();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/api/push/register') && init?.method === 'POST') {
      COUNTS.relayPosts += 1;
      COUNTS.inFlight += 1;
      COUNTS.maxInFlight = Math.max(COUNTS.maxInFlight, COUNTS.inFlight);
      await new Promise((r) => setTimeout(r, 2));
      COUNTS.inFlight -= 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (String(url).includes('/api/push/verify/')) {
      return { ok: true, status: 200, json: async () => ({ verificationCode: 'code-123' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('renewOtherPushAccounts with 50 accounts', () => {
  it('skips unchanged accounts whose subscriptions are fresh on subsequent starts and account switches', async () => {
    // Initial run with unknown relay registration (e.g. upgraded device): registers once.
    await seedFiftyAccounts(inDays(7));
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(49);

    // Next start / account switch: nothing changed and subscriptions still have > 6 days left.
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(0);
    expect(COUNTS.loads).toBe(0);
    expect(COUNTS.jmapRequests).toBe(0);
  });

  it('re-registers with the relay on token or UnifiedPush endpoint rotation without hitting JMAP when subscriptions are fresh', async () => {
    await seedFiftyAccounts(inDays(7));
    await renewOtherPushAccounts();

    // FCM token rotates: relay gets all 49 registrations (bounded concurrency), JMAP gets 0.
    TOKEN.value = 'fcm-token-rotated';
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(49);
    expect(COUNTS.loads).toBe(0);
    expect(COUNTS.jmapRequests).toBe(0);
    expect(COUNTS.maxInFlight).toBeGreaterThan(1);
    expect(COUNTS.maxInFlight).toBeLessThanOrEqual(4);

    // Next start with the rotated token makes 0 requests again.
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(0);
    expect(COUNTS.jmapRequests).toBe(0);

    // Switching to UnifiedPush and rotating its endpoint address re-registers once, then quiets down.
    await setStoredPushTransport('unifiedpush');
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(49);

    UP_ENDPOINT.url = 'https://ntfy.sh/up-rotated';
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(49);
    expect(COUNTS.jmapRequests).toBe(0);

    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(0);
  });

  it('renews JMAP subscriptions after 5 days without opening the app (2 days left) without re-posting to the relay', async () => {
    await seedFiftyAccounts(inDays(7));
    await renewOtherPushAccounts();

    // Simulate 5 days passing with the app closed: 2 days remain on Stalwart's 7-day ceiling.
    const twoDaysLeft = inDays(2);
    for (const acc of ACCOUNTS) {
      await AsyncStorage.setItem(`push:subscriptionExpires:v1:${acc}`, twoDaysLeft);
      SERVER_EXPIRES.set(acc, twoDaysLeft);
    }

    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(0);
    expect(COUNTS.loads).toBe(49);
    // PushSubscription/get + (PushSubscription/set + PushSubscription/get) = 2 JMAP POSTs per account.
    expect(COUNTS.jmapRequests).toBe(98);
    expect(COUNTS.maxInFlight).toBeLessThanOrEqual(4);

    // Immediately afterwards, all 49 have 7 days left again -> 0 requests on the next start.
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(0);
    expect(COUNTS.loads).toBe(0);
    expect(COUNTS.jmapRequests).toBe(0);
  });

  it('renews when expiry is missing, re-confirms at the relay daily, and leaves subscriptions alone when only the relay URL changes', async () => {
    // Missing expiry -> renews on both relay and JMAP (when in doubt, renew).
    await seedFiftyAccounts(null);
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(49);
    expect(COUNTS.loads).toBe(49);

    // After 25 hours with fresh subscriptions, re-confirms at the relay without touching JMAP.
    const dayAgo = Date.now() - 25 * 60 * 60 * 1000;
    for (const acc of ACCOUNTS) {
      const raw = await AsyncStorage.getItem(`push:relayRegistration:v1:${acc}`);
      if (!raw) continue;
      await AsyncStorage.setItem(`push:relayRegistration:v1:${acc}`, JSON.stringify({ ...JSON.parse(raw), registeredAt: dayAgo }));
    }
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(49);
    expect(COUNTS.loads).toBe(0);
    expect(COUNTS.jmapRequests).toBe(0);

    // Relay URL changes -> registers on the new relay and leaves JMAP subscriptions alone
    // (each account's own resync replaces the subscription with its emailPush filter).
    await setStoredRelayBaseUrl(RELAY_NEW);
    resetCounts();
    await renewOtherPushAccounts();
    expect(COUNTS.relayPosts).toBe(49);
    expect(COUNTS.loads).toBe(0);
    expect(COUNTS.jmapRequests).toBe(0);
  });

  it('isolates push renewal per mail server and skips remaining accounts on a dead mail server', async () => {
    const dead = Array.from({ length: 10 }, (_, i) => `d${i}@example.org@dead.example.org`);
    const good = Array.from({ length: 5 }, (_, i) => `g${i}@example.org@good.example.org`);
    const twoDaysLeft = inDays(2);
    await AsyncStorage.setItem('push:relayBaseUrl:v1', RELAY);
    await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([...dead, ...good]));
    for (const acc of [...dead, ...good]) {
      await AsyncStorage.setItem(`push:subscriptionId:v2:${acc}`, 'sub-1');
      await AsyncStorage.setItem(deviceClientIdKey(acc), `dcid-${acc}`.padEnd(32, '0'));
      await AsyncStorage.setItem(`push:subscriptionExpires:v1:${acc}`, twoDaysLeft);
      await AsyncStorage.setItem(`push:relayRegistration:v1:${acc}`, JSON.stringify({
        relay: RELAY,
        targetHash: 'placeholder',
        registeredAt: Date.now(),
        accountLabel: acc,
      }));
      SERVER_EXPIRES.set(acc, twoDaysLeft);
    }

    let goodFinishedBeforeDead = false;
    let deadResolved = false;
    let goodCompleted = 0;
    LOAD_HOOK.fn = async (id: string) => {
      if (id.endsWith('@dead.example.org')) {
        await new Promise((r) => setTimeout(r, 80));
        deadResolved = true;
        const err = new Error('Server unreachable');
        err.name = 'NetworkError';
        throw err;
      }
      await new Promise((r) => setTimeout(r, 2));
      goodCompleted += 1;
      if (goodCompleted === good.length && !deadResolved) goodFinishedBeforeDead = true;
      return true;
    };

    resetCounts();
    await renewOtherPushAccounts();

    expect(goodFinishedBeforeDead).toBe(true);
    expect(COUNTS.loadsByHost.get('good.example.org')).toBe(5);
    expect(COUNTS.loadsByHost.get('dead.example.org')).toBeLessThanOrEqual(4);
  });
});
