import React from 'react';
import { ActivityIndicator, AppState, Linking, Platform, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, initialWindowMetrics, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'react-native';
import {
  DarkTheme, DefaultTheme, NavigationContainer, StackActions, createNavigationContainerRef, useIsFocused,
} from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator, type NativeStackScreenProps } from '@react-navigation/native-stack';
import { Mail, Calendar, Users, Settings, Folder } from './src/components/icons';

import { createStateBaseline, startLiveUpdates, type LiveUpdatesHandle } from './src/api/push-stream';
import { jmapClient } from './src/api/jmap-client';
import { pruneEmailSubmissions } from './src/api/submissions';
import type { StateChange } from './src/api/types';
import { dispatchStateChange } from './src/lib/state-change-bus';
import {
  startCalendarNotificationSync,
  startCalendarReminderTapHandling,
} from './src/lib/calendar-notifications';
import { startLivenessMonitor } from './src/lib/connection-liveness';
import { startDeviceSyncTriggers } from './src/device-sync/app/triggers';
import {
  setPendingCalendarOpen,
  type CalendarReminderTarget,
} from './src/navigation/pending-calendar-open';
import { sweepStaleExportFiles } from './src/lib/email-export';
import { iconOnlyTabBarStyle, tabBarBadgeMetrics } from './src/lib/tab-bar-badge';
import { useFilterStore } from './src/stores/filter-store';
import { useVacationStore } from './src/stores/vacation-store';
import {
  addMessageListener,
  addNotificationTapListener,
  addTokenRefreshListener,
  getStoredRelayBaseUrl,
  renewOtherPushAccounts,
  resyncPushNotifications,
  teardownPushNotificationsForAccount,
  type NotificationTapPayload,
} from './src/lib/push-notifications';
import {
  beginNotificationOpen,
  consumeInitialNotificationTap,
  isNotificationOpenActive,
  waitForNotificationOpen,
} from './src/lib/notification-launch';
import { prefetchNotificationMessage, savedCopyShown } from './src/lib/notification-open';
import { addUnifiedPushEndpointListener } from './src/lib/unified-push';

// Pause between a mute change and the push-filter update it sends (#78).
const MUTES_RESYNC_DELAY_MS = 1_000;
import type { MainTabsParamList, RootStackParamList } from './src/navigation/types';
import EmailThreadScreen from './src/screens/EmailThreadScreen';
import LoginScreen from './src/screens/LoginScreen';
import MailTab from './src/screens/MailTab';
import ContactDetailScreen from './src/screens/ContactDetailScreen';
import GroupDetailScreen from './src/screens/GroupDetailScreen';
import SettingsScreen from './src/screens/SettingsScreen';
// Screens that aren't on the way to the inbox load on first visit
// (getComponent below), so their modules stay out of the startup work.
import { useAccountStore } from './src/stores/account-store';
import { useAuthStore } from './src/stores/auth-store';
import { useCalendarStore } from './src/stores/calendar-store';
import { useContactsStore } from './src/stores/contacts-store';
import { useEmailStore } from './src/stores/email-store';
import { loadDetail } from './src/lib/email-detail-cache';
import { useHasCalendar, useHasContacts, useHasFiles } from './src/lib/capabilities';
import { useSettingsStore } from './src/stores/settings-store';
import { startPolicySync, usePolicyFeature } from './src/stores/policy-store';
import { resolveVisibleTabs } from './src/lib/visible-tabs';
import { resolveStartTab } from './src/lib/start-tab';
import { loadStartSettings, useStartSettingsLoaded } from './src/lib/start-ready';
import { setPendingCalendarDate } from './src/navigation/pending-calendar-date';
import { startScreenPrivacySync } from './src/lib/screen-privacy';
import { useLocaleStore } from './src/stores/locale-store';
import { useLayout } from './src/lib/use-layout';
import { BesideWindowControls, WindowControlsSafeArea } from './src/lib/window-controls';
import { toast } from './src/stores/toast-store';
import { useNetworkStore } from './src/stores/network-store';
import { useUpdatesStore } from './src/stores/updates-store';
import { DrawerBackground, Drawers } from './src/components/Drawers';
import { closeDrawer } from './src/stores/drawer-store';
import { UpdateBanner } from './src/components/UpdateBanner';
import { PushOnboardingPrompt } from './src/components/PushOnboardingPrompt';
import { ToastHost } from './src/components/ToastHost';
import { UndoSnackbar } from './src/components/UndoSnackbar';
import { AppIconBadge } from './src/components/AppIconBadge';
import { getEmails } from './src/api/email';
import { signOutWidgets, startWidgetSync } from './src/widgets/sync';
import { startSettingsSync } from './src/stores/settings-sync-store';
import { startOwnTagsSync } from './src/stores/own-tags-sync';
import { draftContextFromEmail } from './src/lib/draft-context';
import {
  acceptSignInLink,
  createGuardedNavRefBinder,
  enterLinkAccount,
  handleDeepLink,
  parseDeepLink,
  routeParkedSignInLink,
  shareToDeepLink,
  waitForNavigationReady,
  type AccountSwitchResult,
  type DeepLink,
} from './src/navigation/linking';
import { usePendingSignInLinkStore } from './src/navigation/pending-sign-in-link';
import { openMessage } from './src/navigation/open-message';
import { MAX_ACCOUNTS } from './src/lib/account-utils';
import { addShareListener, getInitialShare, shareAttachments } from './src/lib/share-intent';
import { OfflineCacheBanner } from './src/components/OfflineCacheBanner';
import { SessionTimeoutGuard } from './src/components/SessionTimeoutGuard';
import { AppLockGate } from './src/components/AppLockGate';
import { useOfflineCacheStore } from './src/stores/offline-cache-store';
import { useOutboxStore } from './src/stores/outbox-store';
import { runOfflineSync } from './src/lib/offline-sync';
import { watchSessionRecovery } from './src/lib/session-recovery';
import { spacing, typography, type ThemePalette } from './src/theme/tokens';
import { perfEndAfterPaint, perfMarksEnabled, perfStart } from './src/lib/perf-marks';
import { useColors } from './src/theme/colors';

const Stack = createNativeStackNavigator<RootStackParamList>();
const Tab = createBottomTabNavigator<MainTabsParamList>();
const navigationRef = createNavigationContainerRef<RootStackParamList>();

