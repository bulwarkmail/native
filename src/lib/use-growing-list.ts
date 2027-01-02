import React from 'react';

/** A portion waits for an idle moment, but no longer than this. */
const IDLE_TIMEOUT_MS = 200;

/**
 * The start of a long list at once and the rest in portions, whenever the app
 * is idle. Building every row of a long list in one go takes seconds on a
 * phone, in which no tap gets through.
 */
export function useGrowingList<T>(items: readonly T[], first: number, step: number): readonly T[] {
  const [count, setCount] = React.useState(first);
  const growing = count < items.length;
  React.useEffect(() => {
    if (!growing) return undefined;
    const handle = requestIdleCallback(() => setCount((n) => n + step), { timeout: IDLE_TIMEOUT_MS });
    return () => cancelIdleCallback(handle);
  }, [growing, count, step]);
  return growing ? items.slice(0, count) : items;
}
