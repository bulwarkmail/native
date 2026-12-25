import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { acceptSignInLink, createGuardedNavRefBinder, enterLinkAccount, handleDeepLink, parseDeepLink, parseSignInLink, shareToDeepLink, waitForNavigationReady } from '../linking';
import { usePendingMailFolder } from '../pending-mail-folder';
import { usePendingSignInLinkStore } from '../pending-sign-in-link';
import { usePendingSettingsTab } from '../pending-settings-tab';
import { usePendingCalendarOpen } from '../pending-calendar-open';
import { usePendingMailSearch } from '../pending-mail-search';
import { useUnifiedView } from '../unified-view';
import { links } from '../../widgets/clicks';

describe('parseDeepLink', () => {
  it('parses app-scheme mail links', () => {
    expect(parseDeepLink('bulwarkmobile://mail/message/M1')).toEqual({ kind: 'message', emailId: 'M1', accountId: undefined });
    expect(parseDeepLink('bulwarkmobile://mail/thread/T1?account=acc')).toEqual({ kind: 'thread', threadId: 'T1', accountId: 'acc' });
    expect(parseDeepLink('bulwarkmobile://mail/folder/inbox')).toEqual({ kind: 'folder', ref: 'inbox', accountId: undefined });
    expect(parseDeepLink('bulwarkmobile://mail')).toEqual({ kind: 'folder', ref: 'inbox', accountId: undefined });
  });

  it('parses webmail https permalinks, ignoring host and locale prefix', () => {
    expect(parseDeepLink('https://mail.example.com/mail/message/abc%2Fdef')).toEqual({ kind: 'message', emailId: 'abc/def', accountId: undefined });
    expect(parseDeepLink('https://mail.example.com/de/contacts/C9')).toEqual({ kind: 'contact', contactId: 'C9' });
    expect(parseDeepLink('https://mail.example.com/mail?email=legacy')).toEqual({ kind: 'message', emailId: 'legacy', accountId: undefined });
  });

  it('parses calendar, contacts, files and settings links', () => {
    expect(parseDeepLink('bulwarkmobile://calendar/event/E1')).toEqual({ kind: 'calendar', eventId: 'E1' });
    expect(parseDeepLink('bulwarkmobile://calendar/week/2026-08-29')).toEqual({ kind: 'calendar', view: 'week', date: '2026-08-29' });
    expect(parseDeepLink('bulwarkmobile://contacts')).toEqual({ kind: 'contacts' });
    expect(parseDeepLink('bulwarkmobile://files')).toEqual({ kind: 'files' });
    expect(parseDeepLink('bulwarkmobile://settings/notifications')).toEqual({ kind: 'settings', tab: 'notifications' });
    expect(parseDeepLink('bulwarkmobile://settings')).toEqual({ kind: 'settings', tab: undefined });
  });

  it('turns mailto: into a compose link', () => {
    expect(parseDeepLink('mailto:a@b.co?subject=Hi&cc=c@d.co')).toEqual({
      kind: 'compose',
      to: [{ email: 'a@b.co' }],
      cc: [{ email: 'c@d.co' }],
      bcc: [],
      subject: 'Hi',
      body: undefined,
    });
    expect(parseDeepLink('mailto:nope')).toBeNull();
    expect(parseDeepLink('mailto:?subject=Title&body=https%3A%2F%2Fexample.org')).toMatchObject({
      kind: 'compose', to: [], subject: 'Title', body: 'https://example.org',
    });
  });

  it('reads the link MainActivity builds from a SENDTO mailto: intent and its extras', () => {
    // SENDTO mailto: + EXTRA_EMAIL/CC/BCC/SUBJECT/TEXT, each value Uri.encode()d.
    expect(parseDeepLink(
      'mailto:?to=bob%40partner.example&cc=carol%40partner.example&bcc=dave%40partner.example'
      + '&subject=Hi%20there&body=Line%201%0ALine%202',
    )).toEqual({
      kind: 'compose',
      to: [{ email: 'bob@partner.example' }],
      cc: [{ email: 'carol@partner.example' }],
      bcc: [{ email: 'dave@partner.example' }],
      subject: 'Hi there',
      body: 'Line 1\nLine 2',
    });
    // An address in the URI itself plus EXTRA_EMAIL.
    expect(parseDeepLink('mailto:bob@partner.example?to=eve%40partner.example')).toMatchObject({
      to: [{ email: 'bob@partner.example' }, { email: 'eve@partner.example' }],
    });
  });

  it('opens the composer for a mailto: with a sub-address', () => {
    expect(parseDeepLink('mailto:alice+news@partner.example?subject=a+b')).toMatchObject({
      kind: 'compose',
      to: [{ email: 'alice+news@partner.example' }],
      subject: 'a+b',
    });
  });

  it('parses app compose links once per recipient, with form-encoded spaces', () => {
    expect(parseDeepLink('bulwarkmobile://compose?to=alice%2Bnews@partner.example&subject=Hello+World&body=1%2B1')).toEqual({
      kind: 'compose',
      to: [{ email: 'alice+news@partner.example' }],
      cc: [],
      subject: 'Hello World',
      body: '1+1',
    });
  });

  it('keeps the Cc and Bcc recipients of an app compose link, with or without a To', () => {
    expect(parseDeepLink('bulwarkmobile://compose?cc=a%40example.org&subject=Hi')).toEqual({
      kind: 'compose', to: [], cc: [{ email: 'a@example.org' }], subject: 'Hi', body: undefined,
    });
    expect(parseDeepLink('bulwarkmobile://compose?to=a%40example.org&bcc=b%2Bx%40example.org')).toMatchObject({
      to: [{ email: 'a@example.org' }], bcc: [{ email: 'b+x@example.org' }],
    });
  });

  it('parses the widget links: reply, draft, unified views, scheduled and search', () => {
    expect(parseDeepLink('bulwarkmobile://mail/message/M1?account=a%40b&jmapAccount=team&action=reply')).toEqual({
      kind: 'message', emailId: 'M1', accountId: 'a@b', jmapAccountId: 'team', action: 'reply',
    });
    // What the widgets build is what the app reads, thread included.
    const m = { id: 'M/1', threadId: 'T1', accountId: 'a@b', jmapAccountId: 'team' };
    expect(parseDeepLink(links.reply(m))).toEqual({
      kind: 'message', emailId: 'M/1', accountId: 'a@b', jmapAccountId: 'team', threadId: 'T1', action: 'reply',
    });
    expect(parseDeepLink(links.message({ id: 'M2', accountId: 'a@b' }))).toEqual({
      kind: 'message', emailId: 'M2', accountId: 'a@b',
    });
    expect(parseDeepLink('bulwarkmobile://mail/draft/D1')).toEqual({ kind: 'draft', emailId: 'D1', accountId: undefined });
    expect(parseDeepLink('bulwarkmobile://mail/unified?view=starred')).toEqual({ kind: 'unified', view: 'starred' });
    expect(parseDeepLink('bulwarkmobile://mail/unified?role=drafts&view=bogus')).toEqual({ kind: 'unified', role: 'drafts' });
    expect(parseDeepLink('bulwarkmobile://mail/scheduled')).toEqual({ kind: 'scheduled' });
    expect(parseDeepLink('bulwarkmobile://mail/search?q=from%3Aada')).toEqual({ kind: 'search', query: 'from:ada' });
    expect(parseDeepLink('bulwarkmobile://mail/search')).toEqual({ kind: 'search', query: '' });
  });

  it('rejects unknown links', () => {
    expect(parseDeepLink('bulwarkmobile://whatever')).toBeNull();
    expect(parseDeepLink('garbage')).toBeNull();
    expect(parseDeepLink('')).toBeNull();
  });
});

