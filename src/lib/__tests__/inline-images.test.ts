import { describe, expect, it, vi } from 'vitest';
import { fetchInlineWithRetry, runWithConcurrency } from '../inline-images';

describe('inline image concurrency and retry', () => {
  it('bounds concurrent inline image fetches to the requested limit', async () => {
    let active = 0;
    let peak = 0;
    const seen: number[] = [];
    await runWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      seen.push(item);
      active -= 1;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(seen.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('retries once on transient 429 or 503 errors and does not retry permanent 404 errors', async () => {
    const transient = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('HTTP 429 Too Many Requests'))
      .mockResolvedValueOnce('data:image/png;base64,abc');
    expect(await fetchInlineWithRetry(transient, 1)).toBe('data:image/png;base64,abc');
    expect(transient).toHaveBeenCalledTimes(2);

    const permanent = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('HTTP 404 Not Found'));
    await expect(fetchInlineWithRetry(permanent, 1)).rejects.toThrow('404');
    expect(permanent).toHaveBeenCalledTimes(1);
  });
});
