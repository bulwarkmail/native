import type { EmailFilters } from '../stores/email-store';

interface FolderStore {
  getState: () => {
    activeAccountId: string | null;
    currentMailboxId: string | null;
    selectMailbox: (mailboxId: string) => Promise<void>;
    setFilters: (filters: EmailFilters) => void;
  };
}

/**
 * Opens a folder filtered to unread. The filter goes on whatever folder is
 * open, so it is left out when another folder or account was opened while
 * this one loaded.
 */
export async function openUnreadFolder(store: FolderStore, mailboxId: string): Promise<void> {
  const { activeAccountId, selectMailbox } = store.getState();
  await selectMailbox(mailboxId);
  const now = store.getState();
  if (now.currentMailboxId !== mailboxId || now.activeAccountId !== activeAccountId) return;
  now.setFilters({ isUnread: true });
}
