import { Dimensions } from 'react-native';
import type { NavigationContainerRefWithCurrent } from '@react-navigation/native';

import { contentWidthFor, layoutFor, mailLayoutFor, measuredMailContentWidth } from '../lib/use-layout';
import { useAuthStore } from '../stores/auth-store';
import { useSettingsStore, type ReadingPane } from '../stores/settings-store';
import { setPendingMailMessage, type LinkedMessage } from './pending-mail-message';
import type { RootStackParamList } from './types';

export const ROUTES_HOLDING_INPUT: ReadonlySet<string> = new Set(['Compose', 'ContactForm', 'AddAccount']);

export interface MessageOpening {
  windowSplit: boolean;
  windowSplitSure?: boolean;
  readingPane: ReadingPane;
  settingsHydrated: boolean;
  stack: readonly string[];
  appAccountId?: string | null;
}

export const UNMEASURED_RAIL_SLACK = 48;

export type MailSplitFit = 'fits' | 'maybe' | 'no';

export function mailSplitFit(
  width: number,
  height: number,
  measuredWidth: number | null = measuredMailContentWidth(width, layoutFor(width, height).isSplit),
): MailSplitFit {
  const window = layoutFor(width, height);
  const splits = (contentWidth: number) => mailLayoutFor(window, 'auto', contentWidth).isSplit;
  if (measuredWidth !== null) return splits(measuredWidth) ? 'fits' : 'no';
  const estimate = contentWidthFor(width, window, { left: 0, right: 0 }, true);
  if (!splits(estimate)) return 'no';
  return splits(estimate - UNMEASURED_RAIL_SLACK) ? 'fits' : 'maybe';
}

export function mailCanSplitWindow(width: number, height: number, measuredWidth?: number | null): boolean {
  return mailSplitFit(width, height, measuredWidth) !== 'no';
}

export function opensInMailPane({ windowSplit, windowSplitSure = true, readingPane, settingsHydrated, stack }: MessageOpening): boolean {
  if (!windowSplit) return false;
  if (settingsHydrated && readingPane === 'off') return false;
  if (stack.some((name) => ROUTES_HOLDING_INPUT.has(name))) return false;
  return windowSplitSure || stack.every((name) => name === 'MainTabs');
}

export interface PaneReturn {
  fromPane: boolean;
  before: MailSplitFit;
  now: MailSplitFit;
  readingPane: ReadingPane;
  stack: readonly string[];
  focused: boolean;
  sameAccount: boolean;
}

export function paneFitToRemember({ last, now, focused }: { last: MailSplitFit; now: MailSplitFit; focused: boolean }): MailSplitFit {
  return focused ? now : last;
}

export function returnsToPane({ fromPane, before, now, readingPane, stack, focused, sameAccount }: PaneReturn): boolean {
  if (!fromPane || !focused || !sameAccount || readingPane === 'off') return false;
  if (before === 'fits' || now !== 'fits') return false;
  return stack.length >= 2 && stack[stack.length - 2] === 'MainTabs' && stack[stack.length - 1] === 'EmailThread';
}

type MessageNavigation = Pick<NavigationContainerRefWithCurrent<RootStackParamList>, 'navigate' | 'getRootState'>;

function stackOf(navigation: MessageNavigation): string[] {
  try {
    return navigation.getRootState()?.routes.map((route) => route.name) ?? [];
  } catch {
    return [];
  }
}

function currentOpening(navigation: MessageNavigation): MessageOpening {
  const { width, height } = Dimensions.get('window');
  const { readingPane, hydrated } = useSettingsStore.getState();
  const fit = mailSplitFit(width, height);
  return {
    windowSplit: fit !== 'no',
    windowSplitSure: fit === 'fits',
    readingPane,
    settingsHydrated: hydrated,
    stack: stackOf(navigation),
    appAccountId: useAuthStore.getState().activeAccountId,
  };
}

export function openMessage(
  navigation: MessageNavigation,
  message: LinkedMessage,
  opening: MessageOpening = currentOpening(navigation),
): void {
  if (!opensInMailPane(opening)) {
    navigation.navigate('EmailThread', message);
    return;
  }
  setPendingMailMessage(message, opening.appAccountId ?? null);
  (navigation.navigate as (name: string, params: object, options: { pop: boolean }) => void)(
    'MainTabs',
    { screen: 'Mail' },
    { pop: true },
  );
}
