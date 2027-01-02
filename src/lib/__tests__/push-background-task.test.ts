import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../api/jmap-client', () => ({
  storedCredentialsKey: async (id: string) => `jmap_credentials__${id}`,
  possibleCredentialsKeys: (id: string) => [`jmap_credentials__${id}`],
  jmapClient: {
    accountId: 'jmap-primary',
    getStoredCredentials: vi.fn(async () => null),
    setStoredCredentials: vi.fn(async () => undefined),
  },
}));
vi.mock('../client-cert', () => ({ secureFetch: vi.fn(async () => ({ ok: false, status: 500 })) }));
vi.mock('../oauth', () => ({ refreshOAuthAccessToken: vi.fn(async (t: unknown) => t) }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules } from 'react-native';
import { jmapClient } from '../../api/jmap-client';
import { secureFetch } from '../client-cert';
import {
  carriesNoMail,
  handleNotificationAction,
  matchAccountsForPush,
  parseRelayPushData,
  PUSH_REQUEST_TIMEOUT_MS,
  pushBackgroundTask,
  selectNotifiableEmails,
  senderFaviconsAllowed,
} from '../push-background-task';
import type { Email } from '../../api/types';
import { clearMailNotifications, forgetMailNotifications } from '../mail-notifications';
import { showNotificationOnce } from './native-notified-ids';
import { takePushedBody } from '../pushed-body';

describe('parseRelayPushData', () => {
  it('decodes the relay FCM data payload (all values are strings)', () => {
    const parsed = parseRelayPushData({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'a1',
      emailIds: JSON.stringify(['m1', 'm2']),
      changed: JSON.stringify({ a1: { EmailDelivery: 's1' } }),
    });
    expect(parsed).toEqual({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      jmapAccountId: 'a1',
      emailIds: ['m1', 'm2'],
      changed: { a1: { EmailDelivery: 's1' } },
    });
  });

  it('falls back to the first key of `changed` for the account id', () => {
    const parsed = parseRelayPushData({
      kind: 'jmap-state-change',
      emailIds: '[]',
      changed: JSON.stringify({ a9: { Email: 'x' } }),
    });
    expect(parsed.jmapAccountId).toBe('a9');
    expect(parsed.emailIds).toEqual([]);
  });

  it('tolerates garbage', () => {
    expect(parseRelayPushData(null).emailIds).toEqual([]);
    expect(parseRelayPushData({ emailIds: '{not json' }).emailIds).toEqual([]);
    expect(parseRelayPushData({ kind: 'weird' }).kind).toBeNull();
  });
});

describe('matchAccountsForPush', () => {
  const accounts = ['alice@mail.example.com', 'bob@mail.example.com'];
  const registry = [
    { id: 'alice@mail.example.com', username: 'alice' },
    { id: 'bob@mail.example.com', username: 'bob' },
  ];

  it('matches on the recorded JMAP account id first', () => {
    const payload = parseRelayPushData({ accountId: 'jb', accountLabel: 'bob', emailIds: '["m1"]' });
    expect(matchAccountsForPush(payload, accounts, { 'bob@mail.example.com': 'jb' }, registry))
      .toEqual({ accountIds: ['bob@mail.example.com'], ambiguous: false });
    // A payload without a label (an older relay) goes by the id alone.
    const unlabelled = parseRelayPushData({ accountId: 'jb', emailIds: '["m1"]' });
    expect(matchAccountsForPush(unlabelled, accounts, { 'bob@mail.example.com': 'jb' }, registry))
      .toEqual({ accountIds: ['bob@mail.example.com'], ambiguous: false });
  });

  it("does not take another login's group push for the one whose own id it carries", () => {
    // Bob's group account "c" on his server; Alice's own account is "c" on hers.
    const payload = parseRelayPushData({ accountId: 'c', accountLabel: 'bob', emailIds: '["m1"]' });
    expect(matchAccountsForPush(payload, accounts, { 'alice@mail.example.com': 'c', 'bob@mail.example.com': 'b' }, registry))
      .toMatchObject({ ambiguous: true });
  });

  it('falls back to the relay accountLabel (username)', () => {
    const payload = parseRelayPushData({ accountId: 'unknown', accountLabel: 'alice' });
    expect(matchAccountsForPush(payload, accounts, {}, registry).accountIds).toEqual(['alice@mail.example.com']);
  });

  it('checks every account when nothing matches', () => {
    const payload = parseRelayPushData({ accountId: 'unknown', accountLabel: 'carol' });
    expect(matchAccountsForPush(payload, accounts, {}, registry)).toEqual({ accountIds: accounts, ambiguous: false });
  });

  describe('with two logins on different servers that share a JMAP account id', () => {
    const logins = ['alice@one.example.com', 'bob@two.example.net'];
    const ids = { 'alice@one.example.com': 'b', 'bob@two.example.net': 'b' };
    const users = [
      { id: 'alice@one.example.com', username: 'alice' },
      { id: 'bob@two.example.net', username: 'bob' },
    ];

    it('picks the login the relay label names', () => {
      const payload = parseRelayPushData({ accountId: 'b', accountLabel: 'bob', emailIds: '["m1"]' });
      expect(matchAccountsForPush(payload, logins, ids, users)).toEqual({ accountIds: ['bob@two.example.net'], ambiguous: false });
    });

    it('calls a push naming messages ambiguous when the label does not tell them apart', () => {
      const sameName = [
        { id: 'alice@one.example.com', username: 'alice' },
        { id: 'alice@two.example.net', username: 'alice' },
      ];
      const both = ['alice@one.example.com', 'alice@two.example.net'];
      const map = { 'alice@one.example.com': 'b', 'alice@two.example.net': 'b' };
      const payload = parseRelayPushData({ accountId: 'b', accountLabel: 'alice', emailIds: '["m1"]' });
      expect(matchAccountsForPush(payload, both, map, sameName)).toEqual({ accountIds: both, ambiguous: true });
      // Without ids each login only looks at its own newest mail.
      const legacy = parseRelayPushData({ accountId: 'b', accountLabel: 'alice', changed: '{"b":{"Email":"s"}}' });
      expect(matchAccountsForPush(legacy, both, map, sameName).ambiguous).toBe(false);
    });
  });
});

describe('pushBackgroundTask notifications', () => {
  const LOCAL = 'alice@mail.example.com';
  const showNotification = vi.fn(showNotificationOnce);
  let emailGetAccount: string | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    await AsyncStorage.clear();
    await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([LOCAL]));
    await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'jmap-primary' }));
    (NativeModules as Record<string, unknown>).BulwarkFcm = { showNotification };
    (jmapClient.getStoredCredentials as ReturnType<typeof vi.fn>).mockResolvedValue({
      serverUrl: 'https://mail.example.com',
      username: 'alice',
      password: 'secret',
    });
    emailGetAccount = null;
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {}, team: {} },
          }),
        };
      }
      const [[, args]] = JSON.parse(init?.body ?? '{}').methodCalls;
      emailGetAccount = args.accountId;
      return {
        ok: true,
        json: async () => ({
          methodResponses: [[
            'Email/get',
            { list: [{ id: 'm1', threadId: 't1', keywords: {}, subject: 'Hi', from: [{ email: 'bob@example.com' }] }] },
            '0',
          ]],
        }),
      };
    });
  });

  afterEach(() => {
    delete (NativeModules as Record<string, unknown>).BulwarkFcm;
  });

  it('tags a group mailbox notification with the JMAP account the message lives in (#839)', async () => {
    await pushBackgroundTask({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'team',
      emailIds: JSON.stringify(['m1']),
    });

    expect(emailGetAccount).toBe('team');
    expect(showNotification).toHaveBeenCalledWith(
      expect.objectContaining({ emailId: 'm1', accountId: LOCAL, jmapAccountId: 'team' }),
    );
  });

  it('keeps matching message ids separate across accounts and group mailboxes', async () => {
    const push = { kind: 'jmap-email-push', accountLabel: 'alice', emailIds: '["m1"]' };
    await pushBackgroundTask({ ...push, accountId: 'jmap-primary' });
    await pushBackgroundTask({ ...push, accountId: 'team' });
    await pushBackgroundTask({ ...push, accountId: 'team' });
    await pushBackgroundTask({ ...push, accountId: 'jmap-primary' });
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(showNotification.mock.calls[0][0]).toMatchObject({
      notificationId: `mail:${LOCAL.length}:${LOCAL}:jmap-primary:m1`,
      notified: { accountId: LOCAL, ids: ['m1'] },
    });
    expect(showNotification.mock.calls[1][0]).toMatchObject({
      notificationId: `mail:${LOCAL.length}:${LOCAL}:team:m1`,
      emailId: 'm1',
      jmapAccountId: 'team',
      notified: { accountId: LOCAL, ids: ['team/m1'] },
    });
    expect(JSON.parse((await AsyncStorage.getItem(`push:notifiedIds:v1:${LOCAL}`))!)).toEqual(['team/m1', 'm1']);

    const kt = fs.readFileSync(
      path.resolve(__dirname, '../../../android/app/src/main/java/com/anonymous/bulwarkmobile/BulwarkNativePushFetcher.kt'),
      'utf8',
    );
    expect(kt).toContain('"mail:${localAccountId.length}:$localAccountId:$jmapAccountId:$emailId"');
    expect(kt).toContain('notificationId = mailNotificationTag(localAccountId, jmapAccountId, email.id)');
  });

  it('leaves recording the notified message to the native side, which posts it once', async () => {
    // A native side that records nothing: whatever is in the ring after the
    // push, the push task wrote it.
    showNotification.mockImplementationOnce(async () => true);

    await pushBackgroundTask({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'jmap-primary',
      emailIds: JSON.stringify(['m1']),
    });

    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ emailId: 'm1', accountId: LOCAL }));
    expect(await AsyncStorage.getItem(`push:notifiedIds:v1:${LOCAL}`)).toBeNull();
    expect(await AsyncStorage.getItem(`push:lastNotifiedEmailId:v2:${LOCAL}`)).toBeNull();
  });

  it("shows a plain notification, not another server's message, when two logins fit the push", async () => {
    // A second login named alice, on another server whose account id is the same.
    const SECOND = 'alice@other.example.net';
    await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([LOCAL, SECOND]));
    await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'jmap-primary', [SECOND]: 'jmap-primary' }));

    await pushBackgroundTask({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'jmap-primary',
      emailIds: JSON.stringify(['m1']),
    });

    expect(emailGetAccount).toBeNull();
    expect(showNotification).toHaveBeenCalledTimes(1);
    const shown = (showNotification.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(shown).toMatchObject({ title: 'New email', emailId: '', threadId: '' });
    expect(shown.accountId).toBeUndefined();
    expect(shown.subject).toBeUndefined();
  });

  it('tags the user\'s own mail with the primary account', async () => {
    await pushBackgroundTask({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'jmap-primary',
      emailIds: JSON.stringify(['m1']),
    });

    expect(showNotification).toHaveBeenCalledWith(
      expect.objectContaining({ emailId: 'm1', accountId: LOCAL, jmapAccountId: 'jmap-primary' }),
    );
  });

  // #85: Delete only moves to Trash, so with a Trash it needs no unlock and
  // the shade stays open; without one the unlock stays.
  it.each([
    ['without unlocking when the account has a Trash', [{ id: 'tr', role: 'trash' }], false],
    ['behind the unlock when the account has no Trash', [{ id: 'in', role: 'inbox' }], true],
  ])('offers Delete %s', async (_label, mailboxes, needsUnlock) => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }),
        };
      }
      const calls = JSON.parse(init?.body ?? '{}').methodCalls as Array<[string, Record<string, unknown>, string]>;
      return {
        ok: true,
        json: async () => ({
          methodResponses: calls.map(([name, , id]) => (name === 'Mailbox/get'
            ? [name, { list: mailboxes }, id]
            : [name, { list: [{ id: 'm1', threadId: 't1', keywords: {}, subject: 'Hi', from: [{ email: 'bob@example.com' }] }] }, id])),
        }),
      };
    });

    await pushBackgroundTask({ kind: 'jmap-email-push', accountLabel: 'alice', accountId: 'jmap-primary', emailIds: '["m1"]' });

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ emailId: 'm1', deleteNeedsUnlock: needsUnlock }));
  });

  it('keeps the message on the device after notifying it, so the tap needs no download', async () => {
    const bodies = { textBody: [], htmlBody: [{ partId: '1', type: 'text/html' }], bodyValues: { 1: { value: '<p>Hi there</p>' } } };
    const order: string[] = [];
    showNotification.mockImplementationOnce(async (options) => { order.push('shown'); return showNotificationOnce(options); });
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }),
        };
      }
      const calls = JSON.parse(init?.body ?? '{}').methodCalls as Array<[string, Record<string, unknown>, string]>;
      return {
        ok: true,
        json: async () => ({
          methodResponses: calls.map(([name, args, id]) => {
            if (name !== 'Email/get') return [name, { list: [] }, id];
            if (args.fetchHTMLBodyValues) order.push('body');
            return [name, { list: [{
              id: 'm1', threadId: 't1', keywords: {}, mailboxIds: { in: true }, receivedAt: '2026-09-01T10:00:00Z',
              subject: 'Hi', from: [{ email: 'bob@example.com' }],
              ...(args.fetchHTMLBodyValues ? bodies : {}),
            }] }, id];
          }),
        }),
      };
    });

    await pushBackgroundTask({ kind: 'jmap-email-push', accountLabel: 'alice', accountId: 'jmap-primary', emailIds: '["m1"]' });

    expect(order).toEqual(['shown', 'body']);
    const kept = await takePushedBody({ owner: `jmap_credentials__${LOCAL}`, jmapAccountId: 'jmap-primary' }, 'm1');
    expect(kept?.bodyValues?.[1]?.value).toBe('<p>Hi there</p>');
  });

  it('shows a generic notification when the lookup fails, not none (#1041)', async () => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url.endsWith('/.well-known/jmap')) return { ok: false, status: 503 };
      throw new Error('unexpected');
    });
    await pushBackgroundTask({ kind: 'jmap-email-push', accountLabel: 'alice', accountId: 'jmap-primary', emailIds: '["m1"]' });

    expect(showNotification).toHaveBeenCalledTimes(1);
    expect((showNotification.mock.calls[0] as unknown[])[0]).toMatchObject({
      title: 'New email',
      body: 'alice',
      emailId: '',
      threadId: '',
      groupKey: `bulwark-mail:${LOCAL}`,
    });
  });

  it('shows the generic notification when a request never answers, as on a dead connection (#94)', async () => {
    vi.useFakeTimers();
    try {
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => undefined));
      let settled = false;
      const task = pushBackgroundTask({ kind: 'jmap-email-push', accountLabel: 'alice', accountId: 'jmap-primary', emailIds: '["m1"]' })
        .then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(PUSH_REQUEST_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      expect(showNotification).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await task;
      expect(showNotification).toHaveBeenCalledTimes(1);
      expect((showNotification.mock.calls[0] as unknown[])[0]).toMatchObject({ title: 'New email', body: 'alice', emailId: '' });
      // The request was told to stop, so it doesn't hold the connection.
      const init = (secureFetch as ReturnType<typeof vi.fn>).mock.calls[0][1] as { signal: AbortSignal };
      expect(init.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a method error for a failed lookup, not for "nothing new" (#1041)', async () => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url.endsWith('/.well-known/jmap')) {
        return { ok: true, json: async () => ({ apiUrl: 'https://mail.example.com/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' } }) };
      }
      return { ok: true, json: async () => ({ methodResponses: [['error', { type: 'serverFail' }, '0']] }) };
    });
    await pushBackgroundTask({ kind: 'jmap-state-change', accountLabel: 'alice', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' });

    expect(showNotification).toHaveBeenCalledTimes(1);
    expect((showNotification.mock.calls[0] as unknown[])[0]).toMatchObject({ title: 'New email', emailId: '' });
  });

  describe('a push that names no message', () => {
    const RECEIVED: Record<string, string> = { before: '2026-11-12T16:00:00Z', after: '2026-11-12T16:30:00Z' };
    // The newest unread Inbox mail, newest first.
    let unread: string[] = [];

    beforeEach(() => {
      unread = ['after', 'before'];
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.endsWith('/.well-known/jmap')) {
          return { ok: true, json: async () => ({ apiUrl: 'https://mail.example.com/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' } }) };
        }
        const [[method, args]] = JSON.parse(init?.body ?? '{}').methodCalls;
        const answer = method === 'Mailbox/get'
          ? { list: [{ id: 'inbox', role: 'inbox' }] }
          : method === 'Email/query'
            ? { ids: unread.slice(0, args.limit) }
            : { list: (args.ids as string[]).map((id) => ({ id, keywords: {}, subject: id, receivedAt: RECEIVED[id], from: [{ email: 'bob@example.com' }] })) };
        return { ok: true, json: async () => ({ methodResponses: [[method, answer, '0']] }) };
      });
    });
    const shown = () => showNotification.mock.calls.map((call) => ((call as unknown[])[0] as { emailId: string }).emailId);

    it('notifies new mail once when two pushes for it come together', async () => {
      const push = { kind: 'jmap-state-change', accountLabel: 'alice', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' };

      await Promise.all([pushBackgroundTask(push), pushBackgroundTask(push)]);

      expect(shown()).toEqual(['before', 'after']);
    });

    it.each([
      ['a muted Inbox', { accounts: [], mailboxes: { 'jmap-primary/inbox': true } }],
      ['the Inbox of a muted account', { accounts: ['jmap-primary'], mailboxes: {} }],
    ])('announces nothing for %s', async (_name, notificationMutes) => {
      await AsyncStorage.setItem('webmail:settings:v1', JSON.stringify({ notificationMutes }));

      await pushBackgroundTask({ kind: 'jmap-state-change', accountLabel: 'alice', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' });

      expect(shown()).toEqual([]);
    });

    it("does not hold one account's push behind another account's slow lookup", async () => {
      const BOB = 'bob@other.example.com';
      await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([LOCAL, BOB]));
      // Both servers answer the same; Bob's login is told apart by its label.
      await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'jmap-primary', [BOB]: 'jmap-primary' }));
      (jmapClient.getStoredCredentials as ReturnType<typeof vi.fn>).mockImplementation(async (accountId: string) => (
        accountId === BOB
          ? { serverUrl: 'https://other.example.com', username: 'bob', password: 'secret' }
          : { serverUrl: 'https://mail.example.com', username: 'alice', password: 'secret' }
      ));
      const lookup = vi.mocked(secureFetch).getMockImplementation()!;
      let answerAlice!: () => void;
      const aliceAnswered = new Promise<void>((resolve) => { answerAlice = resolve; });
      let aliceAsked!: () => void;
      const aliceWaiting = new Promise<void>((resolve) => { aliceAsked = resolve; });
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
        const [[method] = []] = JSON.parse(init?.body ?? '{}').methodCalls ?? [];
        if (url.startsWith('https://mail.example.com') && method === 'Email/query') {
          aliceAsked();
          await aliceAnswered;
        }
        return lookup(url, init);
      });

      const alice = pushBackgroundTask({ kind: 'jmap-state-change', accountLabel: 'alice', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' });
      await aliceWaiting;
      const bob = pushBackgroundTask({ kind: 'jmap-state-change', accountLabel: 'bob', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' });
      // Bob's task ends while Alice's server has not answered yet; held
      // behind Alice, it would still be waiting a second later.
      const bobFirst = await Promise.race([
        bob.then(() => 'bob done'),
        new Promise<string>((resolve) => { setTimeout(() => resolve('bob still waiting'), 1000); }),
      ]);
      answerAlice();
      await Promise.all([alice, bob]);

      expect(bobFirst).toBe('bob done');
      const accounts = showNotification.mock.calls.map((call) => ((call as unknown[])[0] as { accountId: string }).accountId);
      expect(accounts).toEqual([BOB, BOB, LOCAL, LOCAL]);
    });

    it.each([
      ['finds new mail', { ok: true }],
      ['fails', { ok: false }],
    ])("shows nothing when the account's notifications were cleared while the lookup, which %s, was under way", async (_what, { ok }) => {
      const lookup = vi.mocked(secureFetch).getMockImplementation()!;
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
        const [[method] = []] = JSON.parse(init?.body ?? '{}').methodCalls ?? [];
        if (method === 'Email/get') {
          await clearMailNotifications(LOCAL);
          if (!ok) return { ok: false, status: 401 };
        }
        return lookup(url, init);
      });
      const push = { kind: 'jmap-state-change', accountLabel: 'alice', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' };

      await pushBackgroundTask(push);
      expect(showNotification).not.toHaveBeenCalled();

      // Signed in again: the next push shows its mail.
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(lookup);
      await pushBackgroundTask(push);
      expect(showNotification).toHaveBeenCalled();
    });

    it('keeps no message on the device when the account is signed out while it is downloading', async () => {
      const lookup = vi.mocked(secureFetch).getMockImplementation()!;
      let downloading = false;
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
        const [[method, args] = []] = JSON.parse(init?.body ?? '{}').methodCalls ?? [];
        if (method === 'Email/get' && args.fetchHTMLBodyValues) {
          downloading = true;
          await forgetMailNotifications(LOCAL);
        }
        return lookup(url, init);
      });

      await pushBackgroundTask({ kind: 'jmap-state-change', accountLabel: 'alice', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' });

      expect(downloading).toBe(true);
      const keys = await AsyncStorage.getAllKeys();
      expect(keys.filter((key) => key.startsWith('bulwark_pushed_body__'))).toEqual([]);
    });

    it('a push whose lookup fails does not hold up the next one', async () => {
      const lookup = vi.mocked(secureFetch).getMockImplementation()!;
      let queries = 0;
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
        const [[method] = []] = JSON.parse(init?.body ?? '{}').methodCalls ?? [];
        if (method === 'Email/query' && queries++ === 0) {
          return { ok: true, json: async () => ({ methodResponses: [['error', { type: 'serverFail' }, '0']] }) };
        }
        return lookup(url, init);
      });
      const push = { kind: 'jmap-state-change', accountLabel: 'alice', changed: '{"jmap-primary":{"EmailDelivery":"s"}}' };

      await Promise.all([pushBackgroundTask(push), pushBackgroundTask(push)]);

      // The first says that something came; the second names it.
      const ids = showNotification.mock.calls.map((call) => ((call as unknown[])[0] as { notificationId: string }).notificationId);
      expect(ids).toEqual([
        `mail-unknown:${LOCAL}`,
        `mail:${LOCAL.length}:${LOCAL}:jmap-primary:before`,
        `mail:${LOCAL.length}:${LOCAL}:jmap-primary:after`,
      ]);
    });

    it('checks the changed group mailbox instead of personal mail on a state-only push', async () => {
      const queriedAccounts: string[] = [];
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.endsWith('/.well-known/jmap')) {
          return {
            ok: true,
            json: async () => ({
              apiUrl: 'https://mail.example.com/jmap/',
              primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
              accounts: { 'jmap-primary': {}, team: {} },
            }),
          };
        }
        const calls = JSON.parse(init?.body ?? '{}').methodCalls as Array<[string, Record<string, any>, string]>;
        const [[method, args]] = calls;
        queriedAccounts.push(`${method}:${args.accountId}`);
        if (method === 'Mailbox/get') {
          return { ok: true, json: async () => ({ methodResponses: [[method, { list: [{ id: 'team-inbox', role: 'inbox' }] }, '0']] }) };
        }
        if (method === 'Email/query') {
          return { ok: true, json: async () => ({ methodResponses: [[method, { ids: args.accountId === 'team' ? ['gm1'] : [] }, '0']] }) };
        }
        return {
          ok: true,
          json: async () => ({
            methodResponses: calls.map(([name, , id]) => (name === 'Mailbox/get'
              ? [name, { list: [{ id: 'team-inbox', role: 'inbox' }] }, id]
              : [name, { list: [{ id: 'gm1', threadId: 't1', keywords: {}, subject: 'Team', from: [{ email: 'sender@example.org' }] }] }, id])),
          }),
        };
      });

      await pushBackgroundTask({
        kind: 'jmap-state-change',
        accountLabel: 'alice',
        changed: JSON.stringify({
          'jmap-primary': { ContactCard: 'c1' },
          team: { EmailDelivery: 's1' },
          foreign: { EmailDelivery: 's2' },
        }),
      });

      expect(queriedAccounts).toEqual(['Mailbox/get:team', 'Email/query:team', 'Email/get:team', 'Email/get:team']);
      expect(showNotification).toHaveBeenCalledTimes(1);
      expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({
        notificationId: `mail:${LOCAL.length}:${LOCAL}:team:gm1`,
        emailId: 'gm1',
        accountId: LOCAL,
        jmapAccountId: 'team',
        notified: { accountId: LOCAL, ids: ['team/gm1'] },
      }));
    });

    it('still checks remaining changed accounts when one shared account fails on a state-only push', async () => {
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.endsWith('/.well-known/jmap')) {
          return {
            ok: true,
            json: async () => ({
              apiUrl: 'https://mail.example.com/jmap/',
              primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
              accounts: { 'jmap-primary': {}, broken: {} },
            }),
          };
        }
        const calls = JSON.parse(init?.body ?? '{}').methodCalls as Array<[string, Record<string, any>, string]>;
        const [[method, args]] = calls;
        if (args.accountId === 'broken') {
          return { ok: true, json: async () => ({ methodResponses: [['error', { type: 'forbidden' }, '0']] }) };
        }
        if (method === 'Mailbox/get') {
          return { ok: true, json: async () => ({ methodResponses: [[method, { list: [{ id: 'own-inbox', role: 'inbox' }] }, '0']] }) };
        }
        if (method === 'Email/query') {
          return { ok: true, json: async () => ({ methodResponses: [[method, { ids: ['pm1'] }, '0']] }) };
        }
        return {
          ok: true,
          json: async () => ({
            methodResponses: calls.map(([name, , id]) => (name === 'Mailbox/get'
              ? [name, { list: [{ id: 'own-inbox', role: 'inbox' }] }, id]
              : [name, { list: [{ id: 'pm1', threadId: 't1', keywords: {}, subject: 'Personal', from: [{ email: 'sender@example.org' }] }] }, id])),
          }),
        };
      });

      await pushBackgroundTask({
        kind: 'jmap-state-change',
        accountLabel: 'alice',
        changed: JSON.stringify({
          broken: { EmailDelivery: 's1' },
          'jmap-primary': { EmailDelivery: 's2' },
        }),
      });

      expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({
        notificationId: `mail:${LOCAL.length}:${LOCAL}:jmap-primary:pm1`,
        emailId: 'pm1',
        accountId: LOCAL,
        jmapAccountId: 'jmap-primary',
      }));
    });
  });

  it('stays quiet when the lookup worked and found nothing new', async () => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url.endsWith('/.well-known/jmap')) {
        return { ok: true, json: async () => ({ apiUrl: 'https://mail.example.com/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' } }) };
      }
      return { ok: true, json: async () => ({ methodResponses: [['Email/get', { list: [{ id: 'm1', keywords: { $seen: true } }] }, '0']] }) };
    });
    await pushBackgroundTask({ kind: 'jmap-email-push', accountLabel: 'alice', accountId: 'jmap-primary', emailIds: '["m1"]' });

    expect(showNotification).not.toHaveBeenCalled();
  });

  it("says a message has no subject in the app's language", async () => {
    await AsyncStorage.setItem('webmail:locale:v1', JSON.stringify({ override: 'de' }));
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (url.endsWith('/.well-known/jmap')
        ? {
          apiUrl: 'https://mail.example.com/jmap/',
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
          accounts: { 'jmap-primary': {} },
        }
        : {
          methodResponses: [[
            'Email/get',
            { list: [{ id: 'm1', threadId: 't1', keywords: {}, subject: '', from: [{ email: 'bob@example.com' }] }] },
            '0',
          ]],
        }),
    }));

    await pushBackgroundTask({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'jmap-primary',
      emailIds: JSON.stringify(['m1']),
    });

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ emailId: 'm1', body: '(Kein Betreff)' }));
  });

  it('includes preview and action labels on notification', async () => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (url.endsWith('/.well-known/jmap')
        ? {
          apiUrl: 'https://mail.example.com/jmap/',
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
          accounts: { 'jmap-primary': {} },
        }
        : {
          methodResponses: [[
            'Email/get',
            { list: [{ id: 'm1', threadId: 't1', keywords: {}, subject: 'Hello', preview: 'World snippet', from: [{ name: 'Bob', email: 'bob@example.com' }] }] },
            '0',
          ]],
        }),
    }));

    await pushBackgroundTask({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'jmap-primary',
      emailIds: JSON.stringify(['m1']),
    });

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({
      emailId: 'm1',
      title: 'Bob',
      body: 'Hello',
      preview: 'World snippet',
      markReadLabel: expect.any(String),
      deleteLabel: expect.any(String),
      replyLabel: expect.any(String),
    }));
  });

  it('drops a leading style sheet from the notification preview (webmail #1136)', async () => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (url.endsWith('/.well-known/jmap')
        ? {
          apiUrl: 'https://mail.example.com/jmap/',
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
          accounts: { 'jmap-primary': {} },
        }
        : {
          methodResponses: [[
            'Email/get',
            { list: [{ id: 'm1', threadId: 't1', keywords: {}, subject: 'Sale', preview: '@media screen and (min-width:600px){.hide{display:none!important}} Our autumn sale\nstarts today', from: [{ name: 'Shop', email: 'news@shop.example' }] }] },
            '0',
          ]],
        }),
    }));

    await pushBackgroundTask({
      kind: 'jmap-email-push',
      accountLabel: 'alice',
      accountId: 'jmap-primary',
      emailIds: JSON.stringify(['m1']),
    });

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({
      emailId: 'm1',
      preview: 'Our autumn sale starts today',
    }));
  });

  it('handles markRead action via detached JMAP', async () => {
    const postCalls: any[] = [];
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, opts?: any) => {
      if (opts?.body) {
        postCalls.push(JSON.parse(opts.body));
      }
      return {
        ok: true,
        json: async () => (url.endsWith('/.well-known/jmap')
          ? {
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }
          : { methodResponses: [['Email/set', { updated: { m1: {} } }, '0']] }),
      };
    });

    await handleNotificationAction({
      action: 'markRead',
      emailId: 'm1',
      accountId: LOCAL,
    });

    expect(postCalls.length).toBe(1);
    expect(postCalls[0].methodCalls).toEqual([
      ['Email/set', { accountId: 'jmap-primary', update: { m1: { 'keywords/$seen': true } } }, '0'],
    ]);
  });

  it('handles delete action by moving email to trash', async () => {
    const postCalls: any[] = [];
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, opts?: any) => {
      if (opts?.body) {
        postCalls.push(JSON.parse(opts.body));
      }
      return {
        ok: true,
        json: async () => (url.endsWith('/.well-known/jmap')
          ? {
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }
          : {
            methodResponses: [
              ['Mailbox/get', { list: [{ id: 'trash-box', role: 'trash' }] }, '0'],
              ['Email/set', { updated: { m1: {} } }, '0'],
            ],
          }),
      };
    });

    await handleNotificationAction({
      'bulwark.notification.action': 'delete',
      'bulwark.notification.emailId': 'm1',
      'bulwark.notification.accountId': LOCAL,
    });

    expect(postCalls.length).toBe(2);
    expect(postCalls[1].methodCalls).toEqual([
      ['Email/set', { accountId: 'jmap-primary', update: { m1: { mailboxIds: { 'trash-box': true } } } }, '0'],
    ]);
  });

  it.each([
    ['trash-and-read', { mailboxIds: { 'trash-box': true }, 'keywords/$seen': true }],
    ['trash', { mailboxIds: { 'trash-box': true } }],
    // Never destroyed from a notification (#68), but not marked read either.
    ['permanent', { mailboxIds: { 'trash-box': true } }],
  ])('follows the delete action setting "%s" (#86)', async (deleteAction, patch) => {
    await AsyncStorage.setItem('webmail:settings:v1', JSON.stringify({ deleteAction }));
    const postCalls: any[] = [];
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, opts?: any) => {
      if (opts?.body) postCalls.push(JSON.parse(opts.body));
      return {
        ok: true,
        json: async () => (url.endsWith('/.well-known/jmap')
          ? {
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }
          : {
            methodResponses: [
              ['Mailbox/get', { list: [{ id: 'trash-box', role: 'trash' }] }, '0'],
              ['Email/set', { updated: { m1: {} } }, '0'],
            ],
          }),
      };
    });

    await handleNotificationAction({ action: 'delete', emailId: 'm1', accountId: LOCAL });

    expect(postCalls[1].methodCalls).toEqual([
      ['Email/set', { accountId: 'jmap-primary', update: { m1: patch } }, '0'],
    ]);
  });

  it.each([
    ['has no trash mailbox', ['Mailbox/get', { list: [{ id: 'inbox', role: 'inbox' }] }, '0']],
    ['cannot list mailboxes', ['error', { type: 'accountNotFound' }, '0']],
  ])('never destroys from a notification when the account %s', async (_label, mailboxResponse) => {
    const postCalls: any[] = [];
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, opts?: any) => {
      if (opts?.body) postCalls.push(JSON.parse(opts.body));
      return {
        ok: true,
        json: async () => (url.endsWith('/.well-known/jmap')
          ? {
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }
          : { methodResponses: [mailboxResponse] }),
      };
    });

    await handleNotificationAction({ action: 'delete', emailId: 'm1', accountId: LOCAL, jmapAccountId: 'shared' });

    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].methodCalls[0][0]).toBe('Mailbox/get');
    expect(postCalls[0].methodCalls[0][1].accountId).toBe('shared');
  });
  describe('Archive and Copy code', () => {
    const WEBMAIL = 'https://webmail.example.com';
    const session = {
      apiUrl: 'https://mail.example.com/jmap/',
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
      accounts: { 'jmap-primary': {} },
    };

    async function turnArchivingOff() {
      await AsyncStorage.setItem('account-registry', JSON.stringify({
        state: { accounts: [{ id: LOCAL, username: 'alice', serverUrl: 'https://mail.example.com', webmailUrl: WEBMAIL }] },
      }));
      await AsyncStorage.setItem('org-policy-cache', JSON.stringify({
        state: {
          byAccount: {
            [LOCAL]: {
              policy: { restrictions: {}, features: { archiveActionEnabled: false }, defaults: {}, themePolicy: {}, scopes: [] },
              partial: false,
              fetchedAt: 1,
              webmailUrl: WEBMAIL,
            },
          },
        },
        version: 0,
      }));
    }

    function serveEmail(email: Record<string, unknown>) {
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => ({
        ok: true,
        json: async () => (url.endsWith('/.well-known/jmap')
          ? session
          : { methodResponses: [['Email/get', { list: [{ id: 'm1', threadId: 't1', keywords: {}, from: [{ email: 'bob@example.com' }], ...email }] }, '0']] }),
      }));
    }

    const push = { kind: 'jmap-email-push', accountLabel: 'alice', accountId: 'jmap-primary', emailIds: JSON.stringify(['m1']) };

    it('offers Archive unless the organisation turned archiving off', async () => {
      serveEmail({ subject: 'Hello' });
      await pushBackgroundTask(push);
      expect(showNotification).toHaveBeenLastCalledWith(expect.objectContaining({ emailId: 'm1', archiveLabel: 'Archive' }));

      await turnArchivingOff();
      await AsyncStorage.removeItem('push:notifiedIds:v1:' + LOCAL);
      await AsyncStorage.removeItem('push:lastNotifiedEmailId:v2:' + LOCAL);
      await pushBackgroundTask(push);
      expect(showNotification).toHaveBeenCalledTimes(2);
      expect((showNotification.mock.calls[1] as unknown[])[0]).not.toHaveProperty('archiveLabel', 'Archive');
    });

    it('offers to copy the code of a fresh sign-in mail, unless verification codes are hidden', async () => {
      serveEmail({ subject: 'Your verification code is 482913', receivedAt: new Date().toISOString() });
      await pushBackgroundTask(push);
      expect(showNotification).toHaveBeenLastCalledWith(expect.objectContaining({
        verificationCode: '482913',
        copyCodeLabel: 'Copy code 482913',
        codeCopiedLabel: 'Code copied',
      }));

      await AsyncStorage.setItem('webmail:settings:v1', JSON.stringify({ showVerificationCodes: false }));
      await AsyncStorage.removeItem('push:notifiedIds:v1:' + LOCAL);
      await AsyncStorage.removeItem('push:lastNotifiedEmailId:v2:' + LOCAL);
      await pushBackgroundTask(push);
      expect((showNotification.mock.calls[1] as unknown[])[0]).not.toHaveProperty('verificationCode');
    });

    it('offers no code for mail without one', async () => {
      serveEmail({ subject: 'Lunch on Friday?', preview: 'Room 4821 at noon', receivedAt: new Date().toISOString() });
      await pushBackgroundTask(push);
      expect((showNotification.mock.calls[0] as unknown[])[0]).not.toHaveProperty('verificationCode');
    });

    function serveArchive(mailboxes: unknown[], postCalls: any[]) {
      (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, opts?: any) => {
        const body = opts?.body ? JSON.parse(opts.body) : null;
        if (body) postCalls.push(body);
        const methods = (body?.methodCalls ?? []).map((c: unknown[]) => c[0]);
        return {
          ok: true,
          json: async () => (url.endsWith('/.well-known/jmap')
            ? session
            : methods[0] === 'Mailbox/get'
              ? {
                methodResponses: [
                  ['Mailbox/get', { list: mailboxes }, 'm'],
                  ['Email/get', { list: [{ id: 'm1', mailboxIds: { inbox: true }, receivedAt: '2026-11-03T10:00:00Z' }] }, 'e'],
                ],
              }
              : {
                methodResponses: [
                  ...(methods[0] === 'Mailbox/set' ? [['Mailbox/set', { created: { archive: { id: 'new-archive' } } }, 'folders']] : []),
                  ['Email/set', { updated: { m1: null } }, 'write'],
                ],
              }),
        };
      });
    }

    it('handles the archive action by moving the message to the Archive folder', async () => {
      const postCalls: any[] = [];
      serveArchive([{ id: 'inbox', name: 'Inbox', role: 'inbox' }, { id: 'arch', name: 'Archive', role: 'archive' }], postCalls);
      await handleNotificationAction({ action: 'archive', emailId: 'm1', accountId: LOCAL });
      expect(postCalls).toHaveLength(2);
      expect(postCalls[1].methodCalls).toEqual([
        ['Email/set', { accountId: 'jmap-primary', update: { m1: { mailboxIds: { arch: true } } } }, 'write'],
      ]);
    });

    it('makes the Archive folder for the archive action where the account has none', async () => {
      const postCalls: any[] = [];
      serveArchive([{ id: 'inbox', name: 'Inbox', role: 'inbox' }], postCalls);
      await handleNotificationAction({ action: 'archive', emailId: 'm1', accountId: LOCAL });
      expect(postCalls[1].methodCalls).toEqual([
        ['Mailbox/set', { accountId: 'jmap-primary', create: { archive: { name: 'Archive', parentId: null, role: 'archive' } } }, 'folders'],
        ['Email/set', { accountId: 'jmap-primary', update: { m1: { mailboxIds: { '#archive': true } } } }, 'write'],
      ]);
    });

    it('does not archive once the organisation turned archiving off', async () => {
      await turnArchivingOff();
      const postCalls: any[] = [];
      serveArchive([{ id: 'arch', name: 'Archive', role: 'archive' }], postCalls);
      await handleNotificationAction({ action: 'archive', emailId: 'm1', accountId: LOCAL });
      expect(postCalls).toHaveLength(0);
    });
  });
});

