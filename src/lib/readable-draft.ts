// The version of a draft saved readable before Encrypt was turned on. The
// encrypted one replaces it; when its deletion failed, that must not go
// unnoticed: it is the text the user wants to keep from the server.

import { destroyEmails, type SavedDraftVersion } from '../api/email';
import { useLocaleStore } from '../stores/locale-store';
import { toast } from '../stores/toast-store';

/** Delete the readable version `saved` replaced once more if it is still there, and say so when that fails, too. */
export async function removeReadableDraft(
  saved: Pick<SavedDraftVersion, 'previousLeft'>,
  previousId: string | undefined,
  accountId?: string,
): Promise<void> {
  if (!saved.previousLeft || !previousId) return;
  try {
    await destroyEmails([previousId], accountId);
  } catch (err) {
    console.warn('[compose] the readable draft is still there:', err);
    const { t } = useLocaleStore.getState();
    toast.warning(
      t('email_composer.readable_draft_left', 'An earlier version of this draft is still in Drafts, not encrypted. Delete it there.'),
      { duration: 10_000 },
    );
  }
}
