// Public tag store and React hooks for every signed-in login and group account.

import React from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { jmapClient } from '../api/jmap-client';
import { getBulwarkMetadata } from '../api/bulwark-metadata';
import {
  DEFAULT_KEYWORDS,
  FALLBACK_KEYWORD_COLOR,
  MOVED_STORAGE_KEY,
  STORAGE_KEY,
  keywordToken,
  sameTags,
  type KeywordColor,
  type KeywordDef,
  type KeywordVisibility,
  type SharedTagsEntry,
} from '../lib/keyword-types';
import { SHARED_TAGS_KEY, mergeSharedTags, parseSharedTags } from '../lib/shared-tags';
import {
  copyOf,
  type OwnTagsEntry,
  type OwnTagsStatus,
  type RawOwnTagSnapshot,
} from '../lib/own-tags-records';
import { useAccountStore } from './account-store';
import {
  resetOwnTagsClientForTests,
  setOwnTagsClientProvider,
  wrapJmapClientForOwnTags,
  type OwnTagsClient,
} from './own-tags-client';
import {
  activeTagsLogin,
  bindKeywordsStore,
  entryOf,
  onOwnTagsRefused,
  resetKeywordsStateForTests,
  resolveOwnTagsFrom,
  startingTags,
  tagPolicy,
} from './keywords-state';
import {
  flushOwnTags,
  forgetOwnTagsForLogin,
  forgetOwnTagsServerState,
  loadOwnTags,
  loginsWithUnsentOwnTags,
  resetSharedTagsStoreForTests,
} from './shared-tags-store';
import {
  changeOwnTags,
  forgetMovedDeviceList,
  moveDeviceList,
  refreshVisibleOwnTags,
  restoreRawOwnTag,
  snapshotRawOwnTag,
} from './own-tags';

const SHARED_TAGS_STALE_MS = 2 * 60_000;

function sharedTagsKey(login: string, accountId: string): string {
  return `${login}|${accountId}`;
}

export function currentTagsLogin(): string {
  const user = jmapClient.username;
  const server = jmapClient.serverUrl;
  return user && server ? `${server}|${user}` : '';
}

export function sharedTagsForAccount(
  sharedTags: Readonly<Record<string, SharedTagsEntry>>,
  login: string,
  accountId: string,
): SharedTagsEntry | undefined {
  if (!login || !accountId) return undefined;
  return sharedTags[sharedTagsKey(login, accountId)];
}

const sharedInflight = new Map<string, Promise<void>>();
const sharedReadAt = new Map<string, number>();

export {
  DEFAULT_KEYWORDS,
  FALLBACK_KEYWORD_COLOR,
  keywordToken,
  wrapJmapClientForOwnTags,
  setOwnTagsClientProvider,
  onOwnTagsRefused,
  loadOwnTags,
  flushOwnTags,
  loginsWithUnsentOwnTags,
  forgetOwnTagsForLogin,
  forgetOwnTagsServerState,
  changeOwnTags,
  snapshotRawOwnTag,
  restoreRawOwnTag,
  moveDeviceList,
  forgetMovedDeviceList,
  refreshVisibleOwnTags,
  type KeywordColor,
  type KeywordDef,
  type KeywordVisibility,
  type SharedTagsEntry,
  type OwnTagsStatus,
  type OwnTagsEntry,
  type RawOwnTagSnapshot,
  type OwnTagsClient,
};

