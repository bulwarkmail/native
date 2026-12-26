import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockState, responseListeners, nativeListeners } = vi.hoisted(() => ({
  mockState: {
    getToken: vi.fn<() => Promise<string>>(async () => 'fcm-token'),
    getDistributors: vi.fn<() => Promise<string[]>>(async () => []),
    copySensitive: vi.fn<(v: string) => Promise<void>>(async () => undefined),
    lastResponse: null as unknown,
    pendingTap: null as unknown,
    handleNotificationAction: vi.fn<(data: unknown) => Promise<boolean>>(async () => true),
  },
  responseListeners: [] as Array<(response: unknown) => void>,
  nativeListeners: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android', Version: 30, select: <T,>(s: { default?: T; android?: T; ios?: T }) => s.android ?? s.default },
  NativeModules: {
    BulwarkFcm: {
      getToken: () => mockState.getToken(),
      deleteToken: vi.fn(async () => undefined),
      forgetNotifiedIds: vi.fn(async () => undefined),
      // Hands the tap over once, as NotificationTapStore.consume does.
      getInitialNotification: async () => {
        const tap = mockState.pendingTap;
        mockState.pendingTap = null;
        return tap;
      },
    },
    BulwarkUnifiedPush: {
      getDistributors: () => mockState.getDistributors(),
      getSavedDistributor: vi.fn(async () => null),
      getAckDistributor: vi.fn(async () => null),
      saveDistributor: vi.fn(async () => undefined),
      register: vi.fn(async () => undefined),
      unregister: vi.fn(async () => undefined),
      getEndpoint: vi.fn(async () => null),
    },
    BulwarkIosClipboard: {
      copySensitive: (v: string) => mockState.copySensitive(v),
    },
  },
  NativeEventEmitter: class {
    addListener(name: string, listener: (payload: unknown) => void) {
      nativeListeners.set(name, listener);
      return { remove: () => { nativeListeners.delete(name); } };
    }
  },
  PermissionsAndroid: { RESULTS: { GRANTED: 'granted' }, request: vi.fn(async () => 'granted') },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove: () => undefined }) },
  Linking: { openURL: async () => undefined },
}));

vi.mock('../push-background-task', () => ({
  handleNotificationAction: (data: unknown) => mockState.handleNotificationAction(data),
}));

vi.mock('expo-notifications', () => ({
  getLastNotificationResponseAsync: async () => mockState.lastResponse,
  DEFAULT_ACTION_IDENTIFIER: 'expo.modules.notifications.actions.DEFAULT',
  getPermissionsAsync: vi.fn(async () => ({ granted: true })),
  requestPermissionsAsync: vi.fn(async () => ({ granted: true })),
  addNotificationResponseReceivedListener: (cb: (response: unknown) => void) => {
    responseListeners.push(cb);
    return { remove: () => { const i = responseListeners.indexOf(cb); if (i >= 0) responseListeners.splice(i, 1); } };
  },
}));

