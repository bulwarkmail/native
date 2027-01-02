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
  fn: (item: T, index: number, groupKey: string) => Promise<R>,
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
    [...groups.entries()].map(([groupKey, group]) =>
      mapWithConcurrency(
        group,
        perGroupConcurrency,
        async ({ item, index }) => {
          results[index] = await fn(item, index, groupKey);
        },
        signal,
      ),
    ),
  );
  return results;
}

export type ServerOutcome<E = unknown> =
  | { status: 'answered' }
  | { status: 'unreachable'; error: E }
  | { status: 'neutral' };

export interface ServerProbe<E = unknown> {
  markAnswered(serverKey: string): void;
  isDead(serverKey: string): boolean;
  deadError(serverKey: string): E | undefined;
  run<R>(
    serverKey: string,
    fn: () => Promise<{ outcome: ServerOutcome<E>; value: R }>,
    onSkipped: (error: E) => R,
  ): Promise<R>;
}

/**
 * Tracks per-server liveness across one concurrent batch so a fast unreachable
 * failure waits for in-flight peers instead of skipping queued accounts early,
 * while a server where every in-flight attempt fails unreachable skips the rest.
 */
export function createServerProbe<E = unknown>(): ServerProbe<E> {
  type State = {
    inFlight: number;
    status: 'unknown' | 'alive' | 'dead';
    error?: E;
    waiters: Array<() => void>;
  };
  const states = new Map<string, State>();
  const get = (k: string): State => {
    let s = states.get(k);
    if (!s) states.set(k, (s = { inFlight: 0, status: 'unknown', waiters: [] }));
    return s;
  };
  const wake = (s: State) => {
    for (const fn of s.waiters.splice(0)) fn();
  };

  return {
    markAnswered(k) {
      const s = get(k);
      s.status = 'alive';
      delete s.error;
      wake(s);
    },
    isDead: (k) => states.get(k)?.status === 'dead',
    deadError: (k) => (states.get(k)?.status === 'dead' ? states.get(k)!.error : undefined),
    async run<R>(
      k: string,
      fn: () => Promise<{ outcome: ServerOutcome<E>; value: R }>,
      onSkipped: (error: E) => R,
    ): Promise<R> {
      const s = get(k);
      if (s.status === 'dead') return onSkipped(s.error as E);
      s.inFlight++;
      let outcome: ServerOutcome<E> = { status: 'neutral' };
      let value!: R;
      try {
        ({ outcome, value } = await fn());
      } finally {
        s.inFlight--;
        if (outcome.status === 'answered') {
          s.status = 'alive';
          delete s.error;
          wake(s);
        } else if (outcome.status === 'unreachable') {
          if (!('error' in s)) s.error = outcome.error;
          if (s.inFlight === 0 && s.status === 'unknown') {
            s.status = 'dead';
            wake(s);
          }
        } else if (s.inFlight === 0) {
          wake(s);
        }
      }
      while (outcome.status === 'unreachable' && s.status === 'unknown' && s.inFlight > 0) {
        await new Promise<void>((r) => s.waiters.push(r));
      }
      return value;
    },
  };
}