// The launch URL is read once per process: Android hands the same intent back
// on every getInitialURL(), and a sign-in link must not run twice.
let initialSignInLinkRead = false;
let initialDeepLinkHandled = false;
let initialShareHandled = false;

// Move to the account a notification, reminder or link names. An account
// that was signed out meanwhile has nothing safe to open.
async function switchToAccount(accountId: string): Promise<AccountSwitchResult> {
  const auth = useAuthStore.getState();
  if (auth.activeAccountId === accountId) return true;
  if (!useAccountStore.getState().getAccountById(accountId)) return false;
  await auth.switchAccount(accountId);
  return useAuthStore.getState().activeAccountId === accountId ? 'switched' : false;
}

async function switchToNotificationAccount(accountId: string): Promise<AccountSwitchResult> {
  const auth = useAuthStore.getState();
  if (auth.activeAccountId === accountId) return true;
  if (!useAccountStore.getState().getAccountById(accountId)) return false;
  await auth.switchAccount(accountId, { preferCache: true, deferSync: true });
  return useAuthStore.getState().activeAccountId === accountId ? 'switched' : false;
}

async function navigateToNotificationTap(payload: NotificationTapPayload): Promise<void> {
  const finishOpen = isNotificationOpenActive() ? null : beginNotificationOpen();
  try {
    if (!(await waitForNavigationReady(navigationRef))) {
      finishOpen?.();
      return;
    }

    // The notification carries the account it was generated for. If the user
    // has since switched to a different account (or had a different one active
    // when the notification arrived), opening EmailThread under the active
    // account would fetch the email from the wrong server and fail. After a
    // switch the stack starts over on that account's inbox, so Back from the
    // message lands there instead of on the old account's screens.
    if (!(await enterLinkAccount(navigationRef, payload.accountId, switchToNotificationAccount))) {
      finishOpen?.();
      return;
    }

    const jmapAccountId = prefetchNotificationMessage(payload);
    await savedCopyShown(payload, jmapAccountId);
    openMessage(navigationRef, {
      emailId: payload.emailId,
      threadId: payload.threadId,
      emailIds: [payload.emailId],
      subject: payload.subject,
      jmapAccountId,
      ...(payload.action === 'reply' ? { action: 'reply' as const } : {}),
    });
  } catch (err) {
    finishOpen?.();
    throw err;
  }
}