vi.mock('../../api/jmap-client', () => ({
  storedCredentialsKey: async (id: string) => `jmap_credentials__${id}`,
  JMAPClient: class {},
  jmapClient: {
    isConnected: false,
    username: 'alice',
    serverUrl: 'https://mail.example.com',
    accountId: 'jmap-primary',
    currentSession: null,
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { addNotificationTapListener, getInitialNotificationTap, PushSetupError, setupPushNotifications } from '../push-notifications';

describe('push M4 actions and Play Services error', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    responseListeners.length = 0;
    await AsyncStorage.clear();
    (Platform as { OS: string }).OS = 'android';
    mockState.getToken.mockResolvedValue('fcm-token');
    mockState.getDistributors.mockResolvedValue([]);
    mockState.lastResponse = null;
    mockState.pendingTap = null;
    mockState.handleNotificationAction.mockResolvedValue(true);
  });

  afterEach(() => {
    (Platform as { OS: string }).OS = 'android';
  });

  it('formats MISSING_INSTANCEID_SERVICE cleanly without exposing raw error codes', async () => {
    mockState.getToken.mockRejectedValue(new Error('java.io.IOException: MISSING_INSTANCEID_SERVICE'));
    mockState.getDistributors.mockResolvedValue([]);
    await expect(setupPushNotifications({ relayBaseUrl: 'https://relay.example.com' }))
      .rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(PushSetupError);
        const msg = (err as Error).message;
        expect(msg).not.toContain('MISSING_INSTANCEID_SERVICE');
        expect(msg).toMatch(/Google Play services/i);
        expect(msg).toMatch(/UnifiedPush/i);
        return true;
      });
  });

  it('copies verification code on iOS COPY_CODE action without opening the message', async () => {
    (Platform as { OS: string }).OS = 'ios';
    const onTap = vi.fn();
    const unsub = addNotificationTapListener(onTap);

    responseListeners[0]({
      actionIdentifier: 'COPY_CODE',
      notification: {
        request: {
          identifier: 'n1',
          content: { data: { body: { verificationCode: '739154', emailId: 'e1' } } },
        },
      },
    });
    await Promise.resolve();
    expect(mockState.copySensitive).toHaveBeenCalledWith('739154');
    expect(onTap).not.toHaveBeenCalled();

    responseListeners[0]({
      actionIdentifier: 'COPY_CODE',
      notification: {
        request: {
          identifier: 'n2',
          content: { data: { verificationCode: '123456', emailId: 'e2' } },
        },
      },
    });
    await Promise.resolve();
    expect(mockState.copySensitive).toHaveBeenCalledWith('123456');
    expect(onTap).not.toHaveBeenCalled();

    unsub();
  });

  it('opens an Android tap that came while the app ran once, not again when its screen is rebuilt', async () => {
    const tap = { emailId: 'e1', threadId: 't1', accountId: 'alice@mail.example.com' };
    const onTap = vi.fn();
    const unsub = addNotificationTapListener(onTap);
    // MainActivity.onNewIntent: kept for a cold start and sent as an event.
    mockState.pendingTap = tap;
    nativeListeners.get('fcm:notificationTap')?.(tap);
    expect(onTap.mock.calls).toEqual([[tap]]);
    unsub();
    expect(await getInitialNotificationTap()).toBeNull();
  });

  describe('the buttons of an iOS mail notification', () => {
    const LOCAL = 'alice@mail.example.com';
    const press = (actionIdentifier: string, identifier = 'n1') => ({
      actionIdentifier,
      notification: {
        request: {
          identifier,
          content: { data: { kind: 'jmap-email-push', accountId: 'c', accountLabel: 'alice', emailIds: ['e1'], emailId: 'e1', threadId: 't1' } },
        },
      },
    });

    beforeEach(async () => {
      (Platform as { OS: string }).OS = 'ios';
      await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'c' }));
    });

    it.each([
      ['ARCHIVE', 'archive'],
      ['MARK_READ', 'markRead'],
      ['DELETE', 'delete'],
    ])('%s changes the message in its account and opens nothing', async (identifier, action) => {
      const onTap = vi.fn();
      const unsub = addNotificationTapListener(onTap);
      responseListeners[0](press(identifier));
      await vi.waitFor(() => expect(mockState.handleNotificationAction).toHaveBeenCalled());
      expect(mockState.handleNotificationAction.mock.calls).toEqual([
        [{ action, emailId: 'e1', accountId: LOCAL, jmapAccountId: 'c' }],
      ]);
      expect(onTap).not.toHaveBeenCalled();
      unsub();
    });

    it('tries a change that failed once more', async () => {
      mockState.handleNotificationAction.mockResolvedValue(false);
      const unsub = addNotificationTapListener(vi.fn());
      responseListeners[0](press('ARCHIVE'));
      await vi.waitFor(() => expect(mockState.handleNotificationAction).toHaveBeenCalledTimes(2));
      unsub();
    });

    it('Reply opens a reply to the message, also when it started the app', async () => {
      const reply = { emailId: 'e1', threadId: 't1', accountId: LOCAL, jmapAccountId: 'c', action: 'reply' };
      const onTap = vi.fn();
      const unsub = addNotificationTapListener(onTap);
      responseListeners[0](press('REPLY'));
      await vi.waitFor(() => expect(onTap).toHaveBeenCalledWith(reply));
      unsub();

      mockState.lastResponse = press('REPLY', 'n2');
      expect(await getInitialNotificationTap()).toEqual(reply);
    });

    it('carries out a button that started the app once', async () => {
      mockState.lastResponse = press('DELETE');
      expect(await getInitialNotificationTap()).toBeNull();
      await vi.waitFor(() => expect(mockState.handleNotificationAction).toHaveBeenCalledTimes(1));
      expect(await getInitialNotificationTap()).toBeNull();
      expect(mockState.handleNotificationAction).toHaveBeenCalledTimes(1);
    });
  });
});
