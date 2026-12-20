import { describe, expect, it } from 'vitest';
import { matchUniqueInReplyToId } from '../mark-answered-in-reply-to';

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
