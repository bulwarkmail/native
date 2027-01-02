import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../email-detail-cache', () => ({ loadDetails: vi.fn(), peekDetail: vi.fn() }));

import { loadDetails, peekDetail } from '../email-detail-cache';
import { createMessagePrefetch, MAX_PREFETCHED_ROWS, PREFETCH_DELAY_MS } from '../message-prefetch';

const load = vi.mocked(loadDetails);
const peek = vi.mocked(peekDetail);
const held = new Set<string>();

beforeEach(() => {
  vi.useFakeTimers();
  held.clear();
  load.mockReset().mockImplementation(async (ids) => {
    ids.forEach((id) => held.add(id));
    return new Map();
  });
  peek.mockReset().mockImplementation((id) => (held.has(id) ? ({ id } as never) : undefined));
});
afterEach(() => { vi.useRealTimers(); });

describe('createMessagePrefetch', () => {
  it('loads the rows in one request per account once the list has been still', async () => {
    const prepare = vi.fn();
    createMessagePrefetch(prepare).schedule(() => [{ id: 'a' }, { id: 's', accountId: 'shared' }, { id: 'b' }]);
    await vi.advanceTimersByTimeAsync(PREFETCH_DELAY_MS - 1);
    expect(load).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(load.mock.calls).toEqual([[['a', 'b'], undefined], [['s'], 'shared']]);
    expect(prepare.mock.calls.map(([email, accountId]) => [email.id, accountId]))
      .toEqual([['a', undefined], ['s', 'shared'], ['b', undefined]]);
  });

  it('does not load held messages, and stops at the limit', async () => {
    held.add('m0');
    const targets = Array.from({ length: MAX_PREFETCHED_ROWS + 4 }, (_, i) => ({ id: `m${i}` }));
    createMessagePrefetch(vi.fn()).schedule(() => targets);
    await vi.runAllTimersAsync();
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0][0]).toEqual(targets.slice(1, MAX_PREFETCHED_ROWS).map((x) => x.id));
  });

  it('starts over when the rows change', async () => {
    const prefetch = createMessagePrefetch(vi.fn());
    prefetch.schedule(() => [{ id: 'a' }]);
    await vi.advanceTimersByTimeAsync(PREFETCH_DELAY_MS - 1);
    prefetch.schedule(() => [{ id: 'b' }]);
    await vi.runAllTimersAsync();
    expect(load.mock.calls).toEqual([[['b'], undefined]]);
  });

  it('prepares nothing more once cancelled', async () => {
    const prepare = vi.fn();
    const prefetch = createMessagePrefetch(prepare);
    prepare.mockImplementation(() => prefetch.cancel());
    prefetch.schedule(() => [{ id: 'a' }, { id: 'b' }]);
    await vi.runAllTimersAsync();
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});
