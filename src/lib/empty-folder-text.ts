export function emptyFolderLabelKey(role: string | null | undefined): string | null {
  if (role === 'trash') return 'mail_p2_folders.empty_trash';
  if (role === 'junk' || role === 'spam') return 'mail_p2_folders.empty_spam';
  return null;
}

export function emptyFolderMovesToTrash(
  role: string | null | undefined,
  deleteAction: string,
  permanentlyDeleteJunk: boolean,
): boolean {
  if (role === 'trash') return false;
  if (role === 'junk' || role === 'spam') return !permanentlyDeleteJunk;
  return deleteAction !== 'permanent';
}

export interface EmptyFolderPrompt {
  titleKey: string;
  titleDefault: string;
  messageKey: string;
  messageDefault: string;
  confirmKey: string;
  confirmDefault: string;
  values?: Record<string, number | string>;
}

/**
 * Title, confirmation copy (with exact message count), and button label for
 * Empty Trash, Empty Spam, and Empty folder on user-created folders.
 */
export function emptyFolderPrompt(
  mailbox: { role?: string | null; totalEmails?: number },
  movesToTrash: boolean,
  folderName?: string,
): EmptyFolderPrompt {
  const count = mailbox.totalEmails ?? 0;
  const label = emptyFolderLabelKey(mailbox.role);
  if (label) {
    const isTrash = mailbox.role === 'trash';
    return {
      titleKey: label,
      titleDefault: isTrash ? 'Empty Trash' : 'Empty Spam',
      messageKey: isTrash ? 'mail_p2_folders.empty_trash_confirm' : 'mail_p2_folders.empty_spam_confirm',
      messageDefault: isTrash
        ? "Delete {count, plural, one {the message} other {all # messages}} in Trash forever? You can't undo this."
        : "Delete {count, plural, one {the message} other {all # messages}} in Spam forever? You can't undo this.",
      confirmKey: label,
      confirmDefault: isTrash ? 'Empty Trash' : 'Empty Spam',
      values: { count },
    };
  }
  if (folderName) {
    const values = { folder: folderName, count };
    return movesToTrash
      ? {
        titleKey: 'mail_p2_folders.empty_folder_title',
        titleDefault: 'Empty {folder}?',
        messageKey: 'mail_p2_folders.empty_folder_confirm_trash',
        messageDefault: 'Move {count, plural, one {the message} other {all # messages}} in {folder} to the Trash?',
        confirmKey: 'mail_p2_folders.empty_folder_move',
        confirmDefault: 'Move to Trash',
        values,
      }
      : {
        titleKey: 'mail_p2_folders.empty_folder_title',
        titleDefault: 'Empty {folder}?',
        messageKey: 'mail_p2_folders.empty_folder_confirm_delete',
        messageDefault: "Delete {count, plural, one {the message} other {all # messages}} in {folder} forever? You can't undo this.",
        confirmKey: 'mail_p2_folders.empty_folder_delete',
        confirmDefault: 'Delete forever',
        values,
      };
  }
  return {
    titleKey: 'email_list.empty_folder.confirm_title',
    titleDefault: 'Empty folder',
    messageKey: movesToTrash ? 'email_list.empty_folder.confirm_message_trash' : 'email_list.empty_folder.confirm_message',
    messageDefault: movesToTrash
      ? 'All emails in this folder will be moved to the Trash.'
      : 'All emails in this folder will be permanently deleted. This action cannot be undone.',
    confirmKey: 'email_list.empty_folder.confirm_button',
    confirmDefault: 'Empty folder',
  };
}
