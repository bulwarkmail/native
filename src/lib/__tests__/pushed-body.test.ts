import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type { Email } from '../../api/types';

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock('../ios-push-shared', () => ({ sharedStoreOptions: () => ({ accessGroup: 'shared' }) }));

import {
  PUSHED_BODY_MAX_CHARS,
  PUSHED_BODY_PROPERTIES,
  PUSHED_BODY_SLOTS,
  PUSHED_BODY_VALUE_BYTES,
  clearPushedBodies,
  pushedBodyKey,
  savePushedBody,
  takePushedBody,
} from '../pushed-body';
import { EMAIL_FULL_PROPERTIES } from '../../api/email';

const ADA = { owner: 'jmap_credentials__ada', jmapAccountId: 'c' };

function message(id: string, extra: Partial<Email> = {}): Email {
  return {
    id,
    threadId: 't1',
    mailboxIds: { inbox: true },
    keywords: {},
    receivedAt: '2026-12-24T10:00:00Z',
    htmlBody: [{ partId: '1', type: 'text/html' }],
    textBody: [],
    bodyValues: { 1: { value: '<p>Hello</p>' } },
    ...extra,
  } as unknown as Email;
}

describe('a message kept when its notification arrived', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await AsyncStorage.clear();
    (Platform as { OS: string }).OS = 'android';
  });
  afterEach(() => { (Platform as { OS: string }).OS = 'android'; });

  it('opens once without the server and is then gone from storage', async () => {
    await savePushedBody(ADA, message('e1'));
    expect((await takePushedBody(ADA, 'e1'))?.bodyValues?.[1]?.value).toBe('<p>Hello</p>');
    expect(await takePushedBody(ADA, 'e1')).toBeNull();
  });

  it('never opens for another login with the same account and message ids', async () => {
    await savePushedBody(ADA, message('e1'));
    expect(await takePushedBody({ ...ADA, owner: 'jmap_credentials__bea' }, 'e1')).toBeNull();
    expect(await takePushedBody(ADA, 'e1')).not.toBeNull();
  });

  it('leaves a cut-off or incomplete message to the server', async () => {
    await savePushedBody(ADA, message('cut', { bodyValues: { 1: { value: '<p>He', isTruncated: true } } } as Partial<Email>));
    expect(await takePushedBody(ADA, 'cut')).toBeNull();
    await savePushedBody(ADA, message('bare', { bodyValues: undefined }));
    expect(await takePushedBody(ADA, 'bare')).toBeNull();
  });

  it('does not keep an oversized message', async () => {
    await savePushedBody(ADA, message('big', { subject: 'x'.repeat(PUSHED_BODY_MAX_CHARS) }));
    expect(await AsyncStorage.getItem(pushedBodyKey('c', 'big'))).toBeNull();
  });

  it('forgets a signed-out login only', async () => {
    const bea = { owner: 'jmap_credentials__bea', jmapAccountId: 'c' };
    await savePushedBody(ADA, message('e1'));
    await savePushedBody(bea, message('e2'));
    expect(pushedBodyKey('c', 'e1')).not.toBe(pushedBodyKey('c', 'e2'));
    await clearPushedBodies([ADA.owner]);
    expect(await takePushedBody(ADA, 'e1')).toBeNull();
    expect(await takePushedBody(bea, 'e2')).not.toBeNull();
  });

  it('reads what the iOS extension left in the shared keychain', async () => {
    (Platform as { OS: string }).OS = 'ios';
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(
      JSON.stringify({ owner: ADA.owner, accountId: 'c', email: message('e1') }),
    );
    expect((await takePushedBody(ADA, 'e1'))?.id).toBe('e1');
    expect(SecureStore.getItemAsync).toHaveBeenCalledWith(pushedBodyKey('c', 'e1'), { accessGroup: 'shared' });
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(pushedBodyKey('c', 'e1'), { accessGroup: 'shared' });
  });

  it('agrees with the native sides on the slot, the limits and the properties', () => {
    const root = path.resolve(__dirname, '../../..');
    const kotlin = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/anonymous/bulwarkmobile/PushedBody.kt'), 'utf8');
    const swift = fs.readFileSync(path.join(root, 'plugins/ios-push/PushedBody.swift'), 'utf8');
    const listed = (source: string, open: string, close: string) => {
      const from = source.indexOf(open) + open.length;
      return Array.from(source.slice(from, source.indexOf(close, from)).matchAll(/"([A-Za-z]+)"/g), (m) => m[1]);
    };
    const wanted = [...EMAIL_FULL_PROPERTIES].sort();
    expect([...PUSHED_BODY_PROPERTIES].sort()).toEqual(wanted);
    expect(listed(kotlin, 'PROPERTIES = listOf(', '\n    )').sort()).toEqual(wanted);
    expect(listed(swift, 'properties = [', '\n  ]').sort()).toEqual(wanted);
    for (const source of [kotlin, swift]) {
      const numbers = source.replace(/_/g, '');
      expect(numbers).toContain(`= ${PUSHED_BODY_SLOTS}`);
      expect(numbers).toContain(`= ${PUSHED_BODY_MAX_CHARS}`);
      expect(numbers).toContain(`= ${PUSHED_BODY_VALUE_BYTES}`);
    }
    expect(pushedBodyKey('c', 'e1')).toBe('bulwark_pushed_body__0');
    expect(pushedBodyKey('jmap-primary', 'email-040')).toBe('bulwark_pushed_body__3');
  });
});
