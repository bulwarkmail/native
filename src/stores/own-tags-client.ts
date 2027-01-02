// JMAP client access for a login's own tags: active singleton client, on-demand
// side clients for background logins, auth-refusal tracking, server fingerprint
// verification, and session confirmation gate.

import { AuthenticationError, JMAPClient, jmapClient } from '../api/jmap-client';
import type { JMAPSession } from '../api/types';
import {
  advertisesBulwarkMetadata,
  getBulwarkMetadata,
  patchBulwarkMetadataEntry,
  supportsBulwarkMetadata,
  type MetadataClient,
} from '../api/bulwark-metadata';
import { servedLoginOf } from '../lib/draft-login';
import { readServerFingerprint, sessionFingerprint } from '../lib/server-fingerprint';
import { setLoginSessionProvider } from '../lib/tag-policy-provider';
import { useAccountStore } from './account-store';

/** Client surface used for reading and writing a login's own tags. */
export interface OwnTagsClient {
  readonly accountId: string;
  readonly serverUrl: string;
  readonly isConnected: boolean;
  readonly session?: JMAPSession | null;
  advertisesMetadata: (accountId: string) => boolean;
  supportsMetadata: (accountId: string) => boolean;
  getMetadata: (accountId: string) => Promise<Record<string, unknown> | null>;
  patchMetadata: (
    accountId: string,
    key: string,
    patches: Array<{ path: string[]; value: unknown }>,
    options?: { since?: Record<string, unknown> },
  ) => Promise<{ newState?: string }>;
}

/** Thrown before sending when the singleton client moved to another login. */
export class ClientMovedError extends Error {
  constructor() {
    super('The client moved to another account');
    this.name = 'ClientMovedError';
  }
}

export function wrapJmapClientForOwnTags(client: JMAPClient, expectedLogin?: string): OwnTagsClient {
  const meta: MetadataClient = client;
  const assertSame = () => {
    if (expectedLogin && servedLoginOf(client) !== expectedLogin) throw new ClientMovedError();
  };
  return {
    get accountId() { return client.connectedAccountId ?? ''; },
    get serverUrl() { return client.serverUrl ?? ''; },
    get isConnected() { return client.isConnected && (!expectedLogin || servedLoginOf(client) === expectedLogin); },
    get session() { return client.currentSession; },
    advertisesMetadata: (accountId) => advertisesBulwarkMetadata(accountId, meta, 'shared'),
    supportsMetadata: (accountId) => supportsBulwarkMetadata(accountId, meta, 'shared'),
    getMetadata: async (accountId) => {
      assertSame();
      return getBulwarkMetadata(accountId, meta, 'shared');
    },
    patchMetadata: async (accountId, key, patches, options) => {
      assertSame();
      return patchBulwarkMetadataEntry(accountId, key, patches, { client: meta, since: options?.since, scope: 'shared' });
    },
  };
}

type ClientProvider = (loginId: string, options?: { openSide?: boolean }) => Promise<OwnTagsClient | null>;
type SessionConfirmedProvider = (loginId: string) => boolean;

const sideClients = new Map<string, JMAPClient>();
const sideSessions = new Map<string, JMAPSession>();
const sideClientOpening = new Map<string, Promise<{ client: OwnTagsClient | null; retryable: boolean }>>();
const sideAuthRefused = new Set<string>();
let customClientProvider: ClientProvider | null = null;
let sessionConfirmedProvider: SessionConfirmedProvider | null = null;

setLoginSessionProvider((loginId) => sideSessions.get(loginId) ?? sideClients.get(loginId)?.currentSession ?? null);

/** Test / live-rig hook: provide OwnTagsClient instances per login without touching the singleton. */
export function setOwnTagsClientProvider(provider: ClientProvider | null): void {
  customClientProvider = provider;
  sideClients.clear();
  sideSessions.clear();
  sideClientOpening.clear();
  sideAuthRefused.clear();
}

/** Clears a recorded side-client password/token refusal after the person signs in again. */
export function clearOwnTagsAuthRefusal(loginId: string): void {
  sideAuthRefused.delete(loginId);
}

/** Wired by own-tags-sync so a cached session waits for server confirmation before syncing or moving. */
export function setOwnTagsSessionConfirmedProvider(provider: SessionConfirmedProvider | null): void {
  sessionConfirmedProvider = provider;
}

export function isSessionConfirmed(loginId: string): boolean {
  return sessionConfirmedProvider ? sessionConfirmedProvider(loginId) : true;
}

/**
 * Checks that an inactive login's side-client session matches the server
 * fingerprint last recorded for that login. If no fingerprint is recorded or
 * it differs (server replaced), refuse to sync via the side client so nothing
 * is sent to a replaced server until the user switches to that login.
 */
