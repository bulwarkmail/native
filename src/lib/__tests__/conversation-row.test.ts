import { describe, expect, it } from 'vitest';
import type { Email, Mailbox } from '../../api/types';
import { listFolder, rowMessages, sentCopiesOutsideFolder, starToggleTarget } from '../conversation-row';

const email = (id: string, mailboxIds: Record<string, boolean>, keywords: Record<string, boolean> = {}): Email => ({
  id,
  blobId: id,
  threadId: 't1',
  mailboxIds,
  keywords,
  size: 100,
  receivedAt: '2026-12-01T10:00:00Z',
  subject: 'Hi',
  preview: '',
  from: undefined,
  to: undefined,
  hasAttachment: false,
});

const where = (folderRole: string | null) => ({
  folderRole,
  inSent: (e: Email) => !!e.mailboxIds.sent,
  inDrafts: (e: Email) => !!e.mailboxIds.drafts,
  inJunk: (e: Email) => !!e.mailboxIds.junk,
});

describe('listFolder', () => {
  const folders = [{ id: 'inbox', role: 'inbox' }, { id: 'sent', role: 'sent' }] as Mailbox[];

  it('is the open folder, or the one picked in the filters', () => {
    expect(listFolder('current', 'sent', folders)?.role).toBe('sent');
    expect(listFolder('sent', 'inbox', folders)?.role).toBe('sent');
  });

  it('is none for a search across the folders, whichever is open', () => {
    expect(listFolder('all', 'sent', folders)).toBeUndefined();
  });
});

describe('rowMessages', () => {
  const inbox = email('1', { inbox: true });
  const sent = email('2', { sent: true });
  const draft = email('3', { drafts: true }, { $draft: true });

  it('excludes drafts outside Drafts', () => {
    expect(rowMessages([inbox, sent, draft], 'delete', where('inbox')).map((e) => e.id)).toEqual(['1', '2']);
    expect(rowMessages([inbox, draft], 'delete', where('drafts')).map((e) => e.id)).toEqual(['1', '3']);
  });

  it('keeps Sent copies out of Archive and Spam outside Sent', () => {
    expect(rowMessages([inbox, sent], 'archive', where('inbox')).map((e) => e.id)).toEqual(['1']);
    expect(rowMessages([inbox, sent], 'spam', where('inbox')).map((e) => e.id)).toEqual(['1']);
    expect(rowMessages([inbox, sent], 'archive', where('sent')).map((e) => e.id)).toEqual(['1', '2']);
    expect(rowMessages([inbox, sent], 'delete', where('inbox')).map((e) => e.id)).toEqual(['1', '2']);
  });

  it('takes only the messages in Junk for Not spam', () => {
    const junk = email('4', { junk: true });
    const filed = email('5', { project: true });
    expect(rowMessages([junk, sent, filed], 'notSpam', where('junk')).map((e) => e.id)).toEqual(['4']);
    expect(rowMessages([inbox, filed], 'notSpam', where('junk'))).toEqual([]);
    expect(rowMessages([filed], 'notSpam', where('junk'))).toEqual([]);
    expect(rowMessages([junk], 'notSpam', where('junk')).map((e) => e.id)).toEqual(['4']);
  });

  it('returns single messages unchanged', () => {
    expect(rowMessages([draft], 'archive', where('inbox')).map((e) => e.id)).toEqual(['3']);
  });

  it('counts sent copies outside Sent and clears stars when any member is starred', () => {
    expect(sentCopiesOutsideFolder([inbox, sent], where('inbox'))).toBe(1);
    expect(sentCopiesOutsideFolder([inbox, sent], where('sent'))).toBe(0);
    expect(starToggleTarget([email('a', { inbox: true }, { $flagged: true }), email('b', { inbox: true })])).toBe(false);
    expect(starToggleTarget([email('a', { inbox: true }), email('b', { inbox: true })])).toBe(true);
  });
});
