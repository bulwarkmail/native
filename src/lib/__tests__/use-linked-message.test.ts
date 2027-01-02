import { describe, it, expect } from 'vitest';

import {
  linkedPaneParams,
  linkedRowIndex,
  paneRowAfterRefresh,
  pendingMessageAction,
  removeUnifiedPaneRow,
  type UnifiedRowRef,
} from '../use-linked-message';

const rows = [
  { id: 'A', jmapAccountId: undefined },
  { id: 'M1', jmapAccountId: 'team' },
  { id: 'M1', jmapAccountId: undefined },
];
const accountOf = (row: { jmapAccountId?: string }) => row.jmapAccountId;
const rowKey = (row: { id: string; jmapAccountId?: string }) =>
  (row.jmapAccountId ? `${row.jmapAccountId}:${row.id}` : row.id);

describe('linkedRowIndex', () => {
  it('finds the tapped message among the rows of its own account', () => {
    expect(linkedRowIndex(rows, { emailId: 'M1' }, accountOf)).toBe(2);
  });

  it('finds a group mailbox message by its account, never an own one with the same id', () => {
    expect(linkedRowIndex(rows, { emailId: 'M1', jmapAccountId: 'team' }, accountOf)).toBe(1);
  });

  it('reports a message the list does not hold', () => {
    expect(linkedRowIndex(rows, { emailId: 'B' }, accountOf)).toBe(-1);
    expect(linkedRowIndex(rows, { emailId: 'A', jmapAccountId: 'team' }, accountOf)).toBe(-1);
  });
});

describe('linkedRowIndex in a threaded list', () => {
  const threaded = [
    { id: 'X', threadId: 'TX', jmapAccountId: undefined },
    { id: 'NEW', threadId: 'T1', jmapAccountId: 'team' },
    { id: 'NEW', threadId: 'T1', jmapAccountId: undefined },
  ];

  it('highlights the conversation row when the linked message is an older one in it', () => {
    expect(linkedRowIndex(threaded, { emailId: 'OLD', threadId: 'T1' }, accountOf, true)).toBe(2);
    expect(linkedRowIndex(threaded, { emailId: 'OLD', threadId: 'T1', jmapAccountId: 'team' }, accountOf, true)).toBe(1);
  });

  it('prefers the row of the message itself', () => {
    const rowsWithBoth = [...threaded, { id: 'OLD', threadId: 'T1', jmapAccountId: undefined }];
    expect(linkedRowIndex(rowsWithBoth, { emailId: 'OLD', threadId: 'T1' }, accountOf, true)).toBe(3);
  });

  it('highlights nothing for an unlisted message when each message has its own row', () => {
    expect(linkedRowIndex(threaded, { emailId: 'OLD', threadId: 'T1' }, accountOf, false)).toBe(-1);
  });
});

describe('paneRowAfterRefresh', () => {
  const before = [
    { id: 'X', threadId: 'TX', jmapAccountId: undefined },
    { id: 'OLD', threadId: 'T1', jmapAccountId: undefined },
  ];
  const after = [
    { id: 'NEW', threadId: 'T1', jmapAccountId: undefined },
    { id: 'X', threadId: 'TX', jmapAccountId: undefined },
  ];
  const open = { params: { emailId: 'NEW', threadId: 'T1' }, rowKey: 'OLD', index: 1 };

  it('moves the highlight onto the conversation\'s new row once the inbox refreshes', () => {
    expect(paneRowAfterRefresh(after, open, null, accountOf, rowKey, true)).toEqual({ index: 0, rowKey: 'NEW' });
  });

  it('follows the page the pager moved to', () => {
    expect(paneRowAfterRefresh(after, open, { emailId: 'X', threadId: 'TX' }, accountOf, rowKey, true))
      .toEqual({ index: 1, rowKey: 'X' });
  });

  it('leaves the highlight alone when the row is already right or gone', () => {
    expect(paneRowAfterRefresh(before, { ...open, params: { emailId: 'OLD', threadId: 'T1' } }, null, accountOf, rowKey, true))
      .toEqual({ index: 1, rowKey: 'OLD' });
    expect(paneRowAfterRefresh([before[0]], open, null, accountOf, rowKey, true)).toBeNull();
  });
});

describe('linkedPaneParams', () => {
  const row = { emailId: 'NEW', threadId: 'T1', subject: 'Re: Plans', jmapAccountId: 'team', emailIds: ['X', 'NEW', 'Y'] };

  it('shows the linked message on its conversation row, paging over the same rows', () => {
    expect(linkedPaneParams({ emailId: 'OLD', threadId: 'T1', jmapAccountId: 'team' }, row)).toEqual({
      emailId: 'OLD', threadId: 'T1', jmapAccountId: 'team', emailIds: ['X', 'OLD', 'Y'],
    });
  });

  it('keeps what the link asked for', () => {
    expect(linkedPaneParams({ emailId: 'NEW', threadId: 'T1', subject: 'Plans', emailIds: ['NEW'], action: 'reply' }, row)).toEqual({
      emailId: 'NEW', threadId: 'T1', subject: 'Plans', jmapAccountId: 'team', emailIds: ['NEW'], action: 'reply',
    });
  });

  it('takes the row subject when the row is the message', () => {
    expect(linkedPaneParams({ emailId: 'NEW', threadId: 'T1' }, row).subject).toBe('Re: Plans');
  });
});

