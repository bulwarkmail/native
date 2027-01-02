/**
 * Runs `fn` on each item of `items`, at most `concurrency` at a time,
 * returning results in input order. Stops taking new items once `signal`
 * aborts.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  let next = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (next < items.length && !signal?.aborted) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Runs `fn` on each item of `items`, at most `perGroupConcurrency` at a time
 * within each group returned by `groupOf`, while groups run in parallel.
 * Returns results in input order and stops taking new items once `signal`
 * aborts.
 */
export async function mapByGroupWithConcurrency<T, R>(
  items: readonly T[],
  groupOf: (item: T) => string,
  perGroupConcurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const groups = new Map<string, Array<{ item: T; index: number }>>();
  for (let i = 0; i < items.length; i++) {
    const key = groupOf(items[i]);
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push({ item: items[i], index: i });
  }
  const results = new Array<R>(items.length);
  await Promise.all(
    [...groups.values()].map((group) =>
      mapWithConcurrency(
        group,
        perGroupConcurrency,
        async ({ item, index }) => {
          results[index] = await fn(item, index);
        },
        signal,
      ),
    ),
  );
  return results;
}
