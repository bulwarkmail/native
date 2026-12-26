import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { NativeModules, Platform } from 'react-native';
import type { Email } from '../../api/types';
import { storedCredentialsKey } from '../../api/jmap-client';
import { pushedBodySource, teardownPushNotificationsForAccount } from '../push-notifications';
import { savePushedBody, takePushedBody } from '../pushed-body';

const SERVER = 'https://mail.example.com';
const FIRST = 'm\u00fcller@example.org@mail.example.com';
const SECOND = 'm\u00f6ller@example.org@mail.example.com';

const message = (id: string) => ({
  id,
  threadId: 't1',
  mailboxIds: { inbox: true },
  keywords: {},
  receivedAt: '2026-12-24T10:00:00Z',
  htmlBody: [{ partId: '1', type: 'text/html' }],
  textBody: [],
  bodyValues: { 1: { value: '<p>Hello</p>' } },
}) as unknown as Email;

const tap = (accountId: string) =>
  pushedBodySource({ emailId: 'e1', threadId: 't1', accountId, jmapAccountId: 'c' })!;

describe('messages kept for two logins whose names differ in special characters only', () => {
  let stored: Record<string, string>;

  beforeEach(async () => {
    await AsyncStorage.clear();
    (Platform as { OS: string }).OS = 'android';
    delete (NativeModules as Record<string, unknown>).BulwarkFcm;
    stored = {};
    vi.spyOn(SecureStore, 'getItemAsync').mockImplementation(async (key: string) => stored[key] ?? null);
    for (const [id, password] of [[FIRST, 'one'], [SECOND, 'two']]) {
      stored[await storedCredentialsKey(id)] = JSON.stringify({
        serverUrl: SERVER,
        username: id.slice(0, id.lastIndexOf('@')),
        password,
      });
    }
  });

  it('opens the message under the login its notification was for', async () => {
    const jmapAccountId = 'c';
    await savePushedBody({ owner: await storedCredentialsKey(SECOND), jmapAccountId }, message('e1'));
    expect(await takePushedBody(tap(FIRST), 'e1')).toBeNull();
    expect((await takePushedBody(tap(SECOND), 'e1'))?.id).toBe('e1');
  });

  it('forgets the messages of a login whose sign-in is already gone', async () => {
    const owner = await storedCredentialsKey(SECOND);
    await savePushedBody({ owner, jmapAccountId: 'c' }, message('e1'));
    for (const key of Object.keys(stored)) delete stored[key];
    await teardownPushNotificationsForAccount(SECOND);
    expect(await takePushedBody({ owner, jmapAccountId: 'c' }, 'e1')).toBeNull();
  });
});
