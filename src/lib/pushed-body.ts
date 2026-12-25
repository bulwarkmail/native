import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type { Email } from '../api/types';
import { hasTruncatedDisplayedBody } from './email-body';
import { sharedStoreOptions } from './ios-push-shared';

export const PUSHED_BODY_SLOTS = 8;
export const PUSHED_BODY_MAX_CHARS = 262_144;
export const PUSHED_BODY_VALUE_BYTES = 200_000;

export const PUSHED_BODY_PROPERTIES = [
  'id', 'threadId', 'mailboxIds', 'keywords', 'size',
  'receivedAt', 'from', 'to', 'cc', 'subject', 'preview', 'hasAttachment', 'sentAt',
  'bodyStructure', 'textBody', 'htmlBody', 'bodyValues',
  'attachments', 'blobId', 'bcc', 'replyTo',
  'messageId', 'inReplyTo', 'references', 'headers',
];

export interface PushedBodySource {
  owner: string | Promise<string>;
  jmapAccountId: string;
  isCleared?: () => boolean;
}

interface PushedBodyEnvelope {
  owner: string;
  accountId: string;
  email: Email;
}

export function pushedBodySlot(jmapAccountId: string, emailId: string): number {
  let hash = 0;
  for (const char of `${jmapAccountId}/${emailId}`) {
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  }
  return (hash >>> 0) % PUSHED_BODY_SLOTS;
}

function slotKey(slot: number): string {
  return `bulwark_pushed_body__${slot}`;
}

export function pushedBodyKey(jmapAccountId: string, emailId: string): string {
  return slotKey(pushedBodySlot(jmapAccountId, emailId));
}

async function readItem(key: string): Promise<string | null> {
  if (Platform.OS !== 'ios') return AsyncStorage.getItem(key);
  const options = sharedStoreOptions();
  return options ? SecureStore.getItemAsync(key, options) : null;
}

async function removeItem(key: string): Promise<void> {
  if (Platform.OS !== 'ios') {
    await AsyncStorage.removeItem(key);
    return;
  }
  const options = sharedStoreOptions();
  if (options) await SecureStore.deleteItemAsync(key, options);
}

function parseEnvelope(raw: string | null): PushedBodyEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PushedBodyEnvelope> | null;
    if (!parsed || typeof parsed.owner !== 'string' || typeof parsed.accountId !== 'string') return null;
    if (!parsed.email || typeof parsed.email !== 'object' || typeof parsed.email.id !== 'string') return null;
    return parsed as PushedBodyEnvelope;
  } catch {
    return null;
  }
}

export async function savePushedBody(source: PushedBodySource, email: Email): Promise<void> {
  if (Platform.OS === 'ios' || !email?.id) return;
  try {
    const raw = JSON.stringify({ owner: await source.owner, accountId: source.jmapAccountId, email });
    if (raw.length > PUSHED_BODY_MAX_CHARS || source.isCleared?.()) return;
    await AsyncStorage.setItem(pushedBodyKey(source.jmapAccountId, email.id), raw);
  } catch {
    return;
  }
}

export async function takePushedBody(source: PushedBodySource, emailId: string): Promise<Email | null> {
  const key = pushedBodyKey(source.jmapAccountId, emailId);
  const [owner, raw] = await Promise.all([source.owner, readItem(key).catch(() => null)]);
  const saved = parseEnvelope(raw);
  if (!saved || saved.owner !== owner || saved.accountId !== source.jmapAccountId || saved.email.id !== emailId) {
    return null;
  }
  void removeItem(key).catch(() => undefined);
  const { email } = saved;
  if (!email.receivedAt || !email.keywords || !email.mailboxIds || !email.bodyValues) return null;
  return hasTruncatedDisplayedBody(email) ? null : email;
}

export async function clearPushedBodies(owners: string[]): Promise<void> {
  await Promise.all(Array.from({ length: PUSHED_BODY_SLOTS }, async (_, slot) => {
    const key = slotKey(slot);
    const saved = parseEnvelope(await readItem(key).catch(() => null));
    if (saved && owners.includes(saved.owner)) await removeItem(key).catch(() => undefined);
  }));
}
