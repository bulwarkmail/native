import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const { mockState, responseListeners } = vi.hoisted(() => ({
  mockState: {
    lastResponse: vi.fn(),
    getToken: vi.fn<() => Promise<string>>(async () => 'fcm-token'),
    getDistributors: vi.fn<() => Promise<string[]>>(async () => []),
    copySensitive: vi.fn<(v: string) => Promise<void>>(async () => undefined),
  },
  responseListeners: [] as Array<(response: unknown) => void>,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android', Version: 30, select: <T,>(s: { default?: T; android?: T; ios?: T }) => s.android ?? s.default },
  NativeModules: {
    BulwarkFcm: {
      getToken: () => mockState.getToken(),
      deleteToken: vi.fn(async () => undefined),
      forgetNotifiedIds: vi.fn(async () => undefined),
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
    addListener() {
      return { remove: () => undefined };
    }
  },
  PermissionsAndroid: { RESULTS: { GRANTED: 'granted' }, request: vi.fn(async () => 'granted') },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove: () => undefined }) },
  Linking: { openURL: async () => undefined },
}));

vi.mock('expo-notifications', () => ({
  getLastNotificationResponseAsync: () => mockState.lastResponse(),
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

  it('opens Reply for the shown message on iOS at launch and while running and hides unhandled actions', async () => {
    (Platform as { OS: string }).OS = 'ios';
    await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ 'user@mail.example.org': 'c' }));
    const response = (identifier: string) => ({
      actionIdentifier: 'REPLY',
      notification: { request: { identifier, content: { data: { kind: 'jmap-email-push', accountId: 'c', emailId: 'e1' } } } },
    });
    const reply = { accountId: 'user@mail.example.org', emailId: 'e1', action: 'reply' };
    mockState.lastResponse.mockResolvedValue(response('cold'));
    expect(await getInitialNotificationTap()).toMatchObject(reply);
    expect(await getInitialNotificationTap()).toBeNull();

    const onTap = vi.fn();
    const unsub = addNotificationTapListener(onTap);
    responseListeners[0](response('warm'));
    await vi.waitFor(() => expect(onTap).toHaveBeenCalledWith(expect.objectContaining(reply)));
    unsub();

    const swift = fs.readFileSync(path.resolve(__dirname, '../../../plugins/ios-push/NotificationCategories.swift'), 'utf8');
    expect(swift).toContain('actions: [reply]');
    expect(swift).toContain('actions: [copyCode]');
    expect(swift).not.toContain('ARCHIVE');
    expect(swift).not.toContain('MARK_READ');
    expect(swift).not.toContain('DELETE');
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
});