describe('pushes for device sync (#34)', () => {
  const LOCAL = 'alice@mail.example.com';
  const showNotification = vi.fn(async () => undefined);
  const stateChange = (changed: Record<string, Record<string, string>>) => ({
    kind: 'jmap-state-change',
    accountLabel: 'alice',
    accountId: Object.keys(changed)[0],
    emailIds: '[]',
    changed: JSON.stringify(changed),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await AsyncStorage.clear();
    await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([LOCAL]));
    await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'jmap-primary' }));
    (NativeModules as Record<string, unknown>).BulwarkFcm = { showNotification };
    (jmapClient.getStoredCredentials as ReturnType<typeof vi.fn>).mockResolvedValue({
      serverUrl: 'https://mail.example.com',
      username: 'alice',
      password: 'secret',
    });
    (secureFetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, status: 500 });
  });

  afterEach(() => {
    delete (NativeModules as Record<string, unknown>).BulwarkFcm;
  });

  it('tells contact and calendar changes from new mail', () => {
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { ContactCard: 's1', AddressBook: 's2' } })))).toBe(true);
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { CalendarEvent: 'e1' }, b: { Calendar: 'c1' } })))).toBe(true);
    // Mail in any account of the map, an EmailPush, or a map it can't read: as before.
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { ContactCard: 's1' }, b: { EmailDelivery: 'm1' } })))).toBe(false);
    expect(carriesNoMail(parseRelayPushData({ kind: 'jmap-email-push', accountId: 'a', emailIds: '["m1"]' }))).toBe(false);
    expect(carriesNoMail(parseRelayPushData({ kind: 'jmap-state-change', emailIds: '[]', changed: '{}' }))).toBe(false);
    expect(carriesNoMail(parseRelayPushData({ kind: 'jmap-state-change', emailIds: '[]' }))).toBe(false);
  });

  it('neither looks for mail nor notifies for a change without new mail', async () => {
    await pushBackgroundTask(stateChange({ 'jmap-primary': { ContactCard: 's1' }, team: { CalendarEvent: 'e1' } }));
    expect(jmapClient.getStoredCredentials).not.toHaveBeenCalled();
    expect(secureFetch).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('still checks for mail when the map carries new mail', async () => {
    await pushBackgroundTask(stateChange({ 'jmap-primary': { EmailDelivery: 'm1', ContactCard: 's1' } }));
    expect(jmapClient.getStoredCredentials).toHaveBeenCalledWith(LOCAL);
  });

  // kind (undefined: none), changed (undefined: none) → whether the push may
  // carry mail. The same table as "reads a push the same way as the push task"
  // in PushRoutingTest.kt, whose startMailTask must agree.
  const STATE = 'jmap-state-change';
  const EMAIL_PUSH = 'jmap-email-push';
  const MAIL_CASES: Array<[string | undefined, string | undefined, boolean]> = [
    // No readable map: as before device sync.
    [STATE, undefined, true],
    [STATE, '', true],
    [STATE, 'not json', true],
    [STATE, '[1]', true],
    [STATE, '{}', true],
    // A map that names no type is read like a missing one.
    [STATE, '{"c":{}}', true],
    [STATE, '{"c":{},"team":{}}', true],
    // An account entry that can't be read may be mail.
    [STATE, '{"c":null}', true],
    [STATE, '{"c":"garbled","team":{"ContactCard":"s"}}', true],
    [STATE, '{"c":[],"team":{"ContactCard":"s"}}', true],
    [STATE, '{"c":5}', true],
    // Mail types anywhere in the map.
    [STATE, '{"c":{"EmailDelivery":"s"}}', true],
    [STATE, '{"c":{"Email":"s","EmailDelivery":"d"}}', true],
    [STATE, '{"c":{"Mailbox":"s"}}', true],
    [STATE, '{"c":{"Email":"s"},"team":{"EmailDelivery":"d"}}', true],
    [STATE, '{"c":{"ContactCard":"s1"},"team":{"EmailDelivery":"s2"}}', true],
    // Only a StateChange can say it carries no mail.
    [undefined, '{"c":{"ContactCard":"s"}}', true],
    [EMAIL_PUSH, '{"c":{"EmailDelivery":"s"}}', true],
    [EMAIL_PUSH, undefined, true],
    // Contact and calendar changes, and types that say nothing about mail.
    [STATE, '{"c":{"ContactCard":"s1","AddressBook":"s2"}}', false],
    [STATE, '{"c":{"CalendarEvent":"e1"},"team":{"Calendar":"c1"}}', false],
    [STATE, '{"c":{"ContactCard":"s"},"team":{}}', false],
    [STATE, '{"elsewhere":{"ContactCard":"s"}}', false],
    [STATE, '{"c":{"Thread":"t1","ContactCard":"s1"}}', false],
    // Email without EmailDelivery: mail read, moved or deleted (#96).
    [STATE, '{"c":{"Email":"s"}}', false],
    [STATE, '{"c":{"Email":"s1","Mailbox":"s2","Thread":"t1"}}', false],
    [STATE, '{"c":{"ContactCard":"s1"},"team":{"Email":"s2"}}', false],
  ];

  it('reads a push the same way as the native router', () => {
    for (const [kind, changed, mail] of MAIL_CASES) {
      const data: Record<string, string> = { accountLabel: 'alice', accountId: 'c', emailIds: '[]' };
      if (kind !== undefined) data.kind = kind;
      if (changed !== undefined) data.changed = changed;
      expect(carriesNoMail(parseRelayPushData(data)), `kind=${kind} changed=${changed}`).toBe(!mail);
    }
    // Native code hands `changed` over as a string; a map that is not an
    // object is unreadable in any form.
    expect(carriesNoMail(parseRelayPushData({ kind: STATE, changed: [{ ContactCard: 's' }] }))).toBe(false);
  });

  it("looks for mail when it can't read an account's entry, as the native router does", async () => {
    for (const changed of ['{"jmap-primary":null}', '{"jmap-primary":{}}']) {
      vi.clearAllMocks();
      await pushBackgroundTask({ kind: STATE, accountLabel: 'alice', accountId: 'jmap-primary', emailIds: '[]', changed });
      expect(jmapClient.getStoredCredentials, changed).toHaveBeenCalledWith(LOCAL);
    }
  });

  it('takes a Mailbox change for possible mail, as a subscription from an older build sends it', () => {
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { Mailbox: 's1' } })))).toBe(false);
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { Email: 's1', EmailDelivery: 'd1', Mailbox: 's2' } })))).toBe(false);
    // Email without EmailDelivery is a change to mail already there (#96).
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { Email: 's1', Mailbox: 's2' } })))).toBe(true);
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { CalendarEvent: 'e1' }, b: { Email: 's1' } })))).toBe(true);
    // Types that are neither mail nor device sync say nothing about mail.
    expect(carriesNoMail(parseRelayPushData(stateChange({ a: { Thread: 't1', ContactCard: 's1' } })))).toBe(true);
  });

  it('notifies new mail from a subscription that listens to Email and Mailbox', async () => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }),
        };
      }
      // The legacy path: the inbox, its newest unread ids, then the messages.
      const [[name]] = JSON.parse(init?.body ?? '{}').methodCalls;
      const body = name === 'Mailbox/get'
        ? { list: [{ id: 'inbox', role: 'inbox' }] }
        : name === 'Email/query'
          ? { ids: ['m1'] }
          : { list: [{ id: 'm1', threadId: 't1', keywords: {}, subject: 'Hi', from: [{ email: 'bob@example.com' }] }] };
      return { ok: true, json: async () => ({ methodResponses: [[name, body, '0']] }) };
    });

    await pushBackgroundTask(stateChange({ 'jmap-primary': { Email: 's1', EmailDelivery: 'd1', Mailbox: 's2' } }));

    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ emailId: 'm1', accountId: LOCAL }));
  });
});