async function sideServerFingerprintMatches(loginId: string, session: JMAPSession): Promise<boolean> {
  try {
    const recorded = await readServerFingerprint(loginId);
    return recorded !== null && recorded === sessionFingerprint(session);
  } catch {
    return false;
  }
}

export async function resolveOwnTagsClient(
  loginId: string,
  options?: { openSide?: boolean },
): Promise<{ client: OwnTagsClient | null; retryable: boolean }> {
  if (!isSessionConfirmed(loginId)) return { client: null, retryable: false };
  const isInactive = loginId !== useAccountStore.getState().activeAccountId;
  if (customClientProvider) {
    if (isInactive && options?.openSide && sideAuthRefused.has(loginId)) {
      return { client: null, retryable: false };
    }
    if (isInactive && options?.openSide) {
      const inflight = sideClientOpening.get(loginId);
      if (inflight) return inflight;
    }
    const open = (async (): Promise<{ client: OwnTagsClient | null; retryable: boolean }> => {
      try {
        const client = await customClientProvider!(loginId, options);
        if (!client) return { client: null, retryable: !!options?.openSide };
        if (isInactive && client.session) {
          if (!(await sideServerFingerprintMatches(loginId, client.session))) {
            return { client: null, retryable: false };
          }
        }
        if (client.session) sideSessions.set(loginId, client.session);
        return { client, retryable: false };
      } catch (err) {
        if (err instanceof AuthenticationError) {
          if (isInactive) sideAuthRefused.add(loginId);
          return { client: null, retryable: false };
        }
        return { client: null, retryable: true };
      }
    })();
    if (isInactive && options?.openSide) {
      sideClientOpening.set(loginId, open);
      void open.finally(() => {
        if (sideClientOpening.get(loginId) === open) sideClientOpening.delete(loginId);
      });
    }
    return open;
  }
  if (servedLoginOf(jmapClient) === loginId && jmapClient.isConnected && jmapClient.connectedAccountId) {
    sideAuthRefused.delete(loginId);
    return { client: wrapJmapClientForOwnTags(jmapClient, loginId), retryable: false };
  }
  if (!options?.openSide) return { client: null, retryable: false };
  if (sideAuthRefused.has(loginId)) return { client: null, retryable: false };
  const account = useAccountStore.getState().getAccountById(loginId);
  if (!account || account.needsSignIn) return { client: null, retryable: false };
  const existing = sideClients.get(loginId);
  if (existing?.isConnected && existing.connectedAccountId) {
    if (existing.currentSession) sideSessions.set(loginId, existing.currentSession);
    return { client: wrapJmapClientForOwnTags(existing), retryable: false };
  }
  const opening = sideClientOpening.get(loginId);
  if (opening) return opening;
  sideClients.delete(loginId);
  const open = (async (): Promise<{ client: OwnTagsClient | null; retryable: boolean }> => {
    const client = new JMAPClient();
    try {
      if (!(await client.loadAccount(loginId))) return { client: null, retryable: false };
    } catch (err) {
      if (err instanceof AuthenticationError) {
        sideAuthRefused.add(loginId);
        return { client: null, retryable: false };
      }
      return { client: null, retryable: true };
    }
    if (!client.connectedAccountId || !client.currentSession) return { client: null, retryable: true };
    if (!(await sideServerFingerprintMatches(loginId, client.currentSession))) {
      return { client: null, retryable: false };
    }
    sideClients.set(loginId, client);
    sideSessions.set(loginId, client.currentSession);
    return { client: wrapJmapClientForOwnTags(client), retryable: false };
  })();
  sideClientOpening.set(loginId, open);
  void open.finally(() => {
    if (sideClientOpening.get(loginId) === open) sideClientOpening.delete(loginId);
  });
  return open;
}

/** Whether `loginId` has a connected client right now (synchronously), and if so whether it advertises metadata. */
export function syncMetadataSupport(loginId: string): boolean | null {
  if (!isSessionConfirmed(loginId)) return null;
  if (customClientProvider) return null;
  if (servedLoginOf(jmapClient) === loginId && jmapClient.isConnected && jmapClient.connectedAccountId) {
    return advertisesBulwarkMetadata(jmapClient.connectedAccountId, jmapClient, 'shared');
  }
  const side = sideClients.get(loginId);
  if (side?.isConnected && side.connectedAccountId) {
    return advertisesBulwarkMetadata(side.connectedAccountId, side, 'shared');
  }
  return null;
}

export function clearOwnTagsClientForLogin(loginId: string): void {
  sideClients.delete(loginId);
  sideSessions.delete(loginId);
  sideClientOpening.delete(loginId);
  sideAuthRefused.delete(loginId);
}

export function resetOwnTagsClientForTests(): void {
  sideClients.clear();
  sideSessions.clear();
  sideClientOpening.clear();
  sideAuthRefused.clear();
  customClientProvider = null;
}
