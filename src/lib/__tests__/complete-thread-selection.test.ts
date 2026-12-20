import { describe, expect, it } from 'vitest';
import type { Email } from '../../api/types';
import { threadsNeedingExpansion, unloadedThreadEmailIds } from '../complete-thread-selection';

const mail = (id: string, threadId: string, jmapAccountId?: string): Email => ({
  id,
  blobId: id,
  threadId,
  jmapAccountId,
  mailboxIds: { inbox: true },
  keywords: {},
  size: 10,
  receivedAt: '2026-12-01T00:00:00Z',
  subject: 'S',
  preview: '',
  hasAttachment: false,
});

describe('complete-thread-selection', () => {
  it('detects threads whose server count exceeds loaded rows', () => {
    const e1 = mail('e1', 't1');
    const e2 = mail('e2', 't2', 'shared');
    const e3 = mail('e3', 't3');
    const needed = threadsNeedingExpansion(
      [e1, e2, e3],
      [e1, e2, e3],
      { t1: 3, 'shared:t2': 2, t3: 1 },
      false,
    );
    expect(needed.get(undefined)).toEqual(['t1']);
    expect(needed.get('shared')).toEqual(['t2']);
  });

  it('skips expansion when threading is disabled', () => {
    const e1 = mail('e1', 't1');
    expect(threadsNeedingExpansion([e1], [e1], { t1: 4 }, true).size).toBe(0);
  });

  it('returns only unloaded member ids without duplicates', () => {
    const extra = unloadedThreadEmailIds(
      [
        { id: 't1', emailIds: ['e1', 'e2', 'e3'] },
        { id: 't2', emailIds: ['e3', 'e4'] },
      ],
      new Set(['e1']),
    );
    expect(extra).toEqual(['e2', 'e3', 'e4']);
  });
});
