import React from 'react';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/types';

export const TRANSITION_FALLBACK_MS = 800;

type Navigation = Pick<NativeStackNavigationProp<RootStackParamList, 'EmailThread'>, 'addListener'>;

/** True once the screen has slid in; always true without a transition. */
export function useTransitionEnded(navigation: Navigation, hasTransition: boolean): boolean {
  const [ended, setEnded] = React.useState(!hasTransition);
  React.useEffect(() => {
    if (ended) return undefined;
    const unsubscribe = navigation.addListener('transitionEnd', (e) => {
      if (!e.data.closing) setEnded(true);
    });
    const timer = setTimeout(() => setEnded(true), TRANSITION_FALLBACK_MS);
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [ended, navigation]);
  return ended;
}
