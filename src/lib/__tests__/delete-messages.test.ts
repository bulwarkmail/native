import { describe, expect, it } from 'vitest';
import type { Email, Mailbox } from '../../api/types';
import {
  deletePolicyFor,
  destroysOnDelete,
  folderToLeaveOnDelete,
  mailboxesWithout,
  partitionDelete,
} from '../delete-messages';

const MAILBOXES: Array<Pick<Mailbox, 'id' | 'originalId' | 'role'>> = [
  { id: 'inbox', role: 'inbox' },
  { id: 'work', role: null },
  { id: 'trash', role: 'trash' },
  { id: 'junk', role: 'junk' },
];

const msg = (id: string, ...folders: string[]): Pick<Email, 'id' | 'mailboxIds'> => ({
  id,
  mailboxIds: Object.fromEntries(folders.map((f) => [f, true])),
});

describe('delete-messages', () => {
  it('partitions mixed Inbox and Trash search hits by each message membership', () => {
    const policy = deletePolicyFor(MAILBOXES, {
      viewedMailboxId: null,
      deleteAction: 'trash',
      permanentlyDeleteJunk: false,
    });
    const plan = partitionDelete([
      msg('in-inbox', 'inbox'),
      msg('in-trash', 'trash'),
      msg('in-junk', 'junk'),
    ], policy);

    expect(plan.forever.map((e) => e.id)).toEqual(['in-trash']);
    expect(plan.leave).toEqual([]);
    expect(plan.trash.map((e) => e.id)).toEqual(['in-inbox', 'in-junk']);
  });

  it('leaves Trash when viewing Trash and message is also filed in Work', () => {
    const viewingTrash = deletePolicyFor(MAILBOXES, {
      viewedMailboxId: 'trash',
      deleteAction: 'trash',
      permanentlyDeleteJunk: false,
    });
    const shared = msg('shared', 'trash', 'work');
    expect(destroysOnDelete(shared, viewingTrash)).toBe(false);
    expect(folderToLeaveOnDelete(shared, viewingTrash)).toBe('trash');

    const plan = partitionDelete([shared, msg('only-trash', 'trash')], viewingTrash);
    expect(plan.forever.map((e) => e.id)).toEqual(['only-trash']);
    expect(plan.leave).toEqual([{ email: shared, leaveMailboxId: 'trash' }]);
    expect(plan.trash).toEqual([]);
    expect(mailboxesWithout(shared.mailboxIds, 'trash')).toEqual({ work: true });
  });

  it('moves multi-folder Trash+Work hits to Trash in cross-folder search or Work view', () => {
    const shared = msg('shared', 'trash', 'work');
    const crossSearch = deletePolicyFor(MAILBOXES, {
      viewedMailboxId: null,
      deleteAction: 'trash',
      permanentlyDeleteJunk: false,
    });
    const viewingWork = deletePolicyFor(MAILBOXES, {
      viewedMailboxId: 'work',
      deleteAction: 'trash',
      permanentlyDeleteJunk: false,
    });

    expect(folderToLeaveOnDelete(shared, crossSearch)).toBeNull();
    expect(folderToLeaveOnDelete(shared, viewingWork)).toBeNull();
    expect(partitionDelete([shared], crossSearch).trash.map((e) => e.id)).toEqual(['shared']);
    expect(partitionDelete([shared], viewingWork).trash.map((e) => e.id)).toEqual(['shared']);
  });

  it('respects permanentlyDeleteJunk and unified viewedRole', () => {
    const spamOnly = msg('spam', 'junk');
    const spamAndWork = msg('spam-work', 'junk', 'work');

    const keepJunk = deletePolicyFor(MAILBOXES, {
      viewedRole: 'junk',
      deleteAction: 'trash',
      permanentlyDeleteJunk: false,
    });
    expect(partitionDelete([spamOnly, spamAndWork], keepJunk).forever).toEqual([]);
    expect(partitionDelete([spamOnly, spamAndWork], keepJunk).trash.map((e) => e.id)).toEqual(['spam', 'spam-work']);

    const purgeJunk = deletePolicyFor(MAILBOXES, {
      viewedRole: 'junk',
      deleteAction: 'trash',
      permanentlyDeleteJunk: true,
    });
    const plan = partitionDelete([spamOnly, spamAndWork], purgeJunk);
    expect(plan.forever.map((e) => e.id)).toEqual(['spam']);
    expect(plan.leave).toEqual([{ email: spamAndWork, leaveMailboxId: 'junk' }]);
  });

  it('destroys every message when deleteAction is permanent', () => {
    const policy = deletePolicyFor(MAILBOXES, {
      viewedMailboxId: 'trash',
      deleteAction: 'permanent',
      permanentlyDeleteJunk: false,
    });
    const plan = partitionDelete([msg('a', 'inbox'), msg('b', 'trash', 'work')], policy);
    expect(plan.forever.map((e) => e.id)).toEqual(['a', 'b']);
    expect(plan.leave).toEqual([]);
    expect(plan.trash).toEqual([]);
  });

  it('matches both scoped and original mailbox ids', () => {
    const sharedBoxes = [{ id: 'team:t', originalId: 't', role: 'trash' }];
    const policy = deletePolicyFor(sharedBoxes, {
      viewedMailboxId: 't',
      deleteAction: 'trash',
      permanentlyDeleteJunk: false,
    });
    expect(destroysOnDelete(msg('x', 't'), policy)).toBe(true);
    expect(folderToLeaveOnDelete(msg('y', 't', 'w'), policy)).toBe('t');
  });

  it('counts only irreversible destroys when a message has empty mailboxIds', () => {
    const policy = deletePolicyFor(MAILBOXES, {
      viewedMailboxId: null,
      deleteAction: 'trash',
      permanentlyDeleteJunk: false,
    });
    expect(destroysOnDelete({ mailboxIds: {} }, policy)).toBe(false);
  });
});
