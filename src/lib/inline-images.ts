/**
 * Fetch inline (cid) images with a bounded concurrency cap and one short retry
 * on transient failures so messages with more inline images than a server
 * allows at once still load every part.
 */
export const INLINE_IMAGE_CONCURRENCY = 4;

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const cap = Math.max(1, Math.min(limit, items.length || 1));
  let next = 0;
  const runWorker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next++;
      await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: cap }, runWorker));
}

function isRetryableInlineError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:429|502|503|504)\b|rate[- ]limit|too many requests|temporar|timeout|network/i.test(msg);
}

export async function fetchInlineWithRetry<T>(
  fn: () => Promise<T>,
  delayMs = 250,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isRetryableInlineError(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return fn();
  }
}