// Stalwart keeps a subscription for seven days from its last refresh.
describe('pushBackgroundTask keeps the push subscription alive', () => {
  const LOCAL = 'alice@mail.example.com';
  const DAY = 86_400_000;
  const showNotification = vi.fn(async () => undefined);
  const server = { deviceClientId: 'dcid-ours', expires: '', calls: [] as string[], failPush: false };

  const push = () => pushBackgroundTask({
    kind: 'jmap-email-push',
    accountLabel: 'alice',
    accountId: 'jmap-primary',
    emailIds: JSON.stringify(['m1']),
  });
  const recorded = (msFromNow: number) => AsyncStorage.setItem(`push:subscriptionExpires:v1:${LOCAL}`, new Date(Date.now() + msFromNow).toISOString());

  beforeEach(async () => {
    vi.clearAllMocks();
    await AsyncStorage.clear();
    await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([LOCAL]));
    await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'jmap-primary' }));
    await AsyncStorage.setItem(`push:subscriptionId:v2:${LOCAL}`, 'b');
    await AsyncStorage.setItem(`push:deviceClientId:v2:${LOCAL}`, 'dcid-ours');
    (NativeModules as Record<string, unknown>).BulwarkFcm = { showNotification };
    (jmapClient.getStoredCredentials as ReturnType<typeof vi.fn>).mockResolvedValue({
      serverUrl: 'https://mail.example.com',
      username: 'alice',
      password: 'secret',
    });
    Object.assign(server, { deviceClientId: 'dcid-ours', expires: new Date(Date.now() + 2 * DAY).toISOString(), calls: [], failPush: false });
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }),
        };
      }
      const calls = JSON.parse(init?.body ?? '{}').methodCalls as Array<[string, Record<string, any>, string]>;
      if (server.failPush && calls[0][0].startsWith('PushSubscription/')) return { ok: false, status: 500 };
      const methodResponses = calls.map(([name, args, id]) => {
        server.calls.push(name);
        if (name === 'PushSubscription/set') {
          // Stalwart clamps the expiry and answers the update with null.
          server.expires = new Date(Date.now() + 7 * DAY).toISOString().replace(/\.\d+Z$/, 'Z');
          return [name, { updated: { [Object.keys(args.update)[0]]: null } }, id];
        }
        if (name === 'PushSubscription/get') {
          return [name, { list: [{ id: 'b', deviceClientId: server.deviceClientId, expires: server.expires }] }, id];
        }
        return [name, { list: [{ id: 'm1', threadId: 't1', keywords: {}, subject: 'Hi', from: [{ email: 'bob@example.com' }] }] }, id];
      });
      return { ok: true, json: async () => ({ methodResponses }) };
    });
  });

  afterEach(() => {
    delete (NativeModules as Record<string, unknown>).BulwarkFcm;
  });

  it('extends a subscription with less than six days left and records what the server settled on', async () => {
    await recorded(2 * DAY);
    await push();
    expect(showNotification).toHaveBeenCalled();
    expect(server.calls).toEqual(['Email/get', 'Mailbox/get', 'Email/get', 'PushSubscription/get', 'PushSubscription/set', 'PushSubscription/get']);
    expect(await AsyncStorage.getItem(`push:subscriptionExpires:v1:${LOCAL}`)).toBe(server.expires);

    // Recorded now: the next pushes leave it alone for a day.
    server.calls = [];
    await AsyncStorage.multiRemove([`push:notifiedIds:v1:${LOCAL}`, `push:lastNotifiedEmailId:v2:${LOCAL}`]);
    await push();
    expect(server.calls).toEqual(['Email/get', 'Mailbox/get', 'Email/get']);
  });

  it('extends it also when the push brings nothing new to show', async () => {
    await recorded(2 * DAY);
    await AsyncStorage.setItem(`push:notifiedIds:v1:${LOCAL}`, JSON.stringify(['m1']));
    await push();
    expect(showNotification).not.toHaveBeenCalled();
    expect(server.calls).toContain('PushSubscription/set');
  });

  it('asks the server when the recorded expiry has passed or is unknown, which may be stale', async () => {
    for (const setup of [
      () => recorded(-DAY),
      () => AsyncStorage.removeItem(`push:subscriptionExpires:v1:${LOCAL}`),
    ]) {
      // The server's copy runs out in two days: extended.
      Object.assign(server, { expires: new Date(Date.now() + 2 * DAY).toISOString(), calls: [] });
      await AsyncStorage.multiRemove([`push:notifiedIds:v1:${LOCAL}`, `push:lastNotifiedEmailId:v2:${LOCAL}`]);
      await setup();
      await push();
      expect(server.calls).toEqual(['Email/get', 'Mailbox/get', 'Email/get', 'PushSubscription/get', 'PushSubscription/set', 'PushSubscription/get']);
      expect(await AsyncStorage.getItem(`push:subscriptionExpires:v1:${LOCAL}`)).toBe(server.expires);

      // The server's copy has a week left: recorded, not written.
      const serverExpires = new Date(Date.now() + 6.5 * DAY).toISOString();
      Object.assign(server, { expires: serverExpires, calls: [] });
      await AsyncStorage.multiRemove([`push:notifiedIds:v1:${LOCAL}`, `push:lastNotifiedEmailId:v2:${LOCAL}`]);
      await setup();
      await push();
      expect(server.calls).toEqual(['Email/get', 'Mailbox/get', 'Email/get', 'PushSubscription/get']);
      expect(await AsyncStorage.getItem(`push:subscriptionExpires:v1:${LOCAL}`)).toBe(serverExpires);
    }
  });

  it('leaves alone a subscription with time left and one push was turned off for', async () => {
    for (const setup of [
      () => recorded(6.5 * DAY),
      async () => {
        await recorded(2 * DAY);
        await AsyncStorage.setItem(`push:optedOut:v1:${LOCAL}`, '1');
      },
    ]) {
      server.calls = [];
      await AsyncStorage.multiRemove([`push:notifiedIds:v1:${LOCAL}`, `push:lastNotifiedEmailId:v2:${LOCAL}`]);
      await AsyncStorage.removeItem(`push:optedOut:v1:${LOCAL}`);
      await setup();
      await push();
      expect(server.calls).toEqual(['Email/get', 'Mailbox/get', 'Email/get']);
    }
  });

  it("does not extend another device's subscription that reuses the recorded id", async () => {
    await recorded(2 * DAY);
    server.deviceClientId = 'dcid-someone-else';
    await push();
    expect(server.calls).toEqual(['Email/get', 'Mailbox/get', 'Email/get', 'PushSubscription/get']);
  });

  it('still notifies when the server cannot be asked about the subscription', async () => {
    await recorded(2 * DAY);
    server.failPush = true;
    await push();
    expect(showNotification).toHaveBeenCalled();
  });
});