describe('handleDeepLink', () => {
  const nav = () => ({
    isReady: () => true,
    navigate: vi.fn(),
  });

  it('resolves a message to its thread before opening the reader', async () => {
    const navigation = nav();
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M1' },
      { navigation: navigation as never, resolveThreadId: async () => 'T1' },
    );
    expect(ok).toBe(true);
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', { emailId: 'M1', threadId: 'T1' });
  });

  it('hands a message link to the app, which opens it beside the inbox on a wide window', async () => {
    const navigation = nav();
    const openMessage = vi.fn();
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M1', jmapAccountId: 'team', action: 'reply' },
      { navigation: navigation as never, resolveThreadId: async () => 'T1', openMessage },
    );
    expect(ok).toBe(true);
    expect(openMessage).toHaveBeenCalledWith({ emailId: 'M1', threadId: 'T1', jmapAccountId: 'team', action: 'reply' });
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it('drops a message link once the user has switched accounts while it was being looked up', async () => {
    const navigation = nav();
    const openMessage = vi.fn();
    let account = 'acct-a';
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M1' },
      {
        navigation: navigation as never,
        resolveThreadId: async () => {
          account = 'acct-b';
          return 'T1';
        },
        openMessage,
        activeAccount: () => account,
      },
    );
    expect(ok).toBe(false);
    expect(openMessage).not.toHaveBeenCalled();
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it('opens a message link when the account stayed put during the lookup', async () => {
    const navigation = nav();
    const openMessage = vi.fn();
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M1' },
      { navigation: navigation as never, resolveThreadId: async () => 'T1', openMessage, activeAccount: () => 'acct-a' },
    );
    expect(ok).toBe(true);
    expect(openMessage).toHaveBeenCalledWith({ emailId: 'M1', threadId: 'T1' });
  });

  it('gives up when the message cannot be loaded', async () => {
    const navigation = nav();
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M1' },
      { navigation: navigation as never, resolveThreadId: async () => null },
    );
    expect(ok).toBe(false);
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it('opens the event a calendar link names, also on a shared calendar', async () => {
    const navigation = nav();
    expect(parseDeepLink('https://mail.example.com/calendar/event/E1?account=acc-2'))
      .toEqual({ kind: 'calendar', eventId: 'E1', jmapAccountId: 'acc-2' });

    await handleDeepLink(
      { kind: 'calendar', eventId: 'E1', jmapAccountId: 'acc-2' },
      { navigation: navigation as never, resolveThreadId: async () => null },
    );
    expect(usePendingCalendarOpen.getState().consume()).toEqual({
      kind: 'event', eventId: 'acc-2:E1', serverId: 'E1', accountId: 'acc-2',
    });
    expect(navigation.navigate).toHaveBeenCalledWith('MainTabs', { screen: 'Calendar' });

    // A date or view link opens no event (calendar-date-link.test.ts).
    await handleDeepLink(
      { kind: 'calendar', date: '2026-08-29' },
      { navigation: navigation as never, resolveThreadId: async () => null },
    );
    expect(usePendingCalendarOpen.getState().consume()).toBeNull();
  });

  it('switches to the signed-in account a widget event link names first', async () => {
    const navigation = nav();
    const url = links.event({ serverId: 'j', accountId: 'usera@example.org@mail', jmapAccountId: 'd' });
    const link = parseDeepLink(url);
    expect(link).toEqual({ kind: 'calendar', eventId: 'j', jmapAccountId: 'd', accountId: 'usera@example.org@mail' });
    const switchAccount = vi.fn(async () => true);
    await handleDeepLink(link!, { navigation: navigation as never, resolveThreadId: async () => null, switchAccount });
    expect(switchAccount).toHaveBeenCalledWith('usera@example.org@mail');
    expect(usePendingCalendarOpen.getState().consume()).toMatchObject({ serverId: 'j', accountId: 'd' });
    // An account that is no longer signed in opens nothing.
    expect(await handleDeepLink(link!, {
      navigation: navigation as never, resolveThreadId: async () => null, switchAccount: async () => false,
    })).toBe(false);
  });

  it('starts the stack over on the inbox of the account a link switched to', async () => {
    const calls: unknown[][] = [];
    const navigation = {
      isReady: () => true,
      navigate: vi.fn((...args: unknown[]) => { calls.push(['navigate', ...args]); }),
      reset: vi.fn((state: unknown) => { calls.push(['reset', state]); }),
    };
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M1', threadId: 'T1', accountId: 'b@example.org@mail' },
      { navigation: navigation as never, resolveThreadId: async () => null, switchAccount: async () => 'switched' },
    );
    expect(ok).toBe(true);
    // The old account's screens go, the message opens over the new inbox.
    expect(calls).toEqual([
      ['reset', { index: 0, routes: [{ name: 'MainTabs', params: { screen: 'Mail' } }] }],
      ['navigate', 'EmailThread', { emailId: 'M1', threadId: 'T1' }],
    ]);
    expect(usePendingMailFolder.getState().consume()).toBe('inbox');
  });

  it('leaves the stack alone when the link names the active account', async () => {
    const navigation = { isReady: () => true, navigate: vi.fn(), reset: vi.fn() };
    await handleDeepLink(
      { kind: 'message', emailId: 'M1', threadId: 'T1', accountId: 'a@example.org@mail' },
      { navigation: navigation as never, resolveThreadId: async () => null, switchAccount: async () => true },
    );
    expect(navigation.reset).not.toHaveBeenCalled();
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', { emailId: 'M1', threadId: 'T1' });
    // A notification tap goes the same way (App navigateToNotificationTap).
    expect(await enterLinkAccount(navigation as never, 'gone@example.org@mail', async () => false)).toBe(false);
    expect(await enterLinkAccount(navigation as never, undefined, async () => 'switched')).toBe(true);
    expect(navigation.reset).not.toHaveBeenCalled();
  });

  it('parks the settings tab and opens the Settings tab', async () => {
    const navigation = nav();
    await handleDeepLink(
      { kind: 'settings', tab: 'updates' },
      { navigation: navigation as never, resolveThreadId: async () => null },
    );
    expect(usePendingSettingsTab.getState().consume()).toBe('updates');
    expect(usePendingSettingsTab.getState().consume()).toBeNull();
    expect(navigation.navigate).toHaveBeenCalledWith('MainTabs', { screen: 'Settings' });
  });

  it('opens the composer with prefilled recipients', async () => {
    const navigation = nav();
    await handleDeepLink(
      { kind: 'compose', to: [{ email: 'a@b.co' }], cc: [], subject: 'S', body: 'B' },
      { navigation: navigation as never, resolveThreadId: async () => null },
    );
    expect(navigation.navigate).toHaveBeenCalledWith('Compose', {
      prefillTo: [{ email: 'a@b.co' }],
      prefillCc: undefined,
      prefillSubject: 'S',
      prefillBody: 'B',
    });
  });

  it('passes Bcc recipients through to the composer', async () => {
    const navigation = nav();
    await handleDeepLink(
      { kind: 'compose', to: [{ email: 'a@b.co' }], cc: [], bcc: [{ email: 'c@d.co' }] },
      { navigation: navigation as never, resolveThreadId: async () => null },
    );
    expect(navigation.navigate).toHaveBeenCalledWith('Compose', expect.objectContaining({
      prefillBcc: [{ email: 'c@d.co' }],
    }));
  });

  it('opens a group-mailbox message in its JMAP account', async () => {
    const navigation = nav();
    const resolveThreadId = vi.fn(async () => 'T1');
    await handleDeepLink(
      { kind: 'message', emailId: 'M1', jmapAccountId: 'team' },
      { navigation: navigation as never, resolveThreadId },
    );
    expect(resolveThreadId).toHaveBeenCalledWith('M1', 'team');
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', { emailId: 'M1', threadId: 'T1', jmapAccountId: 'team' });
  });

  it('opens a reply over its message, without a lookup when the link names the thread', async () => {
    // Offline, or before the session is back: the lookup would fail.
    const resolveThreadId = vi.fn(async () => null);
    const navigation = nav();
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M2', threadId: 'T2', action: 'reply' },
      { navigation: navigation as never, resolveThreadId },
    );
    expect(ok).toBe(true);
    expect(resolveThreadId).not.toHaveBeenCalled();
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', { emailId: 'M2', threadId: 'T2', action: 'reply' });

    // Without the thread and without a server, nothing opens (the app says so).
    expect(await handleDeepLink(
      { kind: 'message', emailId: 'M3', action: 'reply' },
      { navigation: nav() as never, resolveThreadId },
    )).toBe(false);
  });

  it('opens drafts, unified views, scheduled mail and searches', async () => {
    const openDraft = vi.fn(async () => true);
    const navigation = nav();
    const deps = { navigation: navigation as never, resolveThreadId: async () => 'T', openDraft };
    expect(await handleDeepLink({ kind: 'draft', emailId: 'D1' }, deps)).toBe(true);
    expect(openDraft).toHaveBeenCalledWith('D1', undefined);
    // A unified view is a list of the Mail tab (#119), not a screen on top.
    await handleDeepLink({ kind: 'unified', view: 'starred' }, deps);
    expect(useUnifiedView.getState().target).toEqual({ view: 'starred' });
    expect(navigation.navigate).toHaveBeenLastCalledWith('MainTabs', { screen: 'Mail' });
    await handleDeepLink({ kind: 'scheduled' }, deps);
    expect(navigation.navigate).toHaveBeenCalledWith('Scheduled');
    await handleDeepLink({ kind: 'search', query: 'from:ada' }, deps);
    expect(usePendingMailSearch.getState().consume()).toBe('from:ada');
    expect(navigation.navigate).toHaveBeenCalledWith('MainTabs', { screen: 'Mail' });
    // The search runs in the folder list, so the unified view gives way.
    expect(useUnifiedView.getState().target).toBeNull();
  });

  it('refuses when the linked account is not signed in', async () => {
    const navigation = nav();
    const ok = await handleDeepLink(
      { kind: 'message', emailId: 'M1', accountId: 'other' },
      { navigation: navigation as never, resolveThreadId: async () => 'T', switchAccount: async () => false },
    );
    expect(ok).toBe(false);
  });
});

