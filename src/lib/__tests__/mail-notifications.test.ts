import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('expo-notifications', () => ({
  getPresentedNotificationsAsync: vi.fn(async () => []),
  dismissNotificationAsync: vi.fn(async () => undefined),
  getAllScheduledNotificationsAsync: vi.fn(async () => []),
  cancelScheduledNotificationAsync: vi.fn(async () => undefined),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { credentialsKey } from '../../api/jmap-client';
import { clearMailNotifications, clearUnnamedMailNotifications, forgetMailNotifications } from '../mail-notifications';
import { notifiedIdsKey } from '../push-notifications';

// Two servers, each with a login "alice" and the same JMAP account id.
const HERE = 'alice@mail.example.com';
const THERE = 'alice@mail.example.net';
const BOB = 'bob@mail.example.com';

const push = (over: Record<string, unknown> = {}) => ({ kind: 'jmap-email-push', accountId: 'c', accountLabel: 'alice', ...over });
const request = (identifier: string, data: unknown) => ({ identifier, content: { data } });

function given(shown: Record<string, unknown>, pending: Record<string, unknown> = {}): void {
  vi.mocked(Notifications.getPresentedNotificationsAsync).mockResolvedValue(
    Object.entries(shown).map(([id, data]) => ({ request: request(id, data) })) as never,
  );
  vi.mocked(Notifications.getAllScheduledNotificationsAsync).mockResolvedValue(
    Object.entries(pending).map(([id, data]) => request(id, data)) as never,
  );
}
const dismissed = () => vi.mocked(Notifications.dismissNotificationAsync).mock.calls.map(([id]) => id);
const cancelled = () => vi.mocked(Notifications.cancelScheduledNotificationAsync).mock.calls.map(([id]) => id);

beforeEach(async () => {
  vi.clearAllMocks();
  await AsyncStorage.clear();
  await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [HERE]: 'c', [THERE]: 'c', [BOB]: 'd' }));
});

describe('the mail notifications of one account on iOS', () => {
  const os = Platform.OS;
  beforeEach(() => { (Platform as { OS: string }).OS = 'ios'; });
  afterEach(() => { (Platform as { OS: string }).OS = os; });

  it('go, delivered and pending, and those of a login with the same JMAP account id and name stay', async () => {
    given({
      here: push({ login: credentialsKey(HERE) }),
      there: push({ login: credentialsKey(THERE) }),
      reminder: { tag: 'bulwark-calendar', accountId: 'c' },
    }, {
      pendingHere: push({ login: credentialsKey(HERE) }),
      pendingReminder: { tag: 'bulwark-calendar', accountId: 'c' },
    });

    await clearMailNotifications(HERE);

    expect(dismissed()).toEqual(['here']);
    expect(cancelled()).toEqual(['pendingHere']);
  });

  it('go by the username when the notification names no login, and stay when it may be another one', async () => {
    given({ bob: push({ accountId: 'd', accountLabel: 'bob' }), bobsGroup: push({ accountId: 'g', accountLabel: 'bob' }), someAlice: push() });

    await clearMailNotifications(BOB);
    expect(dismissed()).toEqual(['bob', 'bobsGroup']);

    vi.mocked(Notifications.dismissNotificationAsync).mockClear();
    await clearMailNotifications(HERE);
    expect(dismissed()).toEqual([]);
  });

  it('all go once no account is left, and calendar reminders stay', async () => {
    given({ someAlice: push(), reminder: { tag: 'bulwark-calendar' } });
    await clearUnnamedMailNotifications();
    expect(dismissed()).toEqual(['someAlice']);
  });

  it('name their login, and stay without the message when it signed out during the lookup', () => {
    const swift = fs.readFileSync(path.resolve(__dirname, '../../../plugins/ios-push/NotificationService.swift'), 'utf8');
    const enrich = swift.slice(swift.indexOf('static func enrich('), swift.indexOf('static func isQuietNow('));
    const named = enrich.indexOf('body["login"] = credentialsKey');
    expect(named).toBeGreaterThan(0);
    expect(named).toBeLessThan(enrich.indexOf('account["withoutContent"]'));
    expect(enrich.lastIndexOf('return withoutMessage')).toBeGreaterThan(enrich.indexOf('Jmap.fetch('));
  });
});

describe('the mail notifications of one account on Android', () => {
  const clearNative = vi.fn(async () => undefined);
  beforeEach(() => { (NativeModules as Record<string, unknown>).BulwarkFcm = { clearMailNotifications: clearNative }; });
  afterEach(() => { delete (NativeModules as Record<string, unknown>).BulwarkFcm; });

  it('are taken away by the native side, by local account id', async () => {
    await clearMailNotifications(HERE);
    expect(clearNative.mock.calls).toEqual([[HERE]]);
  });

  it('are forgotten with an account that leaves, and other accounts keep their ids', async () => {
    await AsyncStorage.setItem(notifiedIdsKey(HERE), '["m1"]');
    await AsyncStorage.setItem(notifiedIdsKey(THERE), '["m1"]');
    await forgetMailNotifications(HERE);
    expect(clearNative.mock.calls).toEqual([[HERE]]);
    expect(await AsyncStorage.getItem(notifiedIdsKey(HERE))).toBeNull();
    expect(await AsyncStorage.getItem(notifiedIdsKey(THERE))).toBe('["m1"]');
  });
});