describe('pendingMessageAction', () => {
  const pending = {
    message: { emailId: 'M1', threadId: 'T1' },
    appAccountId: 'acct-a',
  };

  it('waits while the mail store has switched ahead of auth', () => {
    expect(pendingMessageAction(pending, 'acct-a', 'acct-b', true)).toBe('wait');
  });

  it('drops the pending message once auth switches away', () => {
    expect(pendingMessageAction(pending, 'acct-b', 'acct-b', true)).toBe('drop');
  });

  it('consumes only when enabled and both auth and mail store match the target account', () => {
    expect(pendingMessageAction(pending, 'acct-a', 'acct-a', false)).toBe('wait');
    expect(pendingMessageAction(pending, 'acct-a', 'acct-a', true)).toBe('consume');
  });
});

describe('removeUnifiedPaneRow', () => {
  const keyOf = (row: UnifiedRowRef) => `${row.sourceAccountId}:${row.jmapAccountId}:${row.id}`;

  it('removes only the group row and advances within the group account when ids collide', () => {
    const list: UnifiedRowRef[] = [
      { id: 'M1', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'M1', sourceAccountId: 'app-1', jmapAccountId: 'team', isShared: true },
      { id: 'M2', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'M3', sourceAccountId: 'app-1', jmapAccountId: 'team', isShared: true },
    ];
    const result = removeUnifiedPaneRow(
      list,
      { rowKey: keyOf(list[1]), index: 1, params: { emailId: 'M1', jmapAccountId: 'team' } },
      'app-1',
      keyOf,
    );
    expect(result.rows.map(keyOf)).toEqual([keyOf(list[0]), keyOf(list[2]), keyOf(list[3])]);
    expect(result.next).toEqual(list[3]);
  });

  it('opens the next row of the account after a whole conversation leaves the unified list', () => {
    const list: UnifiedRowRef[] = [
      { id: 'A', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'B2', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'B1', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'B1', sourceAccountId: 'app-1', jmapAccountId: 'team', isShared: true },
      { id: 'C', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
    ];
    const result = removeUnifiedPaneRow(
      list,
      { rowKey: keyOf(list[1]), index: 1, params: { emailId: 'B2' } },
      'app-1',
      keyOf,
      'B2',
      null,
      ['B2', 'B1'],
    );
    expect(result.rows.map(keyOf)).toEqual([keyOf(list[0]), keyOf(list[3]), keyOf(list[4])]);
    expect(result.next).toEqual(list[4]);
  });

  it('closes the pane when the only row in the inbox is removed', () => {
    const list: UnifiedRowRef[] = [
      { id: 'M1', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
    ];
    const result = removeUnifiedPaneRow(
      list,
      { rowKey: keyOf(list[0]), index: 0, params: { emailId: 'M1' } },
      'app-1',
      keyOf,
    );
    expect(result.rows).toEqual([]);
    expect(result.next).toBeNull();
  });

  it('keeps a personal row when a missing group message with the same id is removed', () => {
    const list: UnifiedRowRef[] = [
      { id: 'M1', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
    ];
    const result = removeUnifiedPaneRow(
      list,
      { rowKey: '', index: -1, params: { emailId: 'M1', jmapAccountId: 'team' } },
      'app-1',
      keyOf,
    );
    expect(result.rows).toEqual(list);
    expect(result.next).toBeNull();
  });

  it('removes only the personal row and keeps a group row with the same id', () => {
    const list: UnifiedRowRef[] = [
      { id: 'M1', sourceAccountId: 'app-1', jmapAccountId: 'team', isShared: true },
      { id: 'M1', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'M2', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
    ];
    const result = removeUnifiedPaneRow(
      list,
      { rowKey: keyOf(list[1]), index: 1, params: { emailId: 'M1' } },
      'app-1',
      keyOf,
    );
    expect(result.rows.map(keyOf)).toEqual([keyOf(list[0]), keyOf(list[2])]);
    expect(result.next).toEqual(list[2]);
  });

  it('removes the paged message instead of the original pane target', () => {
    const list: UnifiedRowRef[] = [
      { id: 'A', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'B', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'C', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
    ];
    const result = removeUnifiedPaneRow(
      list,
      { rowKey: keyOf(list[0]), index: 0, params: { emailId: 'A' } },
      'app-1',
      keyOf,
      'B',
    );
    expect(result.rows.map(keyOf)).toEqual([keyOf(list[0]), keyOf(list[2])]);
    expect(result.next).toEqual(list[2]);
  });

  it('uses the active page last known position when that row already left the list', () => {
    const list: UnifiedRowRef[] = [
      { id: 'A', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'B', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
      { id: 'D', sourceAccountId: 'app-1', jmapAccountId: 'own', isShared: false },
    ];
    const result = removeUnifiedPaneRow(
      list,
      { rowKey: keyOf(list[0]), index: 0, params: { emailId: 'A' } },
      'app-1',
      keyOf,
      'C',
      { emailId: 'C', rowKey: 'app-1:own:C', index: 2 },
    );
    expect(result.rows).toEqual(list);
    expect(result.next).toEqual(list[2]);
  });
});