describe('shareToDeepLink', () => {
  it('routes shared text into the body and shared addresses into recipients', () => {
    expect(shareToDeepLink({ text: 'hello world', subject: 'S' })).toEqual({
      kind: 'compose', to: [], cc: [], subject: 'S', body: 'hello world',
    });
    expect(shareToDeepLink({ text: 'a@b.co' })).toEqual({
      kind: 'compose', to: [{ email: 'a@b.co' }], cc: [], subject: undefined,
    });
    expect(shareToDeepLink({ text: 'mailto:a@b.co?subject=x' })).toMatchObject({ kind: 'compose', subject: 'x' });
    expect(shareToDeepLink({ text: 'alice+news@partner.example' })).toEqual({
      kind: 'compose', to: [{ email: 'alice+news@partner.example' }], cc: [], subject: undefined,
    });
  });

  it('addresses the message to the recipients the sharing app named', () => {
    expect(shareToDeepLink({
      text: 'The invoice',
      subject: 'October',
      to: ['Ada Lovelace <ada@example.org>', 'not an address'],
      cc: ['bea@example.org, carl@example.org'],
      bcc: ['dora@example.org'],
      uris: ['content://files.example/1'],
    })).toEqual({
      kind: 'compose',
      to: [{ name: 'Ada Lovelace', email: 'ada@example.org' }],
      cc: [{ email: 'bea@example.org' }, { email: 'carl@example.org' }],
      bcc: [{ email: 'dora@example.org' }],
      subject: 'October',
      body: 'The invoice',
    });
    // Without any, a shared address still becomes the recipient.
    expect(shareToDeepLink({ text: 'a@b.co', to: [], cc: [], bcc: [] })).toEqual({
      kind: 'compose', to: [{ email: 'a@b.co' }], cc: [], subject: undefined,
    });
  });
});