// A tapped calendar reminder opens its event (or task) in the Calendar tab,
// under the account it was scheduled for. The target is parked for
// CalendarScreen, which also picks it up when it mounts after a cold start.
async function openCalendarReminder(target: CalendarReminderTarget): Promise<void> {
  if (!(await enterLinkAccount(navigationRef, target.appAccountId, switchToAccount))) return;
  setPendingCalendarOpen(target);
  // On a cold start the navigator mounts right after the auth gate flips.
  for (let attempt = 0; attempt < 50 && !navigationRef.isReady(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (navigationRef.isReady()) {
    navigationRef.navigate('MainTabs', { screen: 'Calendar' } as never);
  }
}

// External shares seed their own editor, even when another draft is open.
function openCompose(params: NonNullable<RootStackParamList['Compose']>) {
  navigationRef.dispatch(StackActions.push('Compose', params));
}

// Deep links (bulwarkmobile://, webmail https permalinks, mailto:) and
// Android share-sheet payloads all end up here once the navigator is ready.
async function openDeepLink(link: DeepLink): Promise<void> {
  const ready = await waitForNavigationReady(navigationRef);
  if (!ready) return;
  const opened = await handleDeepLink(link, {
    navigation: navigationRef,
    openCompose,
    resolveThreadId: async (emailId, jmapAccountId) => {
      try {
        const [email] = await getEmails([emailId], jmapAccountId);
        return email?.threadId ?? null;
      } catch {
        return null;
      }
    },
    openDraft: async (emailId, jmapAccountId) => {
      try {
        // Cache first, so a draft read before still opens offline.
        const draft = draftContextFromEmail(await loadDetail(emailId, jmapAccountId), jmapAccountId);
        if (!navigationRef.isReady()) return false;
        openCompose({ draft });
        return true;
      } catch {
        return false;
      }
    },
    switchAccount: switchToAccount,
    openMessage: (params) => openMessage(navigationRef, params),
    activeAccount: () => useAuthStore.getState().activeAccountId,
  });
  // A widget or a link elsewhere brought the app up for this; say it failed
  // rather than leave the user wondering why the app just opened.
  if (!opened) toast.error(useLocaleStore.getState().t('deep_link.open_failed', "Couldn't open this"));
}

// Toasts and the undo bar show on whichever stack screen is up, so a failure
// that lands after leaving the screen it came from (a viewer action finishing
// on the Unified Inbox or a contact) is still seen, and a reply held by the
// undo-send delay can be undone from the viewer it was sent from. Every
// screen carries the hosts, and only the focused one renders them, so
// neither ever shows twice (the screen below the top one is kept live).
// The composer gets no undo bar: its Undo would hand the open composer
// another draft. A held send's bar shows on the screen below once it closes.
function FocusedHosts({ undo }: { undo: boolean }) {
  if (!useIsFocused()) return null;
  return (
    <>
      {undo && <UndoSnackbar />}
      <ToastHost />
    </>
  );
}

const HEADERS_BESIDE_WINDOW_CONTROLS = new Set(['EmailThread', 'EmailSource', 'ContactDetail', 'GroupDetail', 'Scheduled']);

function withHosts({ route, children }: { route: { name: string }; children: React.ReactElement }) {
  return (
    <>
      {HEADERS_BESIDE_WINDOW_CONTROLS.has(route.name)
        ? <BesideWindowControls shiftHeaders>{children}</BesideWindowControls>
        : children}
      <FocusedHosts undo={route.name !== 'Compose'} />
    </>
  );
}

function LoadingScreen({ message }: { message: string }) {
  const c = useColors();
  return (
    <View style={[styles.loadingContainer, { backgroundColor: c.background }]}>
      <ActivityIndicator color={c.primary} />
      <Text style={[styles.loadingText, { color: c.textSecondary }]}>{message}</Text>
    </View>
  );
}

// Track cold-start deep links, notification taps, and shares so Open at start
// never pulls the user away from what they tapped to open the app.
let externalLaunchClaimed = false;
let initialLaunchSettled = false;
const launchSettledListeners = new Set<() => void>();
let pendingLaunchChecks = 0;

function beginLaunchCheck() {
  pendingLaunchChecks += 1;
}

function claimExternalLaunch() {
  externalLaunchClaimed = true;
}

function finishLaunchCheck() {
  pendingLaunchChecks = Math.max(0, pendingLaunchChecks - 1);
  if (pendingLaunchChecks === 0 && !initialLaunchSettled) {
    initialLaunchSettled = true;
    for (const listener of launchSettledListeners) listener();
    launchSettledListeners.clear();
  }
}

function whenInitialLaunchSettled(cb: () => void): () => void {
  if (initialLaunchSettled) {
    cb();
    return () => undefined;
  }
  launchSettledListeners.add(cb);
  return () => {
    launchSettledListeners.delete(cb);
  };
}

function MainTabsNavigator({ navigation }: NativeStackScreenProps<RootStackParamList, 'MainTabs'>) {
  const c = useColors();
  const { fontScale } = useWindowDimensions();
  const tabLabelKey = Math.round(fontScale * 100);
  // Select the count, not the list: every mailbox fetch sets a new array, and
  // re-rendering here re-renders the mail list with it.
  const inboxUnreadCount = useEmailStore(
    (state) => state.mailboxes.find((mailbox) => !mailbox.isShared && mailbox.role === 'inbox')?.unreadEmails ?? 0,
  );
  const logout = useAuthStore((state) => state.logout);
  const hasCalendar = useHasCalendar();
  const hasContacts = useHasContacts();
  const hasFiles = useHasFiles();
  const disabledTabStyle = { opacity: 0.4 } as const;
  // The organisation policy can turn a whole area off (webmail feature
  // gates); users can also hide Calendar, Contacts, or Files on this device.
  const calendarAllowed = usePolicyFeature('calendarEnabled');
  const contactsAllowed = usePolicyFeature('contactsEnabled');
  const filesAllowed = usePolicyFeature('filesEnabled');
  const showCalendarTab = useSettingsStore((state) => state.showCalendarTab);
  const showContactsTab = useSettingsStore((state) => state.showContactsTab);
  const showFilesTab = useSettingsStore((state) => state.showFilesTab);
  const openAtStart = useSettingsStore((state) => state.openAtStart);
  const enableCalendarTasks = useSettingsStore((state) => state.enableCalendarTasks);
  const settingsHydrated = useSettingsStore((state) => state.hydrated);
  const visibleTabs = resolveVisibleTabs({
    policy: { calendar: calendarAllowed, contacts: contactsAllowed, files: filesAllowed },
    prefs: { calendar: showCalendarTab, contacts: showContactsTab, files: showFilesTab },
  });
  const startTabTarget = resolveStartTab(openAtStart, {
    calendarVisible: visibleTabs.calendar,
    contactsVisible: visibleTabs.contacts,
    hasCalendar,
    hasContacts,
    enableCalendarTasks,
  });
  // Always Mail first: whether a link or a notification opened the app is not
  // known yet, and Open at start must not take over from those (below).
  const initialRouteRef = React.useRef('Mail' as const);
  const [activeTab, setActiveTab] = React.useState<string>(initialRouteRef.current);
  const appliedStartTabRef = React.useRef(false);
  React.useEffect(() => {
    if (!settingsHydrated || appliedStartTabRef.current) return undefined;
    return whenInitialLaunchSettled(() => {
      if (appliedStartTabRef.current) return;
      appliedStartTabRef.current = true;
      if (externalLaunchClaimed || usePendingSignInLinkStore.getState().pending !== null) return;
      if (openAtStart === 'mail') return;
      if (startTabTarget.openTasks) setPendingCalendarDate({ view: 'tasks' });
      if (startTabTarget.tab !== 'Mail' && navigationRef.isReady()) {
        navigationRef.navigate('MainTabs', { screen: startTabTarget.tab } as never);
      }
    });
  }, [settingsHydrated, openAtStart, startTabTarget.tab, startTabTarget.openTasks]);
  const hiddenTab = { tabBarItemStyle: { display: 'none' as const }, tabBarButton: () => null };
  const t = useLocaleStore((state) => state.t);
  // The webmail's navigation names; a tab the server lacks says so.
  const tabLabels = {
    mail: t('sidebar.mail', 'Mail'),
    calendar: t('sidebar.calendar', 'Calendar'),
    contacts: t('sidebar.contacts', 'Contacts'),
    files: t('sidebar.files', 'Files'),
    settings: t('sidebar.settings', 'Settings'),
  };
  const unavailable = (name: string) => t('sidebar.tab_unavailable', '{name} (unavailable)', { name });
  // Side by side layouts move the tabs into a rail on the left, like the
  // webmail's navigation rail.
  const { isSplit } = useLayout();
  // Appearance > Show Toolbar Labels covers the tab names too (#128). With
  // it off a tab is its icon, centred in the room the name leaves.
  const showTabLabels = useSettingsStore((state) => state.showToolbarLabels);
  const tabItemStyle = showTabLabels ? undefined : ({ justifyContent: 'center' } as const);
  // Android has TalkBack read a tab's own text, which an icon-only tab
  // lacks; iOS is given "Mail, tab, 1 of 5" by the navigator either way.
  const iconOnlyTabName = (name: string) =>
    (Platform.OS === 'android' && !showTabLabels ? { tabBarAccessibilityLabel: name } : null);
  // A bottom tab bar keeps the screens clear of the gesture bar or taskbar;
  // with the tabs in a side rail the whole tab area has to.
  const bottomInset = useSafeAreaInsets().bottom;
  const besideRail = React.useCallback(
    ({ children }: { children: React.ReactElement }) => <BesideWindowControls shiftHeaders={!isSplit}>{children}</BesideWindowControls>,
    [isSplit],
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.background, paddingBottom: isSplit ? bottomInset : 0 }}>
      <DrawerBackground>
      <UpdateBanner />
      <OfflineCacheBanner />
      <PushOnboardingPrompt active={activeTab === 'Mail'} />
      <AppIconBadge />
      <SessionTimeoutGuard />
    <Tab.Navigator
      initialRouteName={initialRouteRef.current}
      screenLayout={besideRail}
      screenListeners={({ route }) => ({
        ...(perfMarksEnabled() ? { tabPress: () => perfStart('tab-switch') } : null),
        focus: () => {
          setActiveTab(route.name);
          closeDrawer();
          if (perfMarksEnabled()) perfEndAfterPaint('tab-switch', { to: route.name });
        },
      })}
      screenOptions={{
        headerShown: false,
        // Tabs out of view stop re-rendering until they are shown again.
        freezeOnBlur: true,
        tabBarPosition: isSplit ? 'left' : 'bottom',
        tabBarVariant: isSplit ? 'material' : 'uikit',
        tabBarShowLabel: showTabLabels,
        tabBarItemStyle: tabItemStyle,
        // A narrow rail (icon over label), not a wide sidebar with labels
        // beside the icons.
        ...(isSplit ? { tabBarLabelPosition: 'below-icon' as const } : null),
        tabBarActiveTintColor: c.navActive,
        tabBarInactiveTintColor: c.navInactive,
        tabBarStyle: isSplit ? {
          backgroundColor: c.secondary,
          borderRightColor: c.border,
          borderRightWidth: 1,
          elevation: 0,
          shadowOpacity: 0,
          shadowColor: 'transparent',
        } : {
          backgroundColor: c.background,
          borderTopColor: c.border,
          borderTopWidth: 1,
          elevation: 0,
          shadowOpacity: 0,
          shadowColor: 'transparent',
          ...(fontScale > 1.15 ? { height: 54 + bottomInset } : null),
          ...(showTabLabels ? null : iconOnlyTabBarStyle(Platform.OS, bottomInset)),
        },
        tabBarLabelStyle: {
          fontSize: 10,
          fontWeight: '500',
        },
        tabBarLabel: ({ color, children, position }) => (
          <Text
            key={tabLabelKey}
            numberOfLines={1}
            maxFontSizeMultiplier={1.35}
            style={
              position === 'beside-icon'
                ? {
                    fontSize: 12,
                    fontWeight: '500',
                    color,
                    marginStart: 6,
                  }
                : {
                    fontSize: 10,
                    fontWeight: '500',
                    color,
                    textAlign: 'center',
                    width: '100%',
                  }
            }
          >
            {children}
          </Text>
        ),
      }}
    >
      <Tab.Screen
        name="Mail"
        options={{
          title: tabLabels.mail,
          tabBarButtonTestID: 'tab-mail',
          // TalkBack read the unread count with the name; keep it.
          ...iconOnlyTabName(inboxUnreadCount > 0 ? `${inboxUnreadCount > 99 ? '99+' : inboxUnreadCount}, ${tabLabels.mail}` : tabLabels.mail),
          tabBarIcon: ({ color, focused }) => (
            <TabIcon Icon={Mail} color={color} focused={focused} showIndicator={!isSplit} indicatorColor={c.navActive} />
          ),
          tabBarAllowFontScaling: false,
          tabBarBadge: inboxUnreadCount > 0 ? (inboxUnreadCount > 99 ? '99+' : inboxUnreadCount) : undefined,
          tabBarBadgeStyle: {
            backgroundColor: c.navBadge,
            color: c.errorForeground,
            fontWeight: '700',
            ...tabBarBadgeMetrics(fontScale),
          },
        }}
      >
        {() => <MailTab navigation={navigation} />}
      </Tab.Screen>
      <Tab.Screen
        name="Calendar"
        getComponent={() => require('./src/screens/CalendarScreen').default}
        options={{
          title: tabLabels.calendar,
          tabBarButtonTestID: 'tab-calendar',
          tabBarIcon: ({ color, focused }) => (
            <TabIcon Icon={Calendar} color={color} focused={focused} showIndicator={!isSplit} indicatorColor={c.navActive} />
          ),
          tabBarItemStyle: hasCalendar ? tabItemStyle : [tabItemStyle, disabledTabStyle],
          tabBarAccessibilityLabel: hasCalendar ? tabLabels.calendar : unavailable(tabLabels.calendar),
          ...(visibleTabs.calendar ? null : hiddenTab),
        }}
        listeners={{
          tabPress: (e) => {
            if (!hasCalendar || !visibleTabs.calendar) e.preventDefault();
          },
        }}
      />
      <Tab.Screen
        name="Contacts"
        getComponent={() => require('./src/screens/ContactsTab').default}
        options={{
          title: tabLabels.contacts,
          tabBarButtonTestID: 'tab-contacts',
          tabBarIcon: ({ color, focused }) => (
            <TabIcon Icon={Users} color={color} focused={focused} showIndicator={!isSplit} indicatorColor={c.navActive} />
          ),
          tabBarItemStyle: hasContacts ? tabItemStyle : [tabItemStyle, disabledTabStyle],
          tabBarAccessibilityLabel: hasContacts ? tabLabels.contacts : unavailable(tabLabels.contacts),
          ...(visibleTabs.contacts ? null : hiddenTab),
        }}
        listeners={{
          tabPress: (e) => {
            if (!hasContacts || !visibleTabs.contacts) e.preventDefault();
          },
        }}
      />
      <Tab.Screen
        name="Files"
        getComponent={() => require('./src/screens/FilesScreen').default}
        options={{
          title: tabLabels.files,
          tabBarButtonTestID: 'tab-files',
          tabBarIcon: ({ color, focused }) => (
            <TabIcon Icon={Folder} color={color} focused={focused} showIndicator={!isSplit} indicatorColor={c.navActive} />
          ),
          tabBarItemStyle: hasFiles ? tabItemStyle : [tabItemStyle, disabledTabStyle],
          tabBarAccessibilityLabel: hasFiles ? tabLabels.files : unavailable(tabLabels.files),
          ...(visibleTabs.files ? null : hiddenTab),
        }}
        listeners={{
          tabPress: (e) => {
            if (!hasFiles || !visibleTabs.files) e.preventDefault();
          },
        }}
      />
      <Tab.Screen
        name="Settings"
        options={{
          title: tabLabels.settings,
          tabBarButtonTestID: 'tab-settings',
          ...iconOnlyTabName(tabLabels.settings),
          tabBarIcon: ({ color, focused }) => (
            <TabIcon Icon={Settings} color={color} focused={focused} showIndicator={!isSplit} indicatorColor={c.navActive} />
          ),
        }}
      >
        {() => <SettingsScreen onLogout={logout} />}
      </Tab.Screen>
    </Tab.Navigator>
      </DrawerBackground>
      <Drawers />
    </View>
  );
}

