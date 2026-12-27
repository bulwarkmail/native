import React from 'react';

/** A handler that keeps its identity across renders and runs the latest `handler`. */
export function useStableHandler<Args extends unknown[]>(handler: (...args: Args) => void): (...args: Args) => void {
  const latest = React.useRef(handler);
  React.useLayoutEffect(() => { latest.current = handler; });
  return React.useCallback((...args: Args) => latest.current(...args), []);
}
