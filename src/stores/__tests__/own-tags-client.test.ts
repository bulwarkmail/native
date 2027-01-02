import { beforeEach, describe, expect, it, vi } from 'vitest';

const { opened, hold } = vi.hoisted(() => ({
  opened: [] as Array<{ password: string }>,
  hold: { password: 'old', wait: null as Promise<void> | null },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    username: 'anna', serverUrl: 'https://mail.example.org', isConnected: true, connectedAccountId: 'a', currentSession: null,
    onAuthFailure: () => () => undefined,
    onTokenRefresh: () => () => undefined,
  },
  JMAPClient: class {
    password = '';
    isConnected = false;
    connectedAccountId: string | null = null;
    serverUrl = 'https://mail.example.org';
    currentSession: unknown = null;
    async loadAccount() {
      this.password = hold.password;
      opened.push(this);
      await hold.wait;
      this.isConnected = true;
      this.connectedAccountId = 'b';
      this.currentSession = { apiUrl: 'https://mail.example.org/jmap' };
      return true;
    }
  },
  AuthenticationError: class extends Error {},
  NetworkError: class extends Error {},
}));
vi.mock('../../api/bulwark-metadata', async (original) => ({
  ...await original<typeof import('../../api/bulwark-metadata')>(),
  advertisesBulwarkMetadata: () => true,
  supportsBulwarkMetadata: () => true,
  // What a refused password looks like to the caller.
  getBulwarkMetadata: async () => null,
}));
vi.mock('../../lib/server-fingerprint', () => ({
  readServerFingerprint: async () => 'same',
  sessionFingerprint: () => 'same',
}));

import { useAccountStore, type AccountEntry } from '../account-store';
import { clearOwnTagsAuthRefusal, resolveOwnTagsClient } from '../own-tags-client';
import { forgetOwnTagsForLogin, loadOwnTags, resetKeywordsStoreForTests } from '../keywords-store';
import { useNetworkStore } from '../network-store';

const ANNA = 'anna@mail.example.org';
const BEN = 'ben@mail.example.org';
const account = (id: string, username: string) => ({
  id, username, serverUrl: 'https://mail.example.org', displayName: username, email: username, avatarColor: '#000',
  lastLoginAt: 1, isConnected: true, hasError: false, isDefault: id === ANNA,
}) as AccountEntry;
const open = () => resolveOwnTagsClient(BEN, { openSide: true });

beforeEach(() => {
  resetKeywordsStoreForTests();
  opened.length = 0;
  hold.password = 'old';
  hold.wait = null;
  useNetworkStore.setState({ online: true, connected: true });
  useAccountStore.setState({ accounts: [account(ANNA, 'anna'), account(BEN, 'ben')], activeAccountId: ANNA });
});

describe('the connection of a login in the background', () => {
  it('is kept, and opened anew with the new password once the person signed in again', async () => {
    await open();
    await open();
    expect(opened.map((client) => client.password)).toEqual(['old']);

    hold.password = 'new';
    clearOwnTagsAuthRefusal(BEN);
    await open();
    expect(opened.map((client) => client.password)).toEqual(['old', 'new']);
  });

  it('is opened anew after a request that failed', async () => {
    await loadOwnTags(BEN, { force: true, openSide: true });
    expect(opened).toHaveLength(1);
    hold.password = 'new';
    await loadOwnTags(BEN, { force: true, openSide: true });
    expect(opened.map((client) => client.password)).toEqual(['old', 'new']);
  });

  it('is not kept when the person signed in again while it opened with the old password', async () => {
    let go = () => {};
    hold.wait = new Promise((resolve) => { go = resolve; });
    const opening = open();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    hold.password = 'new';
    hold.wait = null;
    clearOwnTagsAuthRefusal(BEN);
    await open();
    go();
    await opening;
    await open();
    expect(opened.map((client) => client.password)).toEqual(['old', 'new']);
  });

  it('is not kept when the login was signed out while it opened', async () => {
    let go = () => {};
    hold.wait = new Promise((resolve) => { go = resolve; });
    const opening = open();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    useAccountStore.setState({ accounts: [account(ANNA, 'anna')] });
    await forgetOwnTagsForLogin(BEN);
    go();
    expect((await opening).client).toBeNull();

    useAccountStore.setState({ accounts: [account(ANNA, 'anna'), account(BEN, 'ben')] });
    await open();
    expect(opened).toHaveLength(2);
  });
});
