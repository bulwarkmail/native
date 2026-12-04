import React, { createContext, useCallback, useContext, useMemo } from 'react';
import { Platform, StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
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

export function leadingBesideWindowControls(regular: EdgeInsets, horizontal: EdgeInsets, isPad: boolean): number {
  if (!isPad) return 0;
  return Math.max(0, horizontal.left - regular.left);
}

export function besideInsets(regular: EdgeInsets, pushedDown: EdgeInsets, leading: number, shiftHeaders: boolean) {
  if (!shiftHeaders) return { insets: regular, leading: 0 };
  if (leading > 0) return { insets: regular, leading };
  return { insets: pushedDown, leading: 0 };
}

export function withLeading(style: StyleProp<ViewStyle>, leading: number): StyleProp<ViewStyle> {
  if (leading <= 0) return style;
  const flat = StyleSheet.flatten(style) ?? {};
  const own = flat.paddingLeft ?? flat.paddingHorizontal ?? flat.padding;
  return [style, { paddingLeft: (typeof own === 'number' ? own : 0) + leading }];
}

export function topFromContext(edges: SafeAreaViewProps['edges'], isPad: boolean): Edge[] | null {
  if (!isPad) return null;
  const list = edges ?? ALL_EDGES;
  if (!Array.isArray(list) || !list.includes('top')) return null;
  return list.filter((edge) => edge !== 'top');
}

const CornerContext = createContext<{ regular: EdgeInsets; cleared: EdgeInsets; leading: number } | null>(null);
const LeadingContext = createContext(0);

export function WindowControlsSafeArea({ children }: { children: React.ReactNode }) {
  const regular = useSafeAreaInsets();
  const vertical = useSafeAreaInsets({ cornerAdaptation: 'vertical' });
  const horizontal = useSafeAreaInsets({ cornerAdaptation: 'horizontal' });
  const cleared = useMemo(() => clearOfWindowControls(regular, vertical, IS_PAD), [regular, vertical]);
  const leading = leadingBesideWindowControls(regular, horizontal, IS_PAD);
  const corner = useMemo(() => ({ regular, cleared, leading }), [regular, cleared, leading]);
  return (
    <CornerContext.Provider value={corner}>
      <LeadingContext.Provider value={0}>
        <SafeAreaInsetsContext.Provider value={cleared}>{children}</SafeAreaInsetsContext.Provider>
      </LeadingContext.Provider>
    </CornerContext.Provider>
  );
}

export function BesideWindowControls({ shiftHeaders, children }: { shiftHeaders: boolean; children: React.ReactNode }) {
  const corner = useContext(CornerContext);
  const current = useSafeAreaInsets();
  const beside = corner ? besideInsets(corner.regular, current, corner.leading, shiftHeaders) : { insets: current, leading: 0 };
  return (
    <LeadingContext.Provider value={beside.leading}>
      <SafeAreaInsetsContext.Provider value={beside.insets}>{children}</SafeAreaInsetsContext.Provider>
    </LeadingContext.Provider>
  );
}

export function useHeaderLeading() {
  return useContext(LeadingContext);
}

export function useInsetsBelowWindowControls() {
  const corner = useContext(CornerContext);
  const current = useSafeAreaInsets();
  return corner ? corner.cleared : current;
}

export function useHeaderBesideWindowControls() {
  const leading = useContext(LeadingContext);
  return useCallback((style: StyleProp<ViewStyle>) => withLeading(style, leading), [leading]);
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
