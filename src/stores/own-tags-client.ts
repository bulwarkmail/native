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
type ClientResult = { client: OwnTagsClient | null; retryable: boolean };

const sideClients = new Map<string, JMAPClient>();
const sideSessions = new Map<string, JMAPSession>();
const sideClientOpening = new Map<string, Promise<ClientResult>>();
const sideAuthRefused = new Set<string>();
let customClientProvider: ClientProvider | null = null;
let sessionConfirmedProvider: SessionConfirmedProvider | null = null;

setLoginSessionProvider((loginId) => sideSessions.get(loginId) ?? sideClients.get(loginId)?.currentSession ?? null);

export function setOwnTagsClientProvider(provider: ClientProvider | null): void {
  customClientProvider = provider;
  sideClients.clear();
  sideSessions.clear();
  sideClientOpening.clear();
  sideAuthRefused.clear();
}

/** The next use of `loginId` in the background signs in anew, with the credentials stored then. */
export function dropSideClient(loginId: string): void {
  sideClients.delete(loginId);
}

/** `loginId` was signed in again: what was refused before may work, and an open client has the old credentials. */
export function clearOwnTagsAuthRefusal(loginId: string): void {
  sideAuthRefused.delete(loginId);
  sideClientOpening.delete(loginId);
  dropSideClient(loginId);
}

/** Wired by own-tags-sync so a cached session waits for server confirmation before syncing or moving. */
export function setOwnTagsSessionConfirmedProvider(provider: SessionConfirmedProvider | null): void {
  sessionConfirmedProvider = provider;
}

export function isSessionConfirmed(loginId: string): boolean {
  return sessionConfirmedProvider ? sessionConfirmedProvider(loginId) : true;
}

async function sideServerFingerprintMatches(loginId: string, session: JMAPSession): Promise<boolean> {
  try {
    const recorded = await readServerFingerprint(loginId);
    return recorded !== null && recorded === sessionFingerprint(session);
  } catch {
    return false;
  }
}

/** Deduplicates concurrent side-client opens per login and maps auth vs transient failures. */
function runClientOpen(
  loginId: string,
  dedupe: boolean,
  recordAuthRefusal: boolean,
  task: (isCurrent: () => boolean) => Promise<ClientResult>,
): Promise<ClientResult> {
  if (dedupe) {
    const inflight = sideClientOpening.get(loginId);
    if (inflight) return inflight;
  }
  const open: Promise<ClientResult> = task(() => sideClientOpening.get(loginId) === open).catch((err): ClientResult => {
    if (err instanceof AuthenticationError) {
      if (recordAuthRefusal) sideAuthRefused.add(loginId);
      return { client: null, retryable: false };
    }
    return { client: null, retryable: true };
  });
  if (dedupe) {
    sideClientOpening.set(loginId, open);
    void open.finally(() => {
      if (sideClientOpening.get(loginId) === open) sideClientOpening.delete(loginId);
    });
  }
  return open;
}

export async function resolveOwnTagsClient(
  loginId: string,
  options?: { openSide?: boolean },
): Promise<ClientResult> {
  if (!isSessionConfirmed(loginId)) return { client: null, retryable: false };
  const isInactive = loginId !== useAccountStore.getState().activeAccountId;
  if (customClientProvider) {
    const openingSide = isInactive && !!options?.openSide;
    if (openingSide && sideAuthRefused.has(loginId)) return { client: null, retryable: false };
    return runClientOpen(loginId, openingSide, isInactive, async () => {
      const client = await customClientProvider!(loginId, options);
      if (!client) return { client: null, retryable: !!options?.openSide };
      if (isInactive && client.session && !(await sideServerFingerprintMatches(loginId, client.session))) {
        return { client: null, retryable: false };
      }
      if (client.session) sideSessions.set(loginId, client.session);
      return { client, retryable: false };
    });
  }
  if (servedLoginOf(jmapClient) === loginId && jmapClient.isConnected && jmapClient.connectedAccountId) {
    sideAuthRefused.delete(loginId);
    return { client: wrapJmapClientForOwnTags(jmapClient, loginId), retryable: false };
  }
  if (!options?.openSide || sideAuthRefused.has(loginId)) return { client: null, retryable: false };
  const account = useAccountStore.getState().getAccountById(loginId);
  if (!account || account.needsSignIn) return { client: null, retryable: false };
  const existing = sideClients.get(loginId);
  if (existing?.isConnected && existing.connectedAccountId) {
    if (existing.currentSession) sideSessions.set(loginId, existing.currentSession);
    return { client: wrapJmapClientForOwnTags(existing), retryable: false };
  }
  if (!sideClientOpening.has(loginId)) sideClients.delete(loginId);
  return runClientOpen(loginId, true, true, async (isCurrent) => {
    const client = new JMAPClient();
    if (!(await client.loadAccount(loginId))) return { client: null, retryable: false };
    if (!client.connectedAccountId || !client.currentSession) return { client: null, retryable: true };
    if (!(await sideServerFingerprintMatches(loginId, client.currentSession))) {
      return { client: null, retryable: false };
    }
    // Signed out, or in again, meanwhile.
    if (!isCurrent()) return { client: null, retryable: true };
    sideClients.set(loginId, client);
    sideSessions.set(loginId, client.currentSession);
    return { client: wrapJmapClientForOwnTags(client), retryable: false };
  });
}

export function syncMetadataSupport(loginId: string): boolean | null {
  if (!isSessionConfirmed(loginId) || customClientProvider) return null;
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
