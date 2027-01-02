import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { PLACED, COUNTS } = vi.hoisted(() => ({
  PLACED: new Set<string>(),
  COUNTS: {
    openClient: 0,
    fetchInboxPreview: 0,
    inFlight: 0,
    maxInFlight: 0,
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android', select: <T,>(s: { default?: T; android?: T }) => s.android ?? s.default },
  NativeModules: {},
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Appearance: { getColorScheme: () => 'light', addChangeListener: () => ({ remove: () => undefined }) },
}));

vi.mock('react-native-android-widget', () => ({
  getWidgetInfo: vi.fn(async (name: string) => (PLACED.has(name) ? [{ widgetId: 1, widgetName: name, width: 300, height: 200 }] : [])),
  requestWidgetUpdate: vi.fn(async () => undefined),
}));

vi.mock('../avatar-images', () => ({
  resolveAvatarImages: vi.fn(async () => undefined),
}));

vi.mock('../jmap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../jmap')>();
  return {
    ...actual,
    fetchMailSection: vi.fn(async () => ({
      mailboxes: [],
      folders: [{ role: 'inbox' as const, name: 'Inbox', unread: 3, total: 10 }],
      inbox: [],
      starred: [],
      starredCount: 0,
      drafts: [],
      draftCount: 0,
      favourites: [],
      attachments: [],
      tagCounts: new Map(),
      quota: null,
      vacation: null,
      selfEmails: ['user0@example.org'],
    })),
    openClient: vi.fn(async (id: string) => {
      if (id !== 'user0@example.org@mail.example.org') {
        COUNTS.openClient += 1;
        COUNTS.inFlight += 1;
        COUNTS.maxInFlight = Math.max(COUNTS.maxInFlight, COUNTS.inFlight);
        await new Promise((r) => setTimeout(r, 3));
        COUNTS.inFlight -= 1;
      }
      return { accountId: id } as never;
    }),
    fetchInboxPreview: vi.fn(async (_client: unknown, id: string) => {
      COUNTS.fetchInboxPreview += 1;
      COUNTS.inFlight += 1;
      COUNTS.maxInFlight = Math.max(COUNTS.maxInFlight, COUNTS.inFlight);
      await new Promise((r) => setTimeout(r, 3));
      COUNTS.inFlight -= 1;
      return {
        unread: 2,
        items: [{
          id: `msg-${id}`,
          threadId: `t-${id}`,
          accountId: id,
          fromName: 'Sender',
          fromEmail: 'sender@example.org',
          initials: 'S',
          color: '#111111',
          subject: `Mail for ${id}`,
          preview: 'Hello',
          receivedAt: 1_700_000_000_000,
          unread: true,
          starred: false,
          hasAttachment: false,
          threadSize: 1,
        }],
      };
    }),
  };
});

import { jmapClient } from '../../api/jmap-client';
import { refreshSnapshot } from '../build';
import { invalidatePlacedCache } from '../render';
import { markUiStarted } from '../ui-presence';

const ACCOUNTS = Array.from({ length: 50 }, (_, i) => ({
  id: `user${i}@example.org@mail.example.org`,
  email: `user${i}@example.org`,
  username: `user${i}@example.org`,
  displayName: `User ${i}`,
  avatarColor: '#336699',
}));

Object.defineProperties(jmapClient, {
  isConnected: { get: () => false, configurable: true },
  username: { get: () => null, configurable: true },
  serverUrl: { get: () => null, configurable: true },
});
markUiStarted();

beforeEach(async () => {
  await AsyncStorage.clear();
  PLACED.clear();
  invalidatePlacedCache();
  COUNTS.openClient = 0;
  COUNTS.fetchInboxPreview = 0;
  COUNTS.inFlight = 0;
  COUNTS.maxInFlight = 0;
  await AsyncStorage.setItem('account-registry', JSON.stringify({
    state: { accounts: ACCOUNTS, activeAccountId: ACCOUNTS[0].id },
  }));
});

afterEach(() => {
  PLACED.clear();
  invalidatePlacedCache();
});

describe('widget refresh with 50 accounts', () => {
  it('skips fetching other accounts when no multi-account widget is placed', async () => {
    PLACED.add('InboxWidget');

    const snapshot = await refreshSnapshot();

    expect(COUNTS.openClient).toBe(0);
    expect(COUNTS.fetchInboxPreview).toBe(0);
    expect(snapshot.accounts).toHaveLength(50);
    expect(snapshot.accounts[0].unread).toBe(3);
  });

  it('fetches other accounts with bounded concurrency when AllAccountsWidget is placed', async () => {
    PLACED.add('AllAccountsWidget');

    const snapshot = await refreshSnapshot();

    expect(COUNTS.openClient).toBe(49);
    expect(COUNTS.fetchInboxPreview).toBe(49);
    expect(COUNTS.maxInFlight).toBeGreaterThan(1);
    expect(COUNTS.maxInFlight).toBeLessThanOrEqual(4);
    expect(snapshot.accounts).toHaveLength(50);
    expect(snapshot.accounts[1].unread).toBe(2);
    expect(snapshot.mail.unified.length).toBeGreaterThan(0);
  });
});
