import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { client, metadata } = vi.hoisted(() => ({
  client: {
    username: 'me@example.org' as string | null,
    serverUrl: 'https://mail.example.org',
    connectedAccountId: 'own',
    isConnected: true,
    currentSession: null,
  },
  metadata: vi.fn(),
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: client,
  JMAPClient: class {},
  AuthenticationError: class extends Error {},
  NetworkError: class extends Error {},
}));
vi.mock('../../api/bulwark-metadata', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/bulwark-metadata')>();
  return { ...actual, getBulwarkMetadata: metadata };
});

import {
  useKeywordsStore,
  currentTagsLogin,
  sharedTagsForAccount,
  resetKeywordsStoreForTests,
} from '../keywords-store';

const TEAM_TAGS = { tags: { tags: { urgent: { label: 'Urgent', color: 'red' } } } };

beforeEach(() => {
  metadata.mockReset();
  client.username = 'me@example.org';
  client.serverUrl = 'https://mail.example.org';
  resetKeywordsStoreForTests();
});

describe('loadSharedTags', () => {
  it("reads a group account's shared tags and keys them by login and account id", async () => {
    metadata.mockResolvedValue(TEAM_TAGS);
    await useKeywordsStore.getState().loadSharedTags('team');
    expect(metadata).toHaveBeenCalledWith('team');
    const login = currentTagsLogin();
    const entry = sharedTagsForAccount(useKeywordsStore.getState().sharedTags, login, 'team');
    expect(entry?.tags).toEqual([{ id: 'urgent', label: 'Urgent', color: 'red' }]);
    expect(entry?.login).toBe(login);
  });

  it('keeps two logins on different servers with the same group account id apart', async () => {
    metadata.mockResolvedValueOnce(TEAM_TAGS);
    await useKeywordsStore.getState().loadSharedTags('team');
    const firstLogin = currentTagsLogin();

    client.serverUrl = 'https://other.example.org';
    metadata.mockResolvedValueOnce({ tags: { tags: { billing: { label: 'Billing', color: 'blue' } } } });
    await useKeywordsStore.getState().loadSharedTags('team');
    const secondLogin = currentTagsLogin();

    const { sharedTags } = useKeywordsStore.getState();
    expect(sharedTagsForAccount(sharedTags, firstLogin, 'team')?.tags.map((t) => t.id)).toEqual(['urgent']);
    expect(sharedTagsForAccount(sharedTags, secondLogin, 'team')?.tags.map((t) => t.id)).toEqual(['billing']);
  });

  it("never asks for the user's own account, and doesn't ask again while fresh", async () => {
    metadata.mockResolvedValue(TEAM_TAGS);
    await useKeywordsStore.getState().loadSharedTags('own');
    expect(metadata).not.toHaveBeenCalled();
    await useKeywordsStore.getState().loadSharedTags('team');
    await useKeywordsStore.getState().loadSharedTags('team');
    expect(metadata).toHaveBeenCalledTimes(1);
  });

  it('keeps the last good tags when a read fails', async () => {
    metadata.mockResolvedValueOnce(TEAM_TAGS).mockResolvedValueOnce(null);
    await useKeywordsStore.getState().loadSharedTags('team');
    await useKeywordsStore.getState().loadSharedTags('team', { force: true });
    expect(sharedTagsForAccount(useKeywordsStore.getState().sharedTags, currentTagsLogin(), 'team')?.tags).toHaveLength(1);
  });

  it('keeps the same object when a re-read finds the same tags, and counts it as fresh', async () => {
    vi.useFakeTimers();
    try {
      metadata.mockResolvedValue(TEAM_TAGS);
      await useKeywordsStore.getState().loadSharedTags('team');
      const before = useKeywordsStore.getState().sharedTags;
      vi.advanceTimersByTime(3 * 60_000);
      await useKeywordsStore.getState().loadSharedTags('team');
      expect(metadata).toHaveBeenCalledTimes(2);
      expect(useKeywordsStore.getState().sharedTags).toBe(before);
      vi.advanceTimersByTime(60_000);
      await useKeywordsStore.getState().loadSharedTags('team');
      expect(metadata).toHaveBeenCalledTimes(2);

      metadata.mockResolvedValue({ tags: { tags: { urgent: { label: 'Now', color: 'red' } } } });
      await useKeywordsStore.getState().loadSharedTags('team', { force: true });
      expect(useKeywordsStore.getState().sharedTags).not.toBe(before);
      expect(sharedTagsForAccount(useKeywordsStore.getState().sharedTags, currentTagsLogin(), 'team')?.tags[0].label).toBe('Now');
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an answer that arrives after the user switched to another login', async () => {
    let resolve!: (v: unknown) => void;
    metadata.mockReturnValue(new Promise((r) => { resolve = r; }));
    const login = currentTagsLogin();
    const loading = useKeywordsStore.getState().loadSharedTags('team');
    client.username = 'other@example.org';
    resolve(TEAM_TAGS);
    await loading;
    expect(sharedTagsForAccount(useKeywordsStore.getState().sharedTags, login, 'team')).toBeUndefined();
  });

  it('recomputes group shared tags on login switch in EmailListScreen and useAccountKeywordDefs', () => {
    const emailListSrc = fs.readFileSync(path.resolve(__dirname, '../../screens/EmailListScreen.tsx'), 'utf8');
    expect(emailListSrc).toMatch(/\[sharedTags,\s*keywordDefs,\s*activeAccountId\]/);
    expect(emailListSrc).toMatch(/\[mailboxes,\s*loadSharedTags,\s*activeAccountId\]/);
    const storeSrc = fs.readFileSync(path.resolve(__dirname, '../keywords-store.ts'), 'utf8');
    expect(storeSrc).toMatch(/\[accountId,\s*login,\s*activeAccountId,\s*loadSharedTags\]/);
  });
});