describe('sign-in links', () => {
  const code = 'c0ffee'.repeat(10) + 'beef';
  const pair = `bulwarkmail://pair?server=${encodeURIComponent('https://mail.example.com/webmail')}&code=${code}`;

  it('are never navigation links', () => {
    expect(parseDeepLink(pair)).toBeNull();
    expect(parseDeepLink('bulwarkmail://connect?server=https%3A%2F%2Fmail.example.com')).toBeNull();
    // The scheme is not an alias of the app scheme.
    expect(parseDeepLink('bulwarkmail://mail/message/M1')).toBeNull();
  });

  it('parses pair and connect links, and nothing else', () => {
    expect(parseSignInLink(pair)).toEqual({ kind: 'pair', webmailUrl: 'https://mail.example.com/webmail', code });
    expect(parseSignInLink(pair.replace('://pair?', '://pair/?'))).toEqual({
      kind: 'pair', webmailUrl: 'https://mail.example.com/webmail', code,
    });
    expect(parseSignInLink('bulwarkmail://connect?server=https%3A%2F%2Fmail.example.com'))
      .toEqual({ kind: 'connect', webmailUrl: 'https://mail.example.com' });
    // A plain webmail address is a QR convenience, not a link that signs in.
    expect(parseSignInLink('https://mail.example.com')).toBeNull();
    expect(parseSignInLink('bulwarkmobile://mail/message/M1')).toBeNull();
    expect(parseSignInLink(`bulwarkmail://pair?server=http%3A%2F%2Fmail.example.com&code=${code}`)).toBeNull();
    expect(parseSignInLink(null)).toBeNull();
  });

  it('parks a sign-in link from the OS as external, for the login screen to take once', () => {
    usePendingSignInLinkStore.getState().clear();
    expect(acceptSignInLink('bulwarkmobile://mail')).toBe(false);
    expect(acceptSignInLink('mailto:a@b.co')).toBe(false);
    expect(usePendingSignInLinkStore.getState().pending).toBeNull();

    expect(acceptSignInLink(pair)).toBe(true);
    expect(usePendingSignInLinkStore.getState().pending).toMatchObject({
      source: 'external',
      payload: { kind: 'pair', webmailUrl: 'https://mail.example.com/webmail', code },
    });
    // Anyone can fire the link, so it is not run until the user confirms.
    expect(usePendingSignInLinkStore.getState().take()).toMatchObject({
      needsConfirmation: true,
      payload: { kind: 'pair', webmailUrl: 'https://mail.example.com/webmail', code },
    });
    // Taken means cleared: a second delivery of the same state signs in nothing.
    expect(usePendingSignInLinkStore.getState().pending).toBeNull();
    expect(usePendingSignInLinkStore.getState().take()).toBeNull();
    usePendingSignInLinkStore.getState().clear();
  });

  it('parks connect links as external too', () => {
    usePendingSignInLinkStore.getState().clear();
    expect(acceptSignInLink('bulwarkmail://connect?server=https%3A%2F%2Fmail.example.com')).toBe(true);
    expect(usePendingSignInLinkStore.getState().take()).toMatchObject({
      needsConfirmation: true,
      payload: { kind: 'connect', webmailUrl: 'https://mail.example.com' },
    });
    usePendingSignInLinkStore.getState().clear();
  });
});

