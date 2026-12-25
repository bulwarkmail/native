import { describe, expect, it, vi } from 'vitest';

const { client, patchKeywordsForEmails } = vi.hoisted(() => ({
  client: { isConnected: true, username: 'me', serverUrl: 'https://a.example', accountId: 'acc', request: vi.fn() },
  patchKeywordsForEmails: vi.fn(async () => undefined),
}));
vi.mock('../../api/jmap-client', () => ({ jmapClient: client }));
vi.mock('../../api/email', () => ({
  getThread: vi.fn(async () => ({ id: 't', emailIds: ['m1', 'm2'] })),
  patchKeywordsForEmails,
}));

import { markEarlierUnreadInThread, matchUniqueInReplyToId } from '../mark-answered-in-reply-to';

describe('matchUniqueInReplyToId', () => {
  it('matches a single non-draft message by normalized messageId', () => {
    const candidates = [
      { id: 'd1', messageId: ['abc@example.org'], keywords: { $draft: true } },
      { id: 'm1', messageId: ['<abc@example.org>'], keywords: {} },
      { id: 'm2', messageId: ['other@example.org'], keywords: {} },
    ];
    expect(matchUniqueInReplyToId(candidates, ['abc@example.org'])).toBe('m1');
  });

  it('returns null when ambiguous or missing', () => {
    const dup = [
      { id: 'm1', messageId: ['abc@example.org'], keywords: {} },
      { id: 'm2', messageId: ['abc@example.org'], keywords: {} },
    ];
    expect(matchUniqueInReplyToId(dup, ['<abc@example.org>'])).toBeNull();
    expect(matchUniqueInReplyToId(dup, ['missing@example.org'])).toBeNull();
    expect(matchUniqueInReplyToId(dup, [])).toBeNull();
  });
});

describe('markEarlierUnreadInThread', () => {
  const answer = (list: unknown[]) => ({ methodResponses: [['Email/get', { list }, '0']] });
  const original = { id: 'm2', threadId: 't', receivedAt: '2026-12-02T00:00:00Z' };
  const earlier = { id: 'm1', receivedAt: '2026-12-01T00:00:00Z', keywords: {} };

  it('marks the earlier messages as read, but none in an account opened meanwhile', async () => {
    client.request.mockResolvedValueOnce(answer([original])).mockResolvedValueOnce(answer([earlier]));
    await markEarlierUnreadInThread('m2', undefined, undefined);
    expect(patchKeywordsForEmails).toHaveBeenCalledWith(['m1'], { $seen: true }, undefined);

    patchKeywordsForEmails.mockClear();
    client.request.mockResolvedValueOnce(answer([original])).mockImplementationOnce(async () => {
      client.serverUrl = 'https://b.example';
      return answer([earlier]);
    });
    await markEarlierUnreadInThread('m2', undefined, undefined);
    expect(patchKeywordsForEmails).not.toHaveBeenCalled();
  });
});
