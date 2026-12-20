import { describe, expect, it } from 'vitest';
import { emptyFolderMovesToTrash, emptyFolderPrompt } from '../empty-folder-text';

describe('emptyFolderPrompt', () => {
  it('uses counted Trash and Spam keys', () => {
    expect(emptyFolderPrompt({ role: 'trash', totalEmails: 7 }, false)).toMatchObject({
      titleKey: 'mail_p2_folders.empty_trash',
      messageKey: 'mail_p2_folders.empty_trash_confirm',
      values: { count: 7 },
    });
    expect(emptyFolderPrompt({ role: 'junk', totalEmails: 1 }, false)).toMatchObject({
      titleKey: 'mail_p2_folders.empty_spam',
      messageKey: 'mail_p2_folders.empty_spam_confirm',
      values: { count: 1 },
    });
    expect(emptyFolderPrompt({ role: 'spam', totalEmails: 0 }, false)).toMatchObject({
      titleKey: 'mail_p2_folders.empty_spam',
      values: { count: 0 },
    });
  });

  it('uses move-to-trash vs permanent wording for custom folders', () => {
    expect(emptyFolderPrompt({ role: null, totalEmails: 4 }, true, 'Receipts')).toMatchObject({
      titleKey: 'mail_p2_folders.empty_folder_title',
      messageKey: 'mail_p2_folders.empty_folder_confirm_trash',
      confirmKey: 'mail_p2_folders.empty_folder_move',
      values: { folder: 'Receipts', count: 4 },
    });
    expect(emptyFolderPrompt({ role: null, totalEmails: 4 }, false, 'Receipts')).toMatchObject({
      titleKey: 'mail_p2_folders.empty_folder_title',
      messageKey: 'mail_p2_folders.empty_folder_confirm_delete',
      confirmKey: 'mail_p2_folders.empty_folder_delete',
      values: { folder: 'Receipts', count: 4 },
    });
  });

  it('decides move-to-trash from role and delete settings', () => {
    expect(emptyFolderMovesToTrash('trash', 'trash', false)).toBe(false);
    expect(emptyFolderMovesToTrash('junk', 'trash', false)).toBe(true);
    expect(emptyFolderMovesToTrash('junk', 'trash', true)).toBe(false);
    expect(emptyFolderMovesToTrash(null, 'trash', false)).toBe(true);
    expect(emptyFolderMovesToTrash(null, 'permanent', false)).toBe(false);
  });
});
