import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Trash had no Restore, and a selection of read and unread mail could only
// be marked read (webmail lib/trash-origin.ts, e8d8486b8).

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (k: string) => storage.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => { storage.set(k, v); }),
  },
}));

import { loadTrashOrigins, rememberTrashOrigins, resetTrashOriginsForTests, restoreTarget, restoreTargetForAll } from '../trash-origin';

const MAILBOXES = [
  { id: 'inbox', role: 'inbox' },
  { id: 'work', role: null },
  { id: 'readonly', role: null, myRights: { mayAddItems: false } },
  { id: 'trash', role: 'trash' },
  { id: 'grp:inbox', role: 'inbox', isShared: true, accountId: 'grp' },
  { id: 'grp:trash', role: 'trash', isShared: true, accountId: 'grp' },
  { id: 'grp:support', role: null, isShared: true, accountId: 'grp' },
];

const OWN = ['me@example.org'];
const LOGIN = 'me@mail.example.org';

beforeEach(() => {
  storage.clear();
  resetTrashOriginsForTests();
});

describe('Restore from Trash', () => {
  it('puts a message back in the folder it left for Trash', () => {
    rememberTrashOrigins(['e1'], 'work', 'trash', LOGIN);
    expect(restoreTarget({ id: 'e1' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('work');
  });

  it('falls back to the Inbox of the account without a note, or when the folder is gone or takes no mail', () => {
    expect(restoreTarget({ id: 'e9' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('inbox');
    rememberTrashOrigins(['e2'], 'gone', 'trash', LOGIN);
    expect(restoreTarget({ id: 'e2' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('inbox');
    rememberTrashOrigins(['e3'], 'readonly', 'trash', LOGIN);
    expect(restoreTarget({ id: 'e3' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('inbox');
    // A group account's Trash goes back to the group's Inbox.
    expect(restoreTarget({ id: 'e9' }, 'grp:trash', MAILBOXES, OWN, LOGIN)).toBe('grp:inbox');
  });

  it('puts drafts back in Drafts and sent messages in Sent when nothing was noted', () => {
    const withRoles = [...MAILBOXES, { id: 'drafts', role: 'drafts' }, { id: 'sent', role: 'sent' }];
    const draft = { id: 'd', keywords: { $draft: true }, from: [{ email: 'me@example.org' }] };
    const sent = { id: 's', keywords: {}, from: [{ email: 'Me@example.org' }] };
    expect(restoreTarget(draft, 'trash', withRoles, OWN, LOGIN)).toBe('drafts');
    expect(restoreTarget(sent, 'trash', withRoles, OWN, LOGIN)).toBe('sent');
    expect(restoreTarget({ ...sent, from: [{ email: 'you@example.org' }] }, 'trash', withRoles, OWN, LOGIN)).toBe('inbox');
    expect(restoreTargetForAll([draft, sent], 'trash', withRoles, OWN, LOGIN)).toBe('inbox');
    // The group has no Drafts of its own.
    expect(restoreTarget(draft, 'grp:trash', withRoles, OWN, LOGIN)).toBe('grp:inbox');
  });

  it('keeps the notes of each account apart, as ids repeat across accounts', () => {
    rememberTrashOrigins(['e1'], 'grp:support', 'grp:trash', LOGIN);
    expect(restoreTarget({ id: 'e1' }, 'grp:trash', MAILBOXES, OWN, LOGIN)).toBe('grp:support');
    expect(restoreTarget({ id: 'e1' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('inbox');
  });

  it('keeps the notes of each login apart, whose folders and messages can have the same ids', () => {
    rememberTrashOrigins(['e1'], 'work', 'trash', LOGIN);
    expect(restoreTarget({ id: 'e1' }, 'trash', MAILBOXES, OWN, 'other@mail.example.org')).toBe('inbox');
    expect(restoreTarget({ id: 'e1' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('work');
  });

  it('sends a selection to one folder: where all came from, or the Inbox when they differ', () => {
    rememberTrashOrigins(['a', 'b'], 'work', 'trash', LOGIN);
    expect(restoreTargetForAll([{ id: 'a' }, { id: 'b' }], 'trash', MAILBOXES, OWN, LOGIN)).toBe('work');
    expect(restoreTargetForAll([{ id: 'a' }, { id: 'x' }], 'trash', MAILBOXES, OWN, LOGIN)).toBe('inbox');
    expect(restoreTargetForAll([], 'trash', MAILBOXES, OWN, LOGIN)).toBeUndefined();
  });

  it('keeps the notes over a restart', async () => {
    rememberTrashOrigins(['e1'], 'work', 'trash', LOGIN);
    await new Promise((r) => setTimeout(r, 0));
    resetTrashOriginsForTests();
    await loadTrashOrigins();
    expect(restoreTarget({ id: 'e1' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('work');
  });

  it('keeps what an earlier run noted when the first note of a cold start is saved', async () => {
    storage.set('bulwark.trashOrigin.v1', JSON.stringify({ 'trash|old': 'work' }));
    await rememberTrashOrigins(['e1'], 'work', 'trash', LOGIN);
    resetTrashOriginsForTests();
    await loadTrashOrigins();
    expect(restoreTarget({ id: 'old' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('work');
    expect(restoreTarget({ id: 'e1' }, 'trash', MAILBOXES, OWN, LOGIN)).toBe('work');
  });

  it('is noted on delete and offered in the Trash selection bar and the reader', () => {
    const read = (p: string) => fs.readFileSync(path.resolve(__dirname, '../..', p), 'utf8');
    const store = read('stores/email-store.ts');
    expect(store).toMatch(/rememberTrashOrigins\(\[emailId\], currentMailboxId, trashMailboxId, state\.activeAccountId\);/);
    expect(store).toMatch(/rememberTrashOrigins\(trashed\.map\(\(e\) => e\.id\), currentMailboxId, trashMailboxId, state\.activeAccountId\);/);
    const list = read('screens/EmailListScreen.tsx');
    expect(list).toMatch(/restoreTargetForAll\(selectedEmails, currentMailboxId, mailboxes, /);
    expect(list).toMatch(/onPress: \(\) => handleBatchMovePick\(restoreTo\),/);
    // Read and unread selected: both actions.
    expect(list).toMatch(/\.\.\.\(selectionMixedRead \? \[\{\r?\n\s*key: 'unread' as const,/);
    const reader = read('screens/EmailThreadScreen.tsx');
    expect(reader).toMatch(/onRestore=\{restoreTo \? \(\) => onMoveToMailbox\(restoreTo\) : undefined\}/);
  });
});
