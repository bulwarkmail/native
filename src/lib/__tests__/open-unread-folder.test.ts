import { describe, expect, it, vi } from 'vitest';
import { openUnreadFolder } from '../open-unread-folder';

function fakeStore() {
  const setFilters = vi.fn();
  const state = {
    activeAccountId: 'me@one' as string | null,
    currentMailboxId: 'inbox' as string | null,
    loaded: () => {},
    setFilters,
    selectMailbox: (id: string) => {
      state.currentMailboxId = id;
      return new Promise<void>((resolve) => { state.loaded = resolve; });
    },
  };
  return { state, setFilters, store: { getState: () => state } };
}

describe('openUnreadFolder', () => {
  it('filters the folder to unread once its list has loaded', async () => {
    const { state, setFilters, store } = fakeStore();
    const opening = openUnreadFolder(store, 'news');
    state.loaded();
    await opening;
    expect(setFilters).toHaveBeenCalledWith({ isUnread: true });
  });

  it.each([
    ['folder', { currentMailboxId: 'archive' }],
    ['account', { activeAccountId: 'me@two' }],
  ])('leaves another %s opened meanwhile as it is', async (_what, change) => {
    const { state, setFilters, store } = fakeStore();
    const opening = openUnreadFolder(store, 'news');
    Object.assign(state, change);
    state.loaded();
    await opening;
    expect(setFilters).not.toHaveBeenCalled();
  });
});
