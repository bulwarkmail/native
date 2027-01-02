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
  /** Mark a server as having answered in this run (e.g. an earlier active-account request). */
  markAnswered(serverKey: string): void;
  /** True once every in-flight attempt on this server failed unreachable without any answer. */
  isDead(serverKey: string): boolean;
  /** The first unreachable error recorded for a dead server, if any. */
  deadError(serverKey: string): E | undefined;
  /**
   * Run one attempt for `serverKey`.
   *
   * If `serverKey` is already dead, calls `onSkipped(error)` without running `fn`.
   * An `'unreachable'` failure while peers on the same server are still in flight
   * and none have answered yet waits for those peers: as soon as one answers, all
   * continue; only when every in-flight attempt fails without an answer is the
   * server marked dead and remaining queued items skipped. `'neutral'` outcomes
   * (no stored credentials, signed out, refresh unavailable) count as neither.
   */
  run<R>(
    serverKey: string,
    fn: () => Promise<{ outcome: ServerOutcome<E>; value: R }>,
    onSkipped: (error: E) => R,
  ): Promise<R>;
}

interface ProbeState<E> {
  inFlight: number;
  answered: boolean;
  hasFailure: boolean;
  firstFailure: E | undefined;
  isDead: boolean;
  deadError: E | undefined;
  waiters: Array<() => void>;
}

/**
 * Tracks per-server liveness across one concurrent batch so one fast failure
 * never skips peers while other requests to that server are still in flight,
 * while a server where nothing answers skips the rest after the first wave.
 */
export function createServerProbe<E = unknown>(): ServerProbe<E> {
  const states = new Map<string, ProbeState<E>>();
  const stateOf = (serverKey: string): ProbeState<E> => {
    let s = states.get(serverKey);
    if (!s) {
      s = {
        inFlight: 0,
        answered: false,
        hasFailure: false,
        firstFailure: undefined,
        isDead: false,
        deadError: undefined,
        waiters: [],
      };
      states.set(serverKey, s);
    }
    return s;
  };
  const wakeAll = (s: ProbeState<E>) => {
    if (s.waiters.length === 0) return;
    const list = s.waiters;
    s.waiters = [];
    for (const wake of list) wake();
  };
  const waitForResolution = (s: ProbeState<E>): Promise<void> =>
    new Promise<void>((resolve) => {
      s.waiters.push(resolve);
    });

  return {
    markAnswered(serverKey: string) {
      const s = stateOf(serverKey);
      s.answered = true;
      s.isDead = false;
      s.deadError = undefined;
      wakeAll(s);
    },
    isDead(serverKey: string) {
      return states.get(serverKey)?.isDead ?? false;
    },
    deadError(serverKey: string) {
      const s = states.get(serverKey);
      return s?.isDead ? s.deadError : undefined;
    },
    async run<R>(
      serverKey: string,
      fn: () => Promise<{ outcome: ServerOutcome<E>; value: R }>,
      onSkipped: (error: E) => R,
    ): Promise<R> {
      const s = stateOf(serverKey);
      if (s.isDead) return onSkipped(s.deadError as E);
      s.inFlight += 1;
      let outcome: ServerOutcome<E> = { status: 'neutral' };
      let value!: R;
      let threw = false;
      try {
        const res = await fn();
        outcome = res.outcome;
        value = res.value;
      } catch (err) {
        threw = true;
        throw err;
      } finally {
        s.inFlight -= 1;
        if (!threw) {
          if (outcome.status === 'answered') {
            s.answered = true;
            s.isDead = false;
            s.deadError = undefined;
            wakeAll(s);
          } else if (outcome.status === 'unreachable') {
            if (!s.hasFailure) {
              s.hasFailure = true;
              s.firstFailure = outcome.error;
            }
            if (s.inFlight === 0 && !s.answered) {
              s.isDead = true;
              s.deadError = s.firstFailure;
              wakeAll(s);
            }
          } else if (s.inFlight === 0 && !s.answered && s.hasFailure) {
            s.isDead = true;
            s.deadError = s.firstFailure;
            wakeAll(s);
          }
        } else if (s.inFlight === 0 && !s.answered && s.hasFailure) {
          s.isDead = true;
          s.deadError = s.firstFailure;
          wakeAll(s);
        }
      }
      while (outcome.status === 'unreachable' && !s.answered && !s.isDead && s.inFlight > 0) {
        await waitForResolution(s);
      }
      return value;
    },
  };
}
