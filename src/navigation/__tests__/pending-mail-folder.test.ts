import { describe, it, expect, beforeEach } from 'vitest';

import { folderLinkGivesWay, folderLinkSettled, usePendingMailFolder } from '../pending-mail-folder';

beforeEach(() => {
  usePendingMailFolder.setState({ ref: null, selecting: null });
});

describe('folderLinkSettled', () => {
  it('is settled with no folder link under way', () => {
    expect(folderLinkSettled({ ref: null, selecting: null }, null)).toBe(true);
    expect(folderLinkSettled({ ref: null, selecting: null }, 'archive')).toBe(true);
  });

  it('waits while a folder link has not been resolved', () => {
    expect(folderLinkSettled({ ref: 'inbox', selecting: null }, 'archive')).toBe(false);
  });

  it('waits until the folder the link picked is the one on show', () => {
    expect(folderLinkSettled({ ref: null, selecting: 'inbox-id' }, 'archive')).toBe(false);
    expect(folderLinkSettled({ ref: null, selecting: 'inbox-id' }, 'inbox-id')).toBe(true);
  });

  it('clears a stale selecting folder when a new folder link is parked', () => {
    usePendingMailFolder.getState().select('old-id');
    usePendingMailFolder.getState().set('inbox');
    expect(usePendingMailFolder.getState().selecting).toBeNull();
  });
});

describe('folderLinkGivesWay', () => {
  it('lets a waiting notification open its message when the folders cannot be loaded', () => {
    expect(folderLinkGivesWay({ mailboxCount: 0, ref: 'inbox', waitingRef: 'inbox', messagePending: true })).toBe(true);
  });

  it('keeps a folder link of its own until the folders load', () => {
    expect(folderLinkGivesWay({ mailboxCount: 0, ref: 'archive', waitingRef: 'archive', messagePending: false })).toBe(false);
  });

  it('leaves a newer link or loaded folders alone', () => {
    expect(folderLinkGivesWay({ mailboxCount: 0, ref: 'sent', waitingRef: 'inbox', messagePending: true })).toBe(false);
    expect(folderLinkGivesWay({ mailboxCount: 3, ref: 'inbox', waitingRef: 'inbox', messagePending: true })).toBe(false);
  });
});
