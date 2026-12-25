import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

vi.mock('../jmap', async (importOriginal) => ({ ...(await importOriginal<object>()), fetchMailSection: vi.fn() }));

import { jmapClient } from '../../api/jmap-client';
import { refreshSnapshot } from '../build';
import { fetchMailSection } from '../jmap';
import { emptySnapshot, loadSnapshot, saveSnapshot } from '../snapshot';

const ACCOUNT = 'me@example.org@mail.example.org';
const served = { serverUrl: 'https://mail.example.org' };
Object.defineProperties(jmapClient, {
  isConnected: { get: () => true },
  username: { get: () => 'me@example.org' },
  serverUrl: { get: () => served.serverUrl },
});

beforeEach(async () => {
  await AsyncStorage.clear();
  served.serverUrl = 'https://mail.example.org';
  await AsyncStorage.setItem('account-registry', JSON.stringify({
    state: { accounts: [{ id: ACCOUNT, email: 'me@example.org' }], activeAccountId: ACCOUNT },
  }));
});

describe('a widget refresh across an account switch', () => {
  it('keeps the data it had instead of mixing in the next account\'s', async () => {
    await saveSnapshot({ ...emptySnapshot(), signedIn: true, activeAccountId: ACCOUNT, generatedAt: 1 });
    vi.mocked(fetchMailSection).mockImplementation(async () => {
      served.serverUrl = 'https://other.example.org';
      return {
        mailboxes: [], folders: [], inbox: [], starred: [], starredCount: 0, drafts: [], draftCount: 0,
        favourites: [], attachments: [], tagCounts: new Map(), quota: null, vacation: null, selfEmails: [],
      };
    });

    // Any failure keeps the old data, so the reason counts as well.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect((await refreshSnapshot()).generatedAt).toBe(1);
      expect((await loadSnapshot())?.generatedAt).toBe(1);
      expect(warn.mock.calls.map(([, err]) => String(err))).toContainEqual(expect.stringContaining('Another account took over'));
    } finally {
      warn.mockRestore();
    }
  });
});
