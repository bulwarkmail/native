import React from 'react';
import { useIsFocused } from '@react-navigation/native';
import type { ViewToken } from 'react-native';
import { useNetworkStore } from '../stores/network-store';
import { createMessagePrefetch, type PrefetchTarget } from './message-prefetch';
import { usePrepareBody } from './use-prepare-body';
import { useStableHandler } from './use-stable-handler';

const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 50 };

export function useMessagePrefetch<T>(getTarget: (row: T) => PrefetchTarget | null, shown = true) {
  const focused = useIsFocused();
  const enabled = useNetworkStore((s) => s.online && s.unmetered) && focused && shown;
  const prepareBody = usePrepareBody();
  const [prefetch] = React.useState(() => createMessagePrefetch(prepareBody));
  const visibleRows = React.useRef<T[]>([]);

  const getTargets = React.useRef<() => PrefetchTarget[]>(() => []);
  getTargets.current = () => visibleRows.current
    .map(getTarget)
    .filter((target): target is PrefetchTarget => target !== null);

  const update = useStableHandler(() => {
    if (enabled) prefetch.schedule(() => getTargets.current());
    else prefetch.cancel();
  });

  React.useEffect(() => {
    update();
    return prefetch.cancel;
  }, [enabled, update, prefetch]);

  const onViewableItemsChanged = React.useCallback(({ viewableItems }: { viewableItems: ViewToken<T>[] }) => {
    visibleRows.current = viewableItems.map((token) => token.item);
    update();
  }, [update]);

  return { onViewableItemsChanged, viewabilityConfig: VIEWABILITY_CONFIG };
}