describe('waitForNavigationReady (#231)', () => {
  it('returns true immediately when the navigator is already ready', async () => {
    expect(await waitForNavigationReady({ isReady: () => true }, 200, 10)).toBe(true);
  });

  it('polls until the navigator becomes ready', async () => {
    let checks = 0;
    const ready = await waitForNavigationReady({ isReady: () => ++checks >= 3 }, 200, 5);
    expect(ready).toBe(true);
    expect(checks).toBe(3);
  });

  it('returns false after the timeout expires', async () => {
    expect(await waitForNavigationReady({ isReady: () => false }, 25, 10)).toBe(false);
  });

  it('guards initial URL and share reads in App.tsx', () => {
    const app = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'App.tsx'), 'utf8');
    expect(app).toMatch(/if \(!initialDeepLinkHandled\)/);
    expect(app).toMatch(/if \(!initialShareHandled\)/);
    expect(app).toMatch(/await waitForNavigationReady\(navigationRef\)/);
    expect(app).toMatch(/const bindNavigationRef = React\.useMemo\(\(\) => createGuardedNavRefBinder\(navigationRef\), \[\]\);/);
    expect(app).toMatch(/<NavigationContainer ref=\{bindNavigationRef}/);
  });
});

describe('createGuardedNavRefBinder (#231)', () => {
  it('keeps the newer root ref when an older unmounting root detaches later', () => {
    const target: { current: { id: string } | null } = { current: null };
    const bind1 = createGuardedNavRefBinder(target);
    const bind2 = createGuardedNavRefBinder(target);
    const nav1 = { id: 'root-1' };
    const nav2 = { id: 'root-2' };

    bind1(nav1);
    expect(target.current).toBe(nav1);

    bind2(nav2);
    expect(target.current).toBe(nav2);

    bind1(null);
    expect(target.current).toBe(nav2);

    bind2(null);
    expect(target.current).toBeNull();
  });
});
