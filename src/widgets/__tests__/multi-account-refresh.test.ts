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
  FlexWidget: () => null,
  ImageWidget: () => null,
  OverlapWidget: () => null,
  SvgWidget: () => null,
  TextWidget: () => null,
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
import { loadSnapshot } from '../snapshot';
import { widgetTaskHandler } from '../task-handler';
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

  it('re-runs refresh when AllAccountsWidget is added while a single-account refresh is already in flight', async () => {
    PLACED.add('InboxWidget');

    let inFlightReached!: () => void;
    const reached = new Promise<void>((r) => { inFlightReached = r; });
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    const getItem = AsyncStorage.getItem as unknown as ReturnType<typeof vi.fn>;
    const origGetItem = getItem.getMockImplementation() as ((key: string) => Promise<string | null>) | undefined;
    let gatedOnce = false;
    getItem.mockImplementation(async (key: string) => {
      if (!gatedOnce && key.startsWith('webmail:outbox:v1:')) {
        gatedOnce = true;
        inFlightReached();
        await gate;
      }
      return origGetItem ? origGetItem(key) : null;
    });

    try {
      // Single-account refresh starts while only InboxWidget is placed.
      const first = refreshSnapshot();
      await reached;

      // User places AllAccountsWidget while that refresh is still in flight.
      PLACED.add('AllAccountsWidget');
      const added = widgetTaskHandler({
        widgetInfo: { widgetId: 2, widgetName: 'AllAccountsWidget', width: 300, height: 200, screenInfo: { screenHeightDp: 800, screenWidthDp: 400, density: 2, densityDpi: 320 } },
        widgetAction: 'WIDGET_ADDED',
        renderWidget: vi.fn(),
      });

      releaseFirst();
      await Promise.all([first, added]);

      const stored = await loadSnapshot();
      expect(COUNTS.openClient).toBe(49);
      expect(COUNTS.fetchInboxPreview).toBe(49);
      expect(stored?.accounts[1].unread).toBe(2);
      expect((stored?.mail.unified.length ?? 0)).toBeGreaterThan(0);
    } finally {
      if (origGetItem) getItem.mockImplementation(origGetItem);
    }
  });
});
