import { describe, expect, it } from 'vitest';
import { earlierUnreadThreadEmailIds, replyKeywordPatch } from '../reply-mark-read';

describe('reply-mark-read', () => {
  it('adds $seen when markReadOnReply is enabled', () => {
    expect(replyKeywordPatch('$answered', true)).toEqual({ $answered: true, $seen: true });
    expect(replyKeywordPatch('$forwarded', true)).toEqual({ $forwarded: true, $seen: true });
    expect(replyKeywordPatch('$answered', false)).toEqual({ $answered: true });
    expect(replyKeywordPatch('$forwarded', false)).toEqual({ $forwarded: true });
  });

  it('finds earlier unread non-draft thread messages only', () => {
    const ids = earlierUnreadThreadEmailIds(
      { id: 'm3', receivedAt: '2026-12-01T12:00:00Z' },
      [
        { id: 'm1', receivedAt: '2026-12-01T10:00:00Z', keywords: {} },
        { id: 'm2', receivedAt: '2026-12-01T11:00:00Z', keywords: { $seen: true } },
        { id: 'd1', receivedAt: '2026-12-01T11:30:00Z', keywords: { $draft: true } },
        { id: 'm3', receivedAt: '2026-12-01T12:00:00Z', keywords: {} },
        { id: 'm4', receivedAt: '2026-12-01T13:00:00Z', keywords: {} },
      ],
    );
    expect(ids).toEqual(['m1']);
  });
});