describe('selectNotifiableEmails', () => {
  const email = (id: string, keywords: Record<string, boolean> = {}): Email =>
    ({ id, threadId: 't', keywords, mailboxIds: {}, size: 0, receivedAt: '', hasAttachment: false } as Email);

  it('drops read, junk, draft and already-notified messages', () => {
    const out = selectNotifiableEmails(
      [email('a'), email('b', { $seen: true }), email('c', { $junk: true }), email('e', { $draft: true }), email('d')],
      ['d'],
    );
    expect(out.map((e) => e.id)).toEqual(['a']);
  });
});

describe('senderFaviconsAllowed', () => {
  const KEY = 'webmail:settings:v1';

  it('follows the "Sender Favicons" setting the settings store persisted', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ senderFavicons: false }));
    expect(await senderFaviconsAllowed()).toBe(false);
    await AsyncStorage.setItem(KEY, JSON.stringify({ senderFavicons: true }));
    expect(await senderFaviconsAllowed()).toBe(true);
  });

  it('defaults to off like the store, and skips icons when the settings are unreadable', async () => {
    await AsyncStorage.removeItem(KEY);
    expect(await senderFaviconsAllowed()).toBe(false);
    // Settings saved before the key existed: the store fills in its default (off).
    await AsyncStorage.setItem(KEY, JSON.stringify({ emailNotificationsEnabled: true }));
    expect(await senderFaviconsAllowed()).toBe(false);
    await AsyncStorage.setItem(KEY, '{not json');
    expect(await senderFaviconsAllowed()).toBe(false);
    await AsyncStorage.removeItem(KEY);
  });
});

