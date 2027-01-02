import type { Email } from '../api/types';
import { loadDetails, peekDetail } from './email-detail-cache';

export const PREFETCH_DELAY_MS = 500;
export const MAX_PREFETCHED_ROWS = 8;
const PREPARE_GAP_MS = 50;

export interface PrefetchTarget {
  id: string;
  accountId?: string;
}

type PrepareBody = (email: Email, accountId?: string) => void;

export interface MessagePrefetch {
  schedule: (getTargets: () => PrefetchTarget[]) => void;
  cancel: () => void;
}

export function createMessagePrefetch(prepareBody: PrepareBody): MessagePrefetch {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let run = 0;

  const cancel = () => {
    run += 1;
    clearTimeout(timer);
  };

  const prepareNext = (targets: PrefetchTarget[], current: number) => {
    const [target, ...rest] = targets;
    if (!target || current !== run) return;
    const email = peekDetail(target.id, target.accountId);
    if (email) prepareBody(email, target.accountId);
    timer = setTimeout(() => prepareNext(rest, current), PREPARE_GAP_MS);
  };

  const loadTargets = async (targets: PrefetchTarget[], current: number) => {
    const missing = new Map<string | undefined, string[]>();
    for (const { id, accountId } of targets) {
      if (peekDetail(id, accountId)) continue;
      missing.set(accountId, [...(missing.get(accountId) ?? []), id]);
    }
    await Promise.all(Array.from(missing, ([accountId, ids]) => loadDetails(ids, accountId)));
    prepareNext(targets, current);
  };

  return {
    schedule(getTargets) {
      cancel();
      const current = run;
      timer = setTimeout(() => {
        void loadTargets(getTargets().slice(0, MAX_PREFETCHED_ROWS), current);
      }, PREFETCH_DELAY_MS);
    },
    cancel,
  };
}
