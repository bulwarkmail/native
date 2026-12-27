// Taking an account's new-mail notifications away, when it is signed out or
// its data is deleted from the device. On Android the app's own code posts
// them (BulwarkFcmModule.kt), on iOS the notification service extension
// writes them (plugins/ios-push/NotificationService.swift). Calendar
// reminders go with rescheduleCalendarNotifications.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { readCredentialsKey, storedCredentialsKey } from '../api/jmap-client';
import {
  accountMatchesPushLabel,
  forgetNotifiedIds,
  knownPushJmapAccountId,
  readPushJmapAccountIds,
} from './push-notifications';

/**
 * Stands in for the account id of notifications that name no account: new
 * mail that may be any of several logins' (push-background-task).
 */
export const UNNAMED_MAIL = 'plain';

const clears = new Map<string, number>();

/**
 * Where the account's notifications stand now. A push takes this before it
 * looks anything up, and posts nothing when it has changed since.
 */
export function mailNotificationMark(accountId: string): number {
  return clears.get(accountId) ?? 0;
}

interface MailNotificationData {
  kind?: unknown;
  accountId?: unknown;
  accountLabel?: unknown;
  /** The credentials key of the login, from the extension. */
  login?: unknown;
}

/** What an iOS mail notification carries (the push's `body`), or null for any other notification. */
function mailDataOf(data: unknown): MailNotificationData | null {
  if (!data || typeof data !== 'object') return null;
  const mail = data as MailNotificationData;
  return mail.kind === 'jmap-email-push' || mail.kind === 'jmap-state-change' ? mail : null;
}

export interface NotificationOwner {
  accountId: string;
  credentialsKey: string;
  jmapAccountId?: string;
}

/**
 * Whether an iOS mail notification is of `owner`. The extension names the
 * login. A notification it left as the relay sent it has only the JMAP
 * account id, which repeats across servers, and the username: those have to
 * point at `owner` and at none of `others` (local id to JMAP account id).
 */
export function isMailNotificationOf(
  data: unknown,
  owner: NotificationOwner,
  others: Record<string, string>,
): boolean {
  const mail = mailDataOf(data);
  if (!mail) return false;
  if (typeof mail.login === 'string' && mail.login) return mail.login === owner.credentialsKey;
  const label = typeof mail.accountLabel === 'string' ? mail.accountLabel : '';
  const sameId = (jmapAccountId: string | undefined) => !!jmapAccountId && jmapAccountId === mail.accountId;
  const fits = (id: string, jmapAccountId: string | undefined) =>
    (label ? accountMatchesPushLabel(id, label) : sameId(jmapAccountId));
  if (!fits(owner.accountId, owner.jmapAccountId)) return false;
  const rivals = Object.entries(others).filter(([id, jmapAccountId]) => id !== owner.accountId && fits(id, jmapAccountId));
  if (rivals.length === 0) return true;
  return sameId(owner.jmapAccountId) && !rivals.some(([, jmapAccountId]) => sameId(jmapAccountId));
}

async function removeIosNotifications(isWanted: (data: unknown) => boolean): Promise<void> {
  for (const { request } of await Notifications.getPresentedNotificationsAsync()) {
    if (isWanted(request.content.data)) await Notifications.dismissNotificationAsync(request.identifier);
  }
  for (const request of await Notifications.getAllScheduledNotificationsAsync()) {
    if (isWanted(request.content.data)) await Notifications.cancelScheduledNotificationAsync(request.identifier);
  }
}

/** Runs `step`; what can't be removed stays until it is dismissed. */
async function bestEffort(step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (err) {
    console.warn('[mail-notifications] could not remove notifications', err instanceof Error ? err.message : err);
  }
}

async function clearAndroid(accountId: string): Promise<void> {
  const native = (NativeModules as Record<string, unknown>).BulwarkFcm as {
    clearMailNotifications?: (id: string) => Promise<void>;
  } | undefined;
  await native?.clearMailNotifications?.(accountId);
}

/**
 * Take the account's mail notifications off the phone, those of a push
 * being handled at this moment included. Other accounts' stay. Never throws.
 */
export async function clearMailNotifications(accountId: string): Promise<void> {
  clears.set(accountId, mailNotificationMark(accountId) + 1);
  await bestEffort(async () => {
    if (Platform.OS === 'android') return clearAndroid(accountId);
    if (Platform.OS !== 'ios') return;
    const owner: NotificationOwner = {
      accountId,
      credentialsKey: await storedCredentialsKey(accountId),
      jmapAccountId: await knownPushJmapAccountId(accountId),
    };
    const others = await readPushJmapAccountIds();
    await removeIosNotifications((data) => isMailNotificationOf(data, owner, others));
  });
}

/**
 * {@link clearMailNotifications} for an account that left the device: which
 * messages it was notified of is forgotten too.
 */
export async function forgetMailNotifications(accountId: string): Promise<void> {
  await clearMailNotifications(accountId);
  await bestEffort(() => forgetNotifiedIds(accountId));
}

/**
 * At start: take the mail notifications away of accounts that are not among
 * `loaded`, the ones on this device. A sign-out may have been cut off
 * between removing the account and its notifications. Nothing goes when the
 * stored registry or a sign-in can't be read: the account store starts empty
 * then, although the accounts are still signed in.
 */
export async function clearOtherMailNotifications(loaded: ReadonlyArray<{ id: string; username: string }>): Promise<void> {
  await bestEffort(async () => {
    const raw = await AsyncStorage.getItem('account-registry');
    const stored = raw ? (JSON.parse(raw) as { state: { accounts: Array<{ id: string; username: string }> } }).state.accounts : [];
    const accounts = [...loaded, ...stored.filter((s) => !loaded.some((a) => a.id === s.id))];
    if (Platform.OS === 'android') {
      const native = (NativeModules as Record<string, unknown>).BulwarkFcm as {
        clearOtherMailNotifications?: (ids: string[]) => Promise<void>;
      } | undefined;
      await native?.clearOtherMailNotifications?.(accounts.map((a) => a.id));
      return;
    }
    if (Platform.OS !== 'ios') return;
    const logins = new Set(await Promise.all(accounts.map((a) => readCredentialsKey(a.id))));
    await removeIosNotifications((data) => {
      const mail = mailDataOf(data);
      if (!mail) return false;
      if (typeof mail.login === 'string' && mail.login) return !logins.has(mail.login);
      const label = typeof mail.accountLabel === 'string' ? mail.accountLabel : '';
      return !accounts.some((a) => !label || accountMatchesPushLabel(a.id, label, a.username));
    });
  });
}

/** Once no account is left: take the mail notifications away that name none. */
export async function clearUnnamedMailNotifications(): Promise<void> {
  clears.set(UNNAMED_MAIL, mailNotificationMark(UNNAMED_MAIL) + 1);
  await bestEffort(async () => {
    if (Platform.OS === 'android') return clearAndroid(UNNAMED_MAIL);
    if (Platform.OS === 'ios') await removeIosNotifications((data) => mailDataOf(data) !== null);
  });
}