describe('pushBackgroundTask DND, mutes and body-code fallback', () => {
  const LOCAL = 'alice@mail.example.com';
  const showNotification = vi.fn(async () => undefined);
  const calls: string[] = [];

  const push = () => pushBackgroundTask({
    kind: 'jmap-email-push',
    accountLabel: 'alice',
    accountId: 'jmap-primary',
    emailIds: JSON.stringify(['m1']),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    calls.length = 0;
    await AsyncStorage.clear();
    await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([LOCAL]));
    await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'jmap-primary' }));
    (NativeModules as Record<string, unknown>).BulwarkFcm = { showNotification };
    (jmapClient.getStoredCredentials as ReturnType<typeof vi.fn>).mockResolvedValue({
      serverUrl: 'https://mail.example.com',
      username: 'alice',
      password: 'secret',
    });
  });

  afterEach(() => {
    delete (NativeModules as Record<string, unknown>).BulwarkFcm;
  });

  it('exits before fetching emails while Do Not Disturb is active', async () => {
    await AsyncStorage.setItem('webmail:settings:v1', JSON.stringify({ doNotDisturb: true }));
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }),
        };
      }
      calls.push('jmap');
      return { ok: true, json: async () => ({ methodResponses: [] }) };
    });
    await push();
    expect(calls).toEqual([]);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('shows no generic notification either while Do Not Disturb is active', async () => {
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ ok: false, status: 503 }));
    const two = ['alice@one.example.com', 'alice@two.example.net'];
    const eachWay = async () => {
      // A lookup that fails, then a push that fits two logins.
      await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify([LOCAL]));
      await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [LOCAL]: 'jmap-primary' }));
      await push();
      await AsyncStorage.setItem('push:accountIds:v1', JSON.stringify(two));
      await AsyncStorage.setItem('push:jmapAccountIds:v1', JSON.stringify({ [two[0]]: 'jmap-primary', [two[1]]: 'jmap-primary' }));
      await push();
    };

    await AsyncStorage.setItem('webmail:settings:v1', JSON.stringify({ doNotDisturb: true }));
    await eachWay();
    expect(showNotification).not.toHaveBeenCalled();
    // Each login's server is still asked, to keep its subscription alive.
    expect(secureFetch).toHaveBeenCalledTimes(3);

    await AsyncStorage.removeItem('webmail:settings:v1');
    await eachWay();
    expect(showNotification).toHaveBeenCalledTimes(2);
  });

  it('suppresses notifications for messages in muted folders', async () => {
    await AsyncStorage.setItem('webmail:settings:v1', JSON.stringify({
      notificationMutes: { accounts: [], mailboxes: { 'jmap-primary/news': true } },
    }));
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }),
        };
      }
      const reqCalls = JSON.parse(init?.body ?? '{}').methodCalls as Array<[string, Record<string, any>, string]>;
      return {
        ok: true,
        json: async () => ({
          methodResponses: reqCalls.map(([name, , id]) => (
            name === 'Email/get'
              ? [name, { list: [{ id: 'm1', threadId: 't1', mailboxIds: { news: true }, keywords: {}, subject: 'Newsletter', preview: 'Sale', receivedAt: new Date().toISOString() }] }, id]
              : [name, { list: [{ id: 'inbox', role: 'inbox' }] }, id]
          )),
        }),
      };
    });
    await push();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('falls back to a bounded body fetch when subject and preview have no code', async () => {
    const receivedAt = new Date().toISOString();
    (secureFetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/.well-known/jmap')) {
        return {
          ok: true,
          json: async () => ({
            apiUrl: 'https://mail.example.com/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-primary' },
            accounts: { 'jmap-primary': {} },
          }),
        };
      }
      const reqCalls = JSON.parse(init?.body ?? '{}').methodCalls as Array<[string, Record<string, any>, string]>;
      reqCalls.forEach(([name, , id]) => calls.push(`${name}:${id}`));
      return {
        ok: true,
        json: async () => ({
          methodResponses: reqCalls.map(([name, args, id]) => {
            if (name === 'Email/get' && id === 'b0') {
              expect(args.maxBodyValueBytes).toBe(200_000);
              return [name, {
                list: [{
                  id: 'm1',
                  htmlBody: [{ partId: 'h1', type: 'text/html' }],
                  bodyValues: { h1: { value: '<p>Your verification code is 739154</p>' } },
                }],
              }, id];
            }
            if (name === 'Email/get') {
              return [name, {
                list: [{
                  id: 'm1',
                  threadId: 't1',
                  mailboxIds: { inbox: true },
                  keywords: {},
                  subject: 'Sign in',
                  preview: 'Open this message to confirm your sign in.',
                  receivedAt,
                  from: [{ name: 'Auth', email: 'auth@example.com' }],
                }],
              }, id];
            }
            return [name, { list: [{ id: 'inbox', role: 'inbox' }] }, id];
          }),
        }),
      };
    });
    await push();
    expect(calls).toContain('Email/get:b0');
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({
      emailId: 'm1',
      verificationCode: '739154',
    }));
  });
});
