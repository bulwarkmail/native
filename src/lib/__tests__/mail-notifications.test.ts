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
import * as SecureStore from 'expo-secure-store';
import { credentialsKey } from '../../api/jmap-client';
import {
  clearMailNotifications, clearOtherMailNotifications, clearUnnamedMailNotifications, forgetMailNotifications,
} from '../mail-notifications';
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

  it('go at a start when their account is not on the device any more', async () => {
    given({
      here: push({ login: credentialsKey(HERE) }),
      gone: push({ login: credentialsKey(THERE) }),
      bob: push({ accountId: 'x', accountLabel: 'bob' }),
      carol: push({ accountLabel: 'carol' }),
      unnamed: push({ accountLabel: undefined }),
      reminder: { tag: 'bulwark-calendar' },
    });
    await clearOtherMailNotifications([{ id: HERE, username: 'alice' }, { id: BOB, username: 'bob' }]);
    expect(dismissed()).toEqual(['gone', 'carol']);
  });

  it('stay at a start when the accounts or a sign-in cannot be read', async () => {
    given({ here: push({ login: credentialsKey(HERE) }), gone: push({ login: credentialsKey(THERE) }) });
    // The store starts empty when its read fails, also when a later one works.
    vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('locked'));
    await clearOtherMailNotifications([]);
    expect(dismissed()).toEqual([]);

    const accounts = [{ id: HERE, username: 'alice' }];
    await AsyncStorage.setItem('account-registry', JSON.stringify({ state: { accounts }, version: 0 }));
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('locked'));
    await clearOtherMailNotifications(accounts);
    expect(dismissed()).toEqual([]);

    await clearOtherMailNotifications([]);
    expect(dismissed()).toEqual(['gone']);
  });

  // The extension can't run here; this reads its source. It delivers in one
  // place, right after the check, so nothing that takes time comes between.
  it('are delivered with the message only after a check that the account is still signed in', () => {
    const swift = fs.readFileSync(path.resolve(__dirname, '../../../plugins/ios-push/NotificationService.swift'), 'utf8')
      .replace(/\/\/.*$/gm, '');
    const body = (from: string) => {
      const start = swift.indexOf(from);
      expect(start, from).toBeGreaterThan(0);
      return swift.slice(start, swift.indexOf('\n  }', start));
    };
    const finish = body('private func finish(');
    expect(finish).toMatch(/if let relayed, NotificationService\.isSignedOut\(content\) \{[\s\S]*handler\(relayed\)\s*return\s*\}\s*handler\(content\)\s*$/);
    // Silent in quiet hours, as the one it replaces.
    expect(finish).toMatch(/relayed\.sound = content\.sound[\s\S]*relayed\.interruptionLevel = content\.interruptionLevel/);
    expect(finish).not.toContain('await');
    // The timeout and the end of the renewal both go through it.
    expect(body('override func serviceExtensionTimeWillExpire(')).toContain('finish(placeholder)');
    expect(body('override func didReceive(')).toMatch(/renewIfDue[\s\S]*finish\(enriched\)/);
    // Elsewhere only the request that could not be copied is delivered, as it came.
    expect(swift.replace(finish, '').match(/[hH]andler\((?!UNNotif)[^)]*\)/g)).toEqual(['Handler(request.content)']);
    expect(body('static func isSignedOut(')).toMatch(/readJSON\([\s\S]*\["credentialsKey"\] as\? String != login/);
    expect(body('static func enrich(')).toContain('body["login"] = credentialsKey');
  });

  // Also the ones that show no message (app lock, the organisation's rule).
  it('are made silent in quiet hours before anything else is decided', () => {
    const swift = fs.readFileSync(path.resolve(__dirname, '../../../plugins/ios-push/NotificationService.swift'), 'utf8');
    const enrich = swift.slice(swift.indexOf('static func enrich('));
    const beforeFirstReturn = enrich.slice(0, enrich.indexOf('return content'));
    expect(beforeFirstReturn).toMatch(/isQuietNow\(settings\) \{\s*content\.sound = nil[\s\S]*interruptionLevel = \.passive/);
  });

  it('keeps no message on the iPhone for an account that signed out while it was downloading', () => {
    const swift = fs.readFileSync(path.resolve(process.cwd(), 'plugins/ios-push/NotificationService.swift'), 'utf8');
    expect(swift).toMatch(/content\.userInfo = opened[\s\S]*PushedBody\.save\([^\n]*\n\s*if isSignedOut\(content\) \{ PushedBody\.remove\(accountId: accountId, emailId: first\.id\) \}/);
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
