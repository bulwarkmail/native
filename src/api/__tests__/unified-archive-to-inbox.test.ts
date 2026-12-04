import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  updates: [] as Array<Record<string, Record<string, unknown>>>,
}));

vi.mock('../jmap-client', () => {
  const request = vi.fn(async (calls: Array<[string, Record<string, any>, string]>) => {
    const out: Array<[string, Record<string, any>, string]> = [];
    for (const [name, args, callId] of calls) {
      const acc = args.accountId as string;
      if (name === 'Mailbox/get') {
        out.push(['Mailbox/get', { list: [
          { id: `${acc}-in`, role: 'inbox', name: 'Inbox' },
          { id: `${acc}-arch`, role: 'archive', name: 'Archive' },
          { id: `${acc}-junk`, role: 'junk', name: 'Junk' },
          { id: `${acc}-proj`, role: null, name: 'Projects' },
        ] }, callId]);
      } else if (name === 'Email/set') {
        state.updates.push(args.update);
        out.push(['Email/set', { updated: Object.fromEntries(Object.keys(args.update ?? {}).map((id) => [id, null])) }, callId]);
      }
    }
    return { methodResponses: out };
  });
  return {
    jmapClient: {
      isConnected: true,
      accountId: 'own',
      username: 'me',
      serverUrl: 'http://mail.example:8080',
      currentSession: { apiUrl: 'http://mail.example:8080/jmap/', accounts: {} },
      getSharedMailAccounts: () => [],
      request,
      getStoredCredentials: vi.fn(async () => null),
    },
    rewriteSessionUrl: (u: string) => u,
    extractOrigin: (u: string) => u,
    parseRetryAfter: () => 0,
    REQUEST_TIMEOUT_MS: 30000,
  };
});

import { moveUnifiedEmails, resetUnifiedCache, type UnifiedEmail } from '../unified-inbox';
import { setKnownAccounts } from '../../lib/account-utils';

const LIVE = 'me@mail.example:8080';

const message = (mailboxIds: Record<string, boolean>): UnifiedEmail => ({
  id: 'm1',
  mailboxIds,
  keywords: { $seen: true },
  sourceAccountId: LIVE,
  jmapAccountId: 'own',
  isShared: false,
} as unknown as UnifiedEmail);

beforeEach(() => {
  resetUnifiedCache();
  state.updates.length = 0;
  setKnownAccounts([{ id: LIVE, username: 'me', serverUrl: 'http://mail.example:8080' }]);
});

describe('moving a message from All Archive to Inbox', () => {
  it('takes it out of Archive into Inbox and leaves its other folders and its spam keywords alone', async () => {
    await moveUnifiedEmails([message({ 'own-arch': true, 'own-proj': true })], 'inbox', { from: 'archive' });
    expect(state.updates).toEqual([{
      m1: { 'mailboxIds/own-arch': null, 'mailboxIds/own-in': true },
    }]);
  });

  it('still marks a message moved out of All Junk as not spam', async () => {
    await moveUnifiedEmails([message({ 'own-junk': true })], 'inbox');
    expect(state.updates).toEqual([{
      m1: { 'mailboxIds/own-junk': null, 'mailboxIds/own-in': true, 'keywords/$junk': null, 'keywords/$notjunk': true },
    }]);
  });
});