export const useKeywordsStore = bindKeywordsStore({
  loadSharedTags: (accountId: string, options?: { force?: boolean }): Promise<void> => {
    const login = currentTagsLogin();
    if (!login || !accountId || accountId === jmapClient.connectedAccountId) return Promise.resolve();
    const key = sharedTagsKey(login, accountId);
    const current = useKeywordsStore.getState().sharedTags[key];
    const readAt = Math.max(current?.loadedAt ?? 0, sharedReadAt.get(key) ?? 0);
    if (!options?.force && current?.login === login && Date.now() - readAt < SHARED_TAGS_STALE_MS) {
      return Promise.resolve();
    }
    const running = sharedInflight.get(key);
    if (running) return running;
    const run = (async () => {
      const entries = await getBulwarkMetadata(accountId);
      if (currentTagsLogin() !== login) return;
      if (!entries) return;
      const tags = parseSharedTags(entries[SHARED_TAGS_KEY]);
      sharedReadAt.set(key, Date.now());
      const prev = useKeywordsStore.getState().sharedTags[key];
      if (prev?.login === login && sameTags(prev.tags, tags)) return;
      useKeywordsStore.setState((s) => ({
        sharedTags: {
          ...s.sharedTags,
          [key]: { login, tags, loadedAt: Date.now() },
        },
      }));
    })().finally(() => sharedInflight.delete(key));
    sharedInflight.set(key, run);
    return run;
  },

  add: (kw: KeywordDef, loginId?: string | null): boolean =>
    changeOwnTags((tags) => (tags.some((known) => known.id === kw.id) ? tags : [...tags, kw]), loginId),

  update: (
    id: string,
    patch: Partial<Omit<KeywordDef, 'id'>>,
    loginId?: string | null,
    options?: { colorPicked?: boolean },
  ): boolean => {
    const picked = options?.colorPicked ?? (patch.color !== undefined);
    return changeOwnTags(
      (tags) => (tags.some((k) => k.id === id) ? tags.map((k) => (k.id === id ? { ...k, ...patch } : k)) : tags),
      loginId,
      picked ? { pickedColors: new Set([id]) } : undefined,
    );
  },

  remove: (id: string, loginId?: string | null): boolean => changeOwnTags(
    (tags) => (tags.some((k) => k.id === id) ? tags.filter((k) => k.id !== id) : tags),
    loginId,
  ),

  insert: (kw: KeywordDef, index: number, loginId?: string | null): boolean => changeOwnTags((tags) => {
    if (tags.some((k) => k.id === kw.id)) return tags;
    const next = [...tags];
    next.splice(Math.min(Math.max(index, 0), next.length), 0, kw);
    return next;
  }, loginId),

  move: (id: string, delta: -1 | 1, loginId?: string | null): boolean => changeOwnTags((tags) => {
    const index = tags.findIndex((k) => k.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= tags.length) return tags;
    const next = [...tags];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    return next;
  }, loginId),

  reorder: (next: KeywordDef[], loginId?: string | null): boolean => changeOwnTags(() => next, loginId),

  sortAlphabetically: (loginId?: string | null): boolean => changeOwnTags((tags) => {
    const next = [...tags].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    return next.every((t, i) => t.id === tags[i].id) ? tags : next;
  }, loginId),

  resetDefaults: (loginId?: string | null): boolean => {
    const login = loginId === undefined ? activeTagsLogin() : loginId;
    const policy = tagPolicy(login);
    if (!policy.allowed) return false;
    const defaults = startingTags(policy.adminTags);
    if (login && copyOf(entryOf(login))) {
      return changeOwnTags(() => defaults, login);
    }
    useKeywordsStore.setState({ keywords: defaults, deviceKeywords: defaults, chosen: false, moved: {} });
    void AsyncStorage.multiRemove([STORAGE_KEY, MOVED_STORAGE_KEY]).catch((err) => {
      console.warn('[keywords-store] reset failed', err);
    });
    return true;
  },
});

export function useOwnTags(loginId?: string | null): KeywordDef[] {
  const active = useAccountStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);
  const login = loginId === undefined ? active : loginId;
  const entry = useKeywordsStore((s) => (login ? s.ownEntries[login] : undefined));
  const deviceKeywords = useKeywordsStore((s) => s.deviceKeywords);
  const chosen = useKeywordsStore((s) => s.chosen);
  const policyVersion = useKeywordsStore((s) => s.policyVersion);
  return React.useMemo(
    () => resolveOwnTagsFrom(tagPolicy(login), entry, deviceKeywords, chosen),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [login, accounts, entry, deviceKeywords, chosen, policyVersion],
  );
}

/**
 * Tag definitions for a JMAP account: a group account's shared tags first,
 * then the login's own tags. `accountId` undefined means the user's own.
 */
export function useAccountKeywordDefs(accountId: string | undefined, loginId?: string | null): KeywordDef[] {
  const personal = useOwnTags(loginId);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const login = currentTagsLogin();
  const key = accountId && login ? sharedTagsKey(login, accountId) : '';
  const entry = useKeywordsStore((s) => (key ? s.sharedTags[key] : undefined));
  const loadSharedTags = useKeywordsStore((s) => s.loadSharedTags);
  React.useEffect(() => {
    if (accountId && login) void loadSharedTags(accountId);
  }, [accountId, login, activeAccountId, loadSharedTags]);
  return React.useMemo(
    () => (entry && entry.login === login ? mergeSharedTags(entry.tags, personal) : personal),
    [entry, login, personal],
  );
}

export function resetKeywordsStoreForTests(): void {
  sharedInflight.clear();
  sharedReadAt.clear();
  resetKeywordsStateForTests();
  resetSharedTagsStoreForTests();
  resetOwnTagsClientForTests();
}
