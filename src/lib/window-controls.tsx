import React, { createContext, useContext, useMemo } from 'react';
import { Platform, StyleSheet } from 'react-native';
import {
  SafeAreaInsetsContext,
  SafeAreaView as BaseSafeAreaView,
  useSafeAreaInsets,
  type Edge,
  type EdgeInsets,
  type SafeAreaViewProps,
} from 'react-native-safe-area-context';

const IS_PAD = Platform.OS === 'ios' && Platform.isPad;
const ALL_EDGES: readonly Edge[] = ['top', 'right', 'bottom', 'left'];

export function clearOfWindowControls(regular: EdgeInsets, adapted: EdgeInsets, isPad: boolean): EdgeInsets {
  if (!isPad || adapted.top <= regular.top) return regular;
  return { ...regular, top: adapted.top };
}

export function topFromContext(edges: SafeAreaViewProps['edges'], isPad: boolean): Edge[] | null {
  if (!isPad) return null;
  const list = edges ?? ALL_EDGES;
  if (!Array.isArray(list) || !list.includes('top')) return null;
  return list.filter((edge) => edge !== 'top');
}

const RegularInsetsContext = createContext<EdgeInsets | null>(null);

export function WindowControlsSafeArea({ children }: { children: React.ReactNode }) {
  const regular = useSafeAreaInsets();
  const adapted = useSafeAreaInsets({ cornerAdaptation: 'vertical' });
  const cleared = useMemo(() => clearOfWindowControls(regular, adapted, IS_PAD), [regular, adapted]);
  return (
    <RegularInsetsContext.Provider value={regular}>
      <SafeAreaInsetsContext.Provider value={cleared}>{children}</SafeAreaInsetsContext.Provider>
    </RegularInsetsContext.Provider>
  );
}

export function BesideWindowControls({ beside, children }: { beside: boolean; children: React.ReactNode }) {
  const regular = useContext(RegularInsetsContext);
  const current = useSafeAreaInsets();
  return (
    <SafeAreaInsetsContext.Provider value={beside && regular ? regular : current}>{children}</SafeAreaInsetsContext.Provider>
  );
}

export function SafeAreaView({ edges, style, ...props }: SafeAreaViewProps) {
  const top = useSafeAreaInsets().top;
  const otherEdges = topFromContext(edges, IS_PAD);
  if (!otherEdges) return <BaseSafeAreaView edges={edges} style={style} {...props} />;
  const flat = StyleSheet.flatten(style) ?? {};
  const own = flat.paddingTop ?? flat.paddingVertical ?? flat.padding;
  const paddingTop = (typeof own === 'number' ? own : 0) + top;
  return <BaseSafeAreaView edges={otherEdges} style={[style, { paddingTop }]} {...props} />;
}
