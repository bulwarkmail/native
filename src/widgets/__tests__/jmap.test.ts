import { describe, expect, it, vi } from 'vitest';
import type { Email, Mailbox } from '../../api/types';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { folderCounts, moveTo, rankPeople, setTaskDone, toMailItem } from '../jmap';
import type { JMAPClient } from '../../api/jmap-client';

function email(id: string, from: string, name: string, seen: boolean, receivedAt = '2026-09-28T08:00:00Z'): Email {
  return {
    id,
    threadId: `t-${id}`,
    mailboxIds: { inbox: true },
    keywords: seen ? { $seen: true } : {},
    receivedAt,
    from: [{ email: from, name }],
    subject: `Subject ${id}`,
    preview: '  line one\n  line two ',
    hasAttachment: false,
    size: 1,
  } as Email;
}

describe('toMailItem', () => {
  it('maps a list email to what the widgets draw', () => {
    const item = toMailItem(email('1', 'sofia.russo@example.com', 'Sofia Russo', false), 'acc', { threadSize: 2 });
    expect(item).toMatchObject({
      id: '1',
      accountId: 'acc',
      fromName: 'Sofia Russo',
      initials: 'SR',
      unread: true,
      threadSize: 2,
      preview: 'line one line two',
    });
    // Same colour as the webmail's Avatar for this address (avatarColor, #1581).
    expect(item.color).toBe('#16a34a');
  });
});

describe('rankPeople', () => {
  it('ranks senders by volume, skips the user and no-reply senders, and counts unread', () => {
    const people = rankPeople([
      email('1', 'ada@example.com', 'Ada', false),
      email('2', 'ada@example.com', 'Ada', true),
      email('3', 'bob@example.com', 'Bob', false),
      email('4', 'me@example.com', 'Me', false),
      email('5', 'noreply@shop.example', 'Shop', false),
    ], ['Me@example.com']);
    expect(people.map((p) => [p.email, p.unread])).toEqual([['ada@example.com', 1], ['bob@example.com', 1]]);
  });
});

describe('folderCounts', () => {
  it('orders the roles like the sidebar and finds junk by role or name', () => {
    const boxes = [
      { id: 'j', name: 'Spam', role: 'junk', unreadEmails: 3, totalEmails: 3 },
      { id: 'i', name: 'Inbox', role: 'inbox', unreadEmails: 10, totalEmails: 23 },
      { id: 'd', name: 'Drafts', role: 'drafts', unreadEmails: 0, totalEmails: 2 },
    ] as Mailbox[];
    expect(folderCounts(boxes).map((f) => [f.role, f.unread, f.total])).toEqual([
      ['inbox', 10, 23],
      ['drafts', 0, 2],
      ['junk', 3, 3],
    ]);
  });
});

describe('moveTo', () => {
  it('archives into the folder of the year when the archive is kept by year', async () => {
    await AsyncStorage.setItem('webmail:settings:v1', JSON.stringify({ archiveMode: 'year' }));
    const updates: unknown[] = [];
    const answers: Record<string, unknown> = {
      'Mailbox/get': { list: [
        { id: 'i', name: 'Inbox', role: 'inbox' },
        { id: 'a', name: 'Archive', role: 'archive' },
        { id: 'y', name: '2026', parentId: 'a' },
      ] },
      'Email/get': { list: [{ id: 'm1', mailboxIds: { i: true }, receivedAt: '2026-09-15T08:00:00Z' }] },
      'Email/set': { updated: { m1: null } },
    };
    const request = vi.fn(async (calls: Array<[string, Record<string, any>, string]>) => ({
      methodResponses: calls.map(([method, args, id]) => {
        if (method === 'Email/set') updates.push(args.update);
        return [method, answers[method], id];
      }),
    }));
    try {
      expect(await moveTo({ request, accountId: 'acc' } as unknown as JMAPClient, 'm1', 'archive')).toBe(true);
      expect(updates).toEqual([{ m1: { mailboxIds: { y: true } } }]);
    } finally {
      await AsyncStorage.clear();
    }
  });
});

describe('setTaskDone', () => {
  function client(task: Record<string, unknown> | null) {
    const sets: unknown[] = [];
    const request = vi.fn(async (calls: Array<[string, Record<string, any>, string]>) => {
      const [method, args, id] = calls[0];
      if (method === 'CalendarEvent/get') return { methodResponses: [[method, { list: task ? [task] : [] }, id]] };
      sets.push(args.update);
      return { methodResponses: [[method, { updated: { t1: null } }, id]] };
    });
    return { client: { request, getPrimaryAccountId: () => 'cal' } as unknown as JMAPClient, sets, request };
  }

  it('moves a repeating task to its next due date instead of completing the series (#1621)', async () => {
    const { client: c, sets } = client({
      id: 't1', progress: 'needs-action', due: '2026-11-12T09:00:00', showWithoutTime: false,
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily' },
    });
    expect(await setTaskDone(c, 't1', true)).toBe(true);
    expect(sets).toEqual([{ t1: { progress: 'needs-action', due: '2026-11-13T09:00:00' } }]);
  });

  it('leaves a repeating task alone that has moved past the occurrence of the tap', async () => {
    const { client: c, sets } = client({
      id: 't1', progress: 'needs-action', due: '2026-11-13T09:00:00',
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily' },
    });
    expect(await setTaskDone(c, 't1', true, undefined, '2026-11-12T09:00:00')).toBe(true);
    expect(sets).toEqual([]);
    expect(await setTaskDone(c, 't1', true, undefined, '2026-11-13T09:00:00')).toBe(true);
    expect(sets).toHaveLength(1);
  });

  it('writes a counted rule back in the singular, one occurrence shorter', async () => {
    const { client: c, sets } = client({
      id: 't1', progress: 'needs-action', due: '2026-11-12T09:00:00',
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 4, until: null },
    });
    await setTaskDone(c, 't1', true);
    expect(sets).toEqual([{ t1: {
      progress: 'needs-action',
      due: '2026-11-19T09:00:00',
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 3 },
    } }]);
  });

  it('completes a task that does not repeat, and reopens one without reading it', async () => {
    const once = client({ id: 't1', progress: 'needs-action', due: '2026-11-12T09:00:00' });
    await setTaskDone(once.client, 't1', true);
    expect(once.sets).toEqual([{ t1: { progress: 'completed', percentComplete: 100 } }]);
    const reopen = client(null);
    await setTaskDone(reopen.client, 't1', false);
    expect(reopen.request).toHaveBeenCalledTimes(1);
    expect(reopen.sets).toEqual([{ t1: { progress: 'needs-action', percentComplete: 0 } }]);
  });
});
