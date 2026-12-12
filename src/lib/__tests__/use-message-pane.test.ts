import { describe, it, expect } from 'vitest';

import { foldOutStep, leavesShownList, rowAfterRemoval, settledParams } from '../use-message-pane';

const keyOf = (row: string) => row;

describe('rowAfterRemoval', () => {
  it('shows the row that took the removed one\'s place', () => {
    // b was open at index 1 and has left the list.
    expect(rowAfterRemoval(['a', 'c', 'd'], { rowKey: 'b', index: 1 }, keyOf)).toBe('c');
  });

  it('falls back to the new last row when the last one went', () => {
    expect(rowAfterRemoval(['a', 'b'], { rowKey: 'c', index: 2 }, keyOf)).toBe('b');
  });

  it('closes the pane when the list is empty', () => {
    expect(rowAfterRemoval([], { rowKey: 'a', index: 0 }, keyOf)).toBeNull();
  });

  it('closes the pane when the only row of a filtered list went', () => {
    const inA = (row: string) => row.startsWith('a');
    expect(rowAfterRemoval([], { rowKey: 'a0', index: 0 }, keyOf, inA)).toBeNull();
    expect(rowAfterRemoval(['b0', 'a1'], { rowKey: 'a0', index: -1 }, keyOf, inA)).toBe('a1');
  });

  it('keeps to the eligible rows, first towards the end of the list', () => {
    // Rows of two accounts, a1 and b1 alternating: a1 was open at index 1.
    const rows = ['a0', 'b0', 'b1', 'a2', 'b2'];
    const inA = (row: string) => row.startsWith('a');
    expect(rowAfterRemoval(rows, { rowKey: 'a1', index: 1 }, keyOf, inA)).toBe('a2');
    // Nothing of a after it: the nearest one before.
    expect(rowAfterRemoval(['a0', 'b0', 'b1'], { rowKey: 'a1', index: 1 }, keyOf, inA)).toBe('a0');
    // None of a left: the pane closes rather than open another account's mail.
    expect(rowAfterRemoval(['b0', 'b1'], { rowKey: 'a1', index: 1 }, keyOf, inA)).toBeNull();
  });

  it('closes the pane when the message is still at its place', () => {
    // The list has not caught up yet: never reopen the message that left.
    expect(rowAfterRemoval(['a', 'b', 'c'], { rowKey: 'b', index: 1 }, keyOf)).toBeNull();
  });
});

describe('leavesShownList', () => {
  it('closes the pane when the user moves to another folder', () => {
    expect(leavesShownList({ mailboxId: 'inbox', unified: null }, { mailboxId: 'archive', unified: null })).toBe(true);
  });

  it('closes the pane when a unified view comes or goes', () => {
    const view = { role: 'inbox' };
    expect(leavesShownList({ mailboxId: 'inbox', unified: null }, { mailboxId: 'inbox', unified: view })).toBe(true);
    expect(leavesShownList({ mailboxId: 'inbox', unified: view }, { mailboxId: 'inbox', unified: null })).toBe(true);
  });

  it('keeps a message opened from a notification while the first folder loads', () => {
    expect(leavesShownList({ mailboxId: null, unified: null }, { mailboxId: 'inbox', unified: null })).toBe(false);
  });

  it('closes the pane when the mail account changes, even on a folder with the same id', () => {
    expect(leavesShownList(
      { mailboxId: 'inbox', unified: null, accountId: 'acct-a' },
      { mailboxId: 'inbox', unified: null, accountId: 'acct-b' },
    )).toBe(true);
  });

  it('keeps a message opened while the first account was still loading', () => {
    expect(leavesShownList(
      { mailboxId: null, unified: null, accountId: null },
      { mailboxId: 'inbox', unified: null, accountId: 'acct-a' },
    )).toBe(false);
  });

  it('keeps the message on show when nothing changed', () => {
    expect(leavesShownList({ mailboxId: 'inbox', unified: null }, { mailboxId: 'inbox', unified: null })).toBe(false);
  });
});

describe('settledParams', () => {
  const opened = { emailId: 'A', threadId: 'TA', subject: 'Alpha', jmapAccountId: 'team', emailIds: ['A', 'B'] };

  it('keeps the message the user swiped to when the window gets too narrow', () => {
    expect(settledParams(opened, { emailId: 'B', threadId: 'TB' }, false)).toEqual({
      emailId: 'B', threadId: 'TB', jmapAccountId: 'team', emailIds: ['A', 'B'],
    });
  });

  it('keeps the opened message when the user never swiped', () => {
    expect(settledParams(opened, null, false)).toEqual(opened);
    expect(settledParams(opened, { emailId: 'A', threadId: 'TA' }, false)).toEqual(opened);
  });

  it('does not open the composer again once the reply it was opened for has started', () => {
    expect(settledParams({ ...opened, action: 'reply' }, null, true)).toEqual(opened);
  });

  it('still opens the composer when the window narrowed before the reply could start', () => {
    expect(settledParams({ ...opened, action: 'reply' }, null, false)).toEqual({ ...opened, action: 'reply' });
  });

  it('never replies to a message the user swiped to', () => {
    expect(settledParams({ ...opened, action: 'reply' }, { emailId: 'B', threadId: 'TB' }, false)).not.toHaveProperty('action');
  });
});

describe('foldOutStep', () => {
  const open = { isSplit: false, hasOpen: true, turnedOff: false, focused: true };

  it('moves the message to the full-screen reader when the Mail tab is on show', () => {
    expect(foldOutStep(open)).toBe('handoff');
  });

  it('waits under a draft being written instead of covering it with the reader', () => {
    expect(foldOutStep({ ...open, focused: false })).toBe('park');
  });

  it('lets the message go when the reading pane was turned off', () => {
    expect(foldOutStep({ ...open, turnedOff: true })).toBe('close');
    expect(foldOutStep({ ...open, turnedOff: true, focused: false })).toBe('close');
  });

  it('lets the message go once another account is signed in', () => {
    expect(foldOutStep({ ...open, ownAccount: false })).toBe('close');
    expect(foldOutStep({ ...open, focused: false, ownAccount: false })).toBe('close');
  });

  it('leaves the pane alone while it fits or holds nothing', () => {
    expect(foldOutStep({ ...open, isSplit: true })).toBe('stay');
    expect(foldOutStep({ ...open, hasOpen: false })).toBe('stay');
  });
});