function TabIcon({
  Icon, color, focused, showIndicator, indicatorColor,
}: {
  Icon: React.ComponentType<{ size?: number; color?: string }>;
  color: string;
  focused: boolean;
  showIndicator: boolean;
  indicatorColor: string;
}) {
  return (
    <View style={{ width: 24, height: 22, alignItems: 'center', justifyContent: 'center' }}>
      <Icon size={20} color={color} />
      {focused && showIndicator && (
        <View
          style={{
            position: 'absolute',
            bottom: -4,
            width: 16,
            height: 2,
            borderRadius: 1,
            backgroundColor: indicatorColor,
          }}
        />
      )}
    </View>
  );
}

// Before the first render, so the wait for them (useStartSettingsLoaded) is short.
loadStartSettings();

export default function App() {
  const startSettingsLoaded = useStartSettingsLoaded();
  const bindNavigationRef = React.useMemo(() => createGuardedNavRefBinder(navigationRef), []);
  const hasRestoredSession = useAuthStore((state) => state.hasRestoredSession);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const client = useAuthStore((state) => state.client);
  const restoreSession = useAuthStore((state) => state.restoreSession);
  const t = useLocaleStore((state) => state.t);

  // Resolve the user's theme preference to a concrete light/dark style for the
  // system status bar. The rest of the app's colors are still hard-coded dark
  // until the StyleSheet migration to a theme-aware `useColors` hook lands.
  const themePref = useSettingsStore((state) => state.theme);
  const systemScheme = useColorScheme();
  const resolvedScheme: 'light' | 'dark' =
    themePref === 'system' ? (systemScheme === 'light' ? 'light' : 'dark') : themePref;
  const statusBarStyle: 'light' | 'dark' = resolvedScheme === 'light' ? 'dark' : 'light';
  // React Navigation's default theme is light: without this its containers
  // paint white behind and between screens, even in dark mode.
  const background = useColors().background;
  const navigationTheme = React.useMemo(() => {
    const base = resolvedScheme === 'light' ? DefaultTheme : DarkTheme;
    return { ...base, colors: { ...base.colors, background, card: background } };
  }, [resolvedScheme, background]);
  // Persisted active account is the signal that the user was already signed
  // in on the previous launch. When present we render the main UI with the
  // cached mail list instead of the "Restoring session" spinner; the real
  // JMAP session comes up in the background.
  const hasPersistedAccount = useAccountStore((state) => state.activeAccountId != null);
  const { isSplit } = useLayout();

  React.useEffect(() => {
    if (!hasRestoredSession) {
      void restoreSession();
    }
  }, [hasRestoredSession, restoreSession]);

  React.useEffect(() => {
    // Calendar reminders are kept scheduled from launch, not only once the
    // Calendar tab has been opened.
    startCalendarNotificationSync();
    // Device sync (Android, #34): live changes, the app's own edits and the
    // foreground ask Android to sync; accounts are checked against Android's.
    startDeviceSyncTriggers();
    // The organisation policy of the active account's webmail: the cached
    // one at once, a fresh one on start and on every account switch.
    const stopPolicySync = startPolicySync();
    // Settings > Security > Block screenshots.
    const stopScreenPrivacy = startScreenPrivacySync();
    const stopNetwork = useNetworkStore.getState().init();
    return () => {
      stopPolicySync();
      stopScreenPrivacy();
      stopNetwork?.();
    };
  }, []);

  // Home-screen widgets follow the signed-in data; once the last account is
  // gone they are wiped so no mail stays visible on the launcher.
  React.useEffect(() => {
    if (isAuthenticated) return startWidgetSync();
    if (hasRestoredSession) void signOutWidgets();
    return undefined;
  }, [isAuthenticated, hasRestoredSession]);

  // Settings sync (#117): the settings live in an account's mailbox, so
  // there is something to sync with only while one is signed in.
  React.useEffect(() => {
    if (isAuthenticated) return startSettingsSync();
    return undefined;
  }, [isAuthenticated]);

  // Own tags (#2716): kept in each signed-in account's Inbox metadata.
  React.useEffect(() => {
    if (isAuthenticated) return startOwnTagsSync();
    return undefined;
  }, [isAuthenticated]);

  // Signed in without a live JMAP session (no network at start, a session
  // discovery the server refused): try again when the network comes back
  // and when the app comes to the foreground, so the user lands back on
  // live data without a relaunch (#172).
  React.useEffect(() => {
    if (!isAuthenticated) return;
    return watchSessionRecovery();
  }, [isAuthenticated]);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      const store = useUpdatesStore.getState();
      await store.hydrate();
      if (cancelled) return;
      if (useUpdatesStore.getState().autoCheck) {
        await useUpdatesStore.getState().checkNow();
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Offline mail cache: hydrate the cache index on launch, and kick off a
  // background sync once we have a live JMAP session and the user has the
  // feature enabled. Re-runs whenever the user changes the days window.
  const offlineCacheEnabled = useSettingsStore((s) => s.offlineCacheEnabled);
  const offlineCacheDays = useSettingsStore((s) => s.offlineCacheDays);
  const offlineCacheMaxMB = useSettingsStore((s) => s.offlineCacheMaxMB);
  const haveLiveSession = useAuthStore((s) => s.session != null);
  // The account with a live session: a switch keeps a session up throughout,
  // and the account switched to needs a sync of its own.
  const liveAccountId = useAuthStore((s) => (s.session != null ? s.activeAccountId : null));
  React.useEffect(() => {
    void useOfflineCacheStore.getState().hydrate();
    // Attachments shared out of the app linger in the cache dir; drop the
    // ones older than a day so a granted content URI can't read them forever.
    void sweepStaleExportFiles();
  }, []);
  React.useEffect(() => {
    if (!offlineCacheEnabled || !liveAccountId) return;
    // Slight delay so cold start doesn't compete with the inbox load.
    const t = setTimeout(() => {
      void runOfflineSync({ days: offlineCacheDays, maxMB: offlineCacheMaxMB });
    }, 2000);
    return () => clearTimeout(t);
  }, [offlineCacheEnabled, offlineCacheDays, offlineCacheMaxMB, liveAccountId]);

  // Drain the offline action queue (outbox) as soon as we have a live session,
  // and again whenever the network comes back. The flush itself no-ops when
  // there's nothing queued or the client isn't ready.
  React.useEffect(() => {
    if (!haveLiveSession) return;
    void useOutboxStore.getState().flush();
    return useNetworkStore.subscribe((state, prev) => {
      if (state.online && !prev.online) void useOutboxStore.getState().flush();
    });
  }, [haveLiveSession]);

  // Foreground FCM messages: the Kotlin service skips the headless task while
  // the app is visible, so feed the relay's StateChange straight into the
  // stores. SSE normally beats it, but this covers the window where the SSE
  // socket is down and the poll fallback has not fired yet.
  React.useEffect(() => {
    const unsubscribe = addMessageListener((payload) => {
      const raw = payload?.data?.changed;
      if (!raw) return;
      try {
        const changed = JSON.parse(raw) as Record<string, Record<string, string>>;
        if (!changed || typeof changed !== 'object') return;
        void useEmailStore.getState().handleStateChange({ '@type': 'StateChange', changed });
      } catch {
        // malformed payload - ignore
      }
    });
    return unsubscribe;
  }, []);

  // When the user taps a notification the app lands here with an email id
  // either stashed on the cold-start intent or delivered as a live event.
  // Wait until auth is restored so the navigation target has credentials to
  // load the thread.
  React.useEffect(() => {
    if (!isAuthenticated) return;

    let cancelled = false;
    beginLaunchCheck();
    void (async () => {
      try {
        const initial = await consumeInitialNotificationTap();
        if (cancelled || !initial) return;
        claimExternalLaunch();
        await navigateToNotificationTap(initial);
      } finally {
        finishLaunchCheck();
      }
    })();

    const unsubscribe = addNotificationTapListener((payload) => {
      void navigateToNotificationTap(payload);
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [isAuthenticated]);

  // Calendar reminders are local expo notifications; their taps come through
  // expo-notifications, not the native tap store used for mail push above.
  React.useEffect(() => {
    if (!isAuthenticated) return;
    return startCalendarReminderTapHandling((target) => {
      claimExternalLaunch();
      void openCalendarReminder(target);
    });
  }, [isAuthenticated]);

  // Deep links and share-sheet payloads. The cold-start URL / share is read
  // once auth is restored so the target screen has credentials.
  React.useEffect(() => {
    if (!isAuthenticated) return;
    let cancelled = false;
    const open = (link: DeepLink | null) => {
      if (!link || cancelled) return;
      void openDeepLink(link);
    };
    const openShared = (share: Parameters<typeof shareToDeepLink>[0]) => {
      const link = shareToDeepLink(share);
      if (link.kind === 'compose' && share.uris?.length) {
        void waitForNavigationReady(navigationRef).then((ready) => {
          if (!ready || cancelled) return;
          openCompose({
            prefillTo: link.to,
            prefillSubject: link.subject,
            prefillBody: link.body,
            prefillAttachments: shareAttachments(share),
          });
        });
        return;
      }
      open(link);
    };
    if (!initialDeepLinkHandled) {
      initialDeepLinkHandled = true;
      beginLaunchCheck();
      void Linking.getInitialURL()
        .then((url) => {
          const link = url ? parseDeepLink(url) : null;
          if (link) {
            claimExternalLaunch();
            open(link);
          }
        })
        .finally(finishLaunchCheck);
    }
    if (!initialShareHandled) {
      initialShareHandled = true;
      beginLaunchCheck();
      void getInitialShare()
        .then((share) => {
          if (!share) return;
          claimExternalLaunch();
          openShared(share);
        })
        .finally(finishLaunchCheck);
    }
    const urlSub = Linking.addEventListener('url', ({ url }) => open(parseDeepLink(url)));
    const shareSub = addShareListener((share) => openShared(share));
    return () => {
      cancelled = true;
      urlSub.remove();
      shareSub();
    };
  }, [isAuthenticated]);

  // Sign-in links (`bulwarkmail://pair?…` from the webmail's Link Mobile App,
  // `bulwarkmail://connect?…`) work signed out too, so unlike the links above
  // they are listened for from launch. They are parked for the login screen
  // (the signed-out one takes them as it mounts), marked as coming from
  // outside the app: any page or app can fire one, so the login screen asks
  // before it redeems or opens anything.
  React.useEffect(() => {
    if (!initialSignInLinkRead) {
      initialSignInLinkRead = true;
      void Linking.getInitialURL().then((url) => { acceptSignInLink(url); }).catch(() => undefined);
    }
    const subscription = Linking.addEventListener('url', ({ url }) => { acceptSignInLink(url); });
    return () => subscription.remove();
  }, []);

  // Signed in, a sign-in link adds an account: open Add account, whose login
  // screen takes the parked link (or says why a refused one won't be used).
  // On a cold start the navigator mounts right after the auth gate flips, so
  // wait for it like a reminder tap does.
  const signInLinkPending = usePendingSignInLinkStore((s) => s.pending !== null || s.refusal !== null);
  const addAccountForLink = isAuthenticated && signInLinkPending;
  React.useEffect(() => {
    if (!addAccountForLink) return;
    let cancelled = false;
    void (async () => {
      for (let attempt = 0; attempt < 50 && !navigationRef.isReady(); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (cancelled) return;
      }
      if (cancelled || !navigationRef.isReady()) return;
      const route = routeParkedSignInLink(useAccountStore.getState().accounts.length);
      if (route === 'account-limit') {
        // Said like the Add account buttons say it, instead of opening a
        // screen whose sign-in can only fail.
        const t = useLocaleStore.getState().t;
        toast.error(
          t('settings.account.accounts.limit', 'Maximum of {count} accounts reached.', { count: MAX_ACCOUNTS }),
          t('login.mobile.err_account_limit_detail', 'Remove an account in Settings to add another one.'),
        );
        return;
      }
      if (route === 'add-account') navigationRef.navigate('AddAccount');
    })();
    return () => { cancelled = true; };
  }, [addAccountForLink]);

  // The server refused the stored sign-in of an account (auth store
  // keepForSignIn): open the sign-in to it, filled in, over what is cached.
  const reauthTarget = useAuthStore((s) => s.reauth);
  React.useEffect(() => {
    if (!isAuthenticated || !reauthTarget) return;
    let cancelled = false;
    void (async () => {
      for (let attempt = 0; attempt < 50 && !navigationRef.isReady(); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (cancelled) return;
      }
      if (cancelled || !navigationRef.isReady()) return;
      if (navigationRef.getCurrentRoute()?.name === 'AddAccount') return;
      navigationRef.navigate('AddAccount');
    })();
    return () => { cancelled = true; };
  }, [isAuthenticated, reauthTarget]);

  // Re-register the device with the configured relay once authenticated,
  // and whenever the FCM token rotates. Honours the user's notification
  // preference - flipping it off tears down THIS account's subscription so
  // notifications stop arriving for it. Other logged-in accounts keep their
  // setups intact. An account the user turned push off for on this device
  // stays off (see resyncPushNotifications).
  const emailNotificationsEnabled = useSettingsStore(
    (s) => s.emailNotificationsEnabled,
  );
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  React.useEffect(() => {
    // The setup asks the server through the client: it waits for the
    // session, and runs again once one comes up (an account added or
    // switched to, a cold start that began offline).
    if (!isAuthenticated || !client || !haveLiveSession) return;

    let cancelled = false;
    const doSetup = async () => {
      await waitForNotificationOpen();
      if (cancelled) return;
      if (!emailNotificationsEnabled) {
        if (activeAccountId) {
          await teardownPushNotificationsForAccount(activeAccountId).catch(
            () => undefined,
          );
        }
        return;
      }
      const relayBaseUrl = await getStoredRelayBaseUrl();
      if (!relayBaseUrl) return;
      try {
        await resyncPushNotifications({
          relayBaseUrl,
          accountLabel: client.username ?? undefined,
        });
      } catch (error) {
        console.warn(
          '[push] relay setup failed:',
          error instanceof Error ? error.message : error,
        );
      }
      if (cancelled) return;
      // The other signed-in accounts' subscriptions expire too (webmail #1054); each
      // is renewed through a client of its own.
      await renewOtherPushAccounts().catch(() => undefined);
    };

    void doSetup();
    const unsubscribe = addTokenRefreshListener(() => {
      void doSetup();
    });
    // UnifiedPush equivalent of an FCM token rotation: the distributor handed
    // out a new endpoint, so re-register it with the relay.
    const unsubscribeUp = addUnifiedPushEndpointListener(() => {
      void doSetup();
    });

    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeUp();
    };
  }, [client, isAuthenticated, emailNotificationsEnabled, activeAccountId, haveLiveSession]);

  // Muting a folder or account changes the server-side push filter (#78),
  // which the setup above would only send at the next launch. Send it now,
  // after a short pause so a few taps in a row make one update. Compared by
  // content, since hydration hands back an equal but new object; the value
  // seen first after hydration is the baseline, not a change.
  const notificationMutes = useSettingsStore((s) => s.notificationMutes);
  // The Inbox-only switch changes the same filter (webmail #983).
  const pushInboxOnly = useSettingsStore((s) => s.pushNotifyInboxOnly);
  const settingsHydrated = useSettingsStore((s) => s.hydrated);
  const mutesKey = JSON.stringify([notificationMutes, pushInboxOnly]);
  const lastMutesKey = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!settingsHydrated) return;
    if (lastMutesKey.current === null || lastMutesKey.current === mutesKey) {
      lastMutesKey.current = mutesKey;
      return;
    }
    lastMutesKey.current = mutesKey;
    if (!isAuthenticated || !client || !emailNotificationsEnabled) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const relayBaseUrl = await getStoredRelayBaseUrl();
      if (!relayBaseUrl || cancelled) return;
      try {
        await resyncPushNotifications({ relayBaseUrl, accountLabel: client.username ?? undefined });
      } catch (error) {
        console.warn('[push] mute update failed:', error instanceof Error ? error.message : error);
      }
    }, MUTES_RESYNC_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // Only a change of the mutes should send an update; the rest is read live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mutesKey, settingsHydrated]);

  // Live updates (SSE with polling fallback), re-armed on every account
  // switch and every re-established session — the singleton `client` object
  // never changes identity, so it cannot be the dependency on its own.
  // Backgrounding closes the stream (no socket + server pings while the app
  // is asleep); foregrounding reconnects it and refreshes what the user is
  // looking at, since events that happened in between are gone for good.
  React.useEffect(() => {
    if (!isAuthenticated || !client || !haveLiveSession) {
      return;
    }

    let mounted = true;
    let handle: LiveUpdatesHandle | null = null;
    // Kept over a background close, so the stream reopened on resume reports
    // what changed meanwhile (contacts, calendars, Files, Scheduled too).
    const baseline = createStateBaseline();
    let appActive = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';

    const onStateChange = async (change: StateChange) => {
      // Filters / vacation edited elsewhere (webmail, another device): refetch
      // so the settings panes don't save stale state over the newer script.
      const primary = (() => { try { return jmapClient.accountId; } catch { return null; } })();
      const own = primary ? change.changed?.[primary] : undefined;
      const extra: Promise<unknown>[] = [];
      if (own?.SieveScript) extra.push(useFilterStore.getState().fetchFilters().catch(() => undefined));
      if (own?.VacationResponse) extra.push(useVacationStore.getState().fetch().catch(() => undefined));
      if (own?.Identity) extra.push(useSettingsStore.getState().fetchIdentities().catch(() => undefined));
      dispatchStateChange(change);
      await Promise.all([
        useEmailStore.getState().handleStateChange(change),
        useContactsStore.getState().handleStateChange(change),
        useCalendarStore.getState().handleStateChange(change),
        ...extra,
      ]);
    };

    const start = async () => {
      try {
        const next = await startLiveUpdates({
          onStateChange: (change) => { void onStateChange(change); },
          onError: (error) => { console.warn('[push]', error.message); },
          onFallback: (reason) => { console.warn('[push] falling back to polling:', reason); },
          isActive: () => appActive,
          baseline,
        });
        if (!mounted) {
          next.close();
          return;
        }
        handle = next;
      } catch (error) {
        console.warn(error instanceof Error ? error.message : 'Failed to start JMAP push updates');
      }
    };

    let lastIdentitiesRefresh = Date.now();
    const refreshAfterResume = () => {
      const email = useEmailStore.getState();
      void email.fetchMailboxes();
      if (email.currentMailboxId) void email.refreshEmails();
      void useOutboxStore.getState().flush();
      void pruneEmailSubmissions();
      if (Date.now() - lastIdentitiesRefresh > 30_000) {
        lastIdentitiesRefresh = Date.now();
        void useSettingsStore.getState().fetchIdentities();
      }
    };

    // Foreground liveness for the per-account connection dot: the open
    // stream's pings, or a `Core/echo` every 30 s while there is none (see
    // startLivenessMonitor). NetInfo cannot tell an unreachable server.
    const liveness = startLivenessMonitor({
      ping: () => jmapClient.ping(),
      streamHealthy: () => handle?.healthy ?? false,
      isActive: () => appActive,
      isOnline: () => useNetworkStore.getState().online,
      onConnected: (connected) => {
        if (!mounted || !activeAccountId) return;
        const account = useAccountStore.getState().getAccountById(activeAccountId);
        if (account && account.isConnected !== connected) {
          useAccountStore.getState().updateAccount(activeAccountId, { isConnected: connected });
        }
      },
    });

    void waitForNotificationOpen().then(() => {
      if (!mounted) return;
      void start();
      // Stalwart 1.0 stops accepting sends once an account holds
      // `maxSubmissions` submission records, so remove the ones that can no
      // longer be cancelled (throttled per account; a resume or a send runs it
      // again).
      void pruneEmailSubmissions();
    });

    let resumes = 0;
    const subscription = AppState.addEventListener('change', (state) => {
      const nowActive = state === 'active';
      if (nowActive === appActive) return;
      appActive = nowActive;
      if (!nowActive) {
        handle?.close();
        handle = null;
        return;
      }
      const resumed = ++resumes;
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await waitForNotificationOpen();
        if (!mounted || !appActive || resumed !== resumes) return;
        // Coming back: reconnect and catch up on what was missed at once;
        // one echo alongside checks the server for the connection dot.
        if (!handle) void start();
        else handle.reconnect();
        refreshAfterResume();
        void liveness.check();
      })();
    });

    // Reconnect when the network comes back while foregrounded.
    const unsubscribeNetwork = useNetworkStore.subscribe((state, prev) => {
      if (state.online && !prev.online && appActive) {
        if (handle) handle.reconnect();
        else void start();
      }
    });

    return () => {
      mounted = false;
      subscription.remove();
      unsubscribeNetwork();
      liveness.stop();
      handle?.close();
      handle = null;
    };
  }, [client, isAuthenticated, haveLiveSession, activeAccountId]);

  // Nothing is drawn from the default settings (#258), only the background.
  if (!startSettingsLoaded) {
    return (
      <>
        <StatusBar style={statusBarStyle} />
        <View style={{ flex: 1, backgroundColor: background }} />
      </>
    );
  }

  // Skip the "Restoring session" flash for returning users: if we already
  // have a persisted active account, render the main UI immediately with
  // whatever the email-store hydrated from cache. restoreSession still runs
  // in the background and swaps in fresh data once it completes.
  if (!hasRestoredSession && !hasPersistedAccount) {
    return (
      <>
        <StatusBar style={statusBarStyle} />
        <LoadingScreen message={t('common.loading', 'Loading...')} />
      </>
    );
  }

  if (hasRestoredSession && !isAuthenticated) {
    return (
      <>
        <StatusBar style={statusBarStyle} />
        {/* No navigator here to provide the window's insets (LoginFrame). The
            provider draws nothing until it has them: its background fills that frame. */}
        <SafeAreaProvider style={{ backgroundColor: background }}>
          <WindowControlsSafeArea>
            <LoginScreen />
          </WindowControlsSafeArea>
        </SafeAreaProvider>
      </>
    );
  }

  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics} style={{ backgroundColor: background }}>
      <WindowControlsSafeArea>
        <NavigationContainer ref={bindNavigationRef} theme={navigationTheme}>
          <StatusBar style={statusBarStyle} />
          {/* On Fabric, native-stack keeps the screen right below the top live and
              freezes the ones further down. */}
          <Stack.Navigator screenOptions={{ headerShown: false, freezeOnBlur: true }} screenLayout={withHosts}>
            <Stack.Screen name="MainTabs" component={MainTabsNavigator} />
            <Stack.Screen name="EmailThread" component={EmailThreadScreen} />
            <Stack.Screen name="EmailSource" getComponent={() => require('./src/screens/EmailSourceScreen').default} />
            <Stack.Screen
              name="Compose"
              getComponent={() => require('./src/screens/ComposeRoute').default}
              // A tablet shows the composer as a panel over the screen it came
              // from, so that screen stays drawn behind the dimmed backdrop.
              options={isSplit
                ? { presentation: 'transparentModal', animation: 'fade' }
                : { presentation: 'modal', animation: 'slide_from_bottom' }}
            />
            <Stack.Screen name="ContactDetail" component={ContactDetailScreen} />
            <Stack.Screen
              name="ContactForm"
              getId={({ params }) => params?.contactId ? `edit:${params.contactId}` : 'new'}
              getComponent={() => require('./src/screens/ContactFormScreen').default}
              options={{
                presentation: 'modal',
                animation: 'slide_from_bottom',
              }}
            />
            <Stack.Screen name="GroupDetail" component={GroupDetailScreen} />
            <Stack.Screen name="Scheduled" getComponent={() => require('./src/screens/ScheduledScreen').default} />
            <Stack.Screen
              name="AddAccount"
              options={{
                presentation: 'modal',
                animation: 'slide_from_bottom',
              }}
            >
              {({ navigation }) => (
                <LoginScreen
                  isAddMode
                  onCancel={() => navigation.goBack()}
                  onLogin={() => navigation.goBack()}
                />
              )}
            </Stack.Screen>
          </Stack.Navigator>
        </NavigationContainer>
      </WindowControlsSafeArea>
      <AppLockGate />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  loadingText: {
    ...typography.body,
  },
});

