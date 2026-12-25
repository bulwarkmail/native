// An account's registration with the push relay as this device owns it (the
// relay's README, "Record ownership"). The relay names a record by the
// deviceClientId, which every client of the same mail account can read from
// the mail server. A record registered with a secret takes changes only from
// whoever has that secret; the mail server gets a push key derived from it,
// which can push and nothing else. The secret stays in SecureStore, on this
// device only.

import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { base64UrlEncode, randomBytes, randomHex } from './random';
import { sha256Hex } from './sha256';

export interface RelayRegistration {
  /** The deviceClientId, which is also the relay's subscriptionId. */
  id: string;
  /** Absent for an id that was registered without one. */
  secret?: string;
  /** The relay that last said it keeps the secret. One that doesn't know secrets never does. */
  ownedAt?: string;
}

export type OwnRelayRegistration = RelayRegistration & { secret: string };

export function relayRegistrationKey(accountId: string): string {
  return `bulwark_push_relay__${sha256Hex(new TextEncoder().encode(accountId))}`;
}

// The app also runs in the background, while the phone is locked.
function options(): SecureStore.SecureStoreOptions | undefined {
  return Platform.OS === 'ios'
    ? { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }
    : undefined;
}

/**
 * The account's own registration, or null when there is none. Throws when
 * SecureStore can't be read: taken for "none", that would replace a working
 * registration.
 */
export async function readRelayRegistration(accountId: string): Promise<OwnRelayRegistration | null> {
  const raw = await SecureStore.getItemAsync(relayRegistrationKey(accountId), options());
  if (!raw) return null;
  try {
    const { id, secret, ownedAt } = JSON.parse(raw) as Record<string, unknown>;
    if (typeof id !== 'string' || !id || typeof secret !== 'string' || !secret) return null;
    return { id, secret, ...(typeof ownedAt === 'string' ? { ownedAt } : {}) };
  } catch {
    return null;
  }
}

export async function saveRelayRegistration(accountId: string, registration: OwnRelayRegistration): Promise<void> {
  await SecureStore.setItemAsync(relayRegistrationKey(accountId), JSON.stringify(registration), options());
}

/**
 * Make and store a new id and secret for the account. The relay binds a
 * secret only to an id of 40 characters or more; these have 64.
 */
export async function createRelayRegistration(accountId: string): Promise<OwnRelayRegistration> {
  const registration = { id: randomHex(32), secret: base64UrlEncode(randomBytes(32)) };
  await saveRelayRegistration(accountId, registration);
  return registration;
}

export async function removeRelayRegistration(accountId: string): Promise<void> {
  await SecureStore.deleteItemAsync(relayRegistrationKey(accountId), options()).catch(() => undefined);
}

/**
 * The registration behind an id this device uses: the account's own with its
 * secret, or the bare id when it was registered without one.
 */
export async function relayRegistrationFor(accountId: string, id: string): Promise<RelayRegistration> {
  const own = await readRelayRegistration(accountId).catch(() => null);
  return own?.id === id ? own : { id };
}

/** The key the mail server's push URL carries, by the rule in the relay's README. */
export function relayPushKey(secret: string): string {
  const hex = sha256Hex(new TextEncoder().encode(`bulwark-relay-push-key-v1:${secret}`));
  return base64UrlEncode(Uint8Array.from({ length: 32 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16)));
}

/** What proves the registration is ours to a relay that keeps its secret. */
export function relayAuthorization(registration: RelayRegistration, relayBaseUrl: string): Record<string, string> {
  return registration.secret && registration.ownedAt === relayBaseUrl
    ? { authorization: `Bearer ${registration.secret}` }
    : {};
}
