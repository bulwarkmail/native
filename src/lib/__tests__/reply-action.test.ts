import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openReplyWhenReady, replyActionToHandBack } from '../reply-action';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('openReplyWhenReady', () => {
  it('opens the composer once the saved replies are in', async () => {
    const open = vi.fn();
    const done = openReplyWhenReady(Promise.resolve(), 500, () => true, open);
    await done;
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens it after the wait when the saved replies are slow', async () => {
    const open = vi.fn();
    const done = openReplyWhenReady(new Promise(() => undefined), 500, () => true, open);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens nothing once the reader went away or another account took over during the wait', async () => {
    const open = vi.fn();
    let wanted = true;
    const done = openReplyWhenReady(new Promise(() => undefined), 500, () => wanted, open);
    wanted = false;
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(open).not.toHaveBeenCalled();
  });
});

describe('replyActionToHandBack', () => {
  it('hands a Reply still waiting for its saved replies back to the pane', () => {
    expect(replyActionToHandBack({ action: 'reply', opened: false, samePage: true })).toBe('reply');
  });

  it('drops the Reply once its composer opened', () => {
    expect(replyActionToHandBack({ action: 'reply', opened: true, samePage: true })).toBeUndefined();
  });

  it('drops the Reply after paging to another message', () => {
    expect(replyActionToHandBack({ action: 'reply', opened: false, samePage: false })).toBeUndefined();
  });

  it('has nothing to hand back without a Reply', () => {
    expect(replyActionToHandBack({ action: undefined, opened: false, samePage: true })).toBeUndefined();
  });
});
