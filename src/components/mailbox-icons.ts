// The icon of each special-use folder role (#288), else a plain folder: by
// role only, never by name (lib/mailbox-icon.ts, #80). The sidebar, the move
// sheet and the folder settings all draw from this one table, with the same
// glyph the webmail draws for the role.

import { mailboxIconKind, type MailboxIconKind } from '../lib/mailbox-icon';
import {
  AlarmSnooze, Archive, CalendarClock, FilePencil, Folder, FolderOpen, Inbox, LabelImportant, Notebook, Send,
  ShieldAlert, Stack2, Star, Trash2, Users,
  type AppIcon,
} from './icons';

export const MAILBOX_ICONS: Record<MailboxIconKind, AppIcon> = {
  inbox: Inbox,
  sent: Send,
  drafts: FilePencil,
  trash: Trash2,
  junk: ShieldAlert,
  archive: Archive,
  important: LabelImportant,
  flagged: Star,
  all: Stack2,
  memos: Notebook,
  scheduled: CalendarClock,
  snoozed: AlarmSnooze,
  shared: Users,
  folder: Folder,
  'folder-open': FolderOpen,
};

export function mailboxIcon(
  role: string | null | undefined,
  hasChildren = false,
  isExpanded = false,
): AppIcon {
  return MAILBOX_ICONS[mailboxIconKind(role, hasChildren, isExpanded)];
}
