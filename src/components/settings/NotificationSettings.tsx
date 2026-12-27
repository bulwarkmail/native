import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { CheckCircle2, RefreshCw, AlertCircle } from '../icons';
import Button from '../Button';
import Dialog from '../Dialog';
import { SettingsSection, SettingItem, Select, ToggleSwitch } from './settings-section';
import { radius, spacing, typography, type ThemePalette } from '../../theme/tokens';
import { useColors } from '../../theme/colors';
import { useAccountStore } from '../../stores/account-store';
import { useAuthStore } from '../../stores/auth-store';
import { useEmailStore } from '../../stores/email-store';
import { useLocaleStore } from '../../stores/locale-store';
import { useSettingsStore } from '../../stores/settings-store';
import { useSettingHidden, useSettingLocked } from '../../stores/policy-store';
import {
  DEFAULT_RELAY_BASE_URL,
  disablePushForAccount,
  getStoredRelayBaseUrl,
  isPushActiveForAccount,
  shouldRecheckPushState,
  isPushSupported,
  isValidRelayUrl,
  listPushDevices,
  mailAccountsWithoutPush,
  PushSetupError,
  readPushAccountIds,
  readPushAccountStates,
  revokePushDevice,
  serverSupportsEmailPush,
  setStoredRelayBaseUrl,
  enablePushFromSettings,
  getStoredPushTransport,
  setStoredPushTransport,
  type PushAccountState,
  type PushDevice,
  type PushSetupPhase,
  type PushTransport,
} from '../../lib/push-notifications';
import {
  getSavedUnifiedPushDistributor,
  getUnifiedPushDistributors,
  isUnifiedPushSupported,
  saveUnifiedPushDistributor,
} from '../../lib/unified-push';
import { canBadgeAppIcon } from '../../lib/app-badge';
import { intlLocale } from '../../lib/intl-locale';
import { isAccountMuted, setAccountMuted } from '../../lib/notification-mutes';
import { jmapClient } from '../../api/jmap-client';
import { APP_NAME } from './AboutSettings';
import { ExactAlarmHint } from './ExactAlarmHint';

type PushStatus =
  | { kind: 'idle' }
  | { kind: 'busy'; message: string }
  | { kind: 'enabled' }
  | { kind: 'error'; message: string };

type DevicesState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'loaded'; devices: PushDevice[] }
  | { kind: 'error' };

const PHASE_KEYS: Record<PushSetupPhase, { key: string; fallback: string }> = {
  platform: { key: 'settings.notifications.push.phase_platform', fallback: 'Platform' },
  permission: { key: 'settings.notifications.push.phase_permission', fallback: 'Notification permission' },
  token: { key: 'settings.notifications.push.phase_token', fallback: 'Device token' },
  distributor: { key: 'settings.notifications.push.phase_distributor', fallback: 'UnifiedPush distributor' },
  account: { key: 'settings.notifications.push.phase_account', fallback: 'Account' },
  relay: { key: 'settings.notifications.push.phase_relay', fallback: 'Relay registration' },
  jmap: { key: 'settings.notifications.push.phase_jmap', fallback: 'Mail server subscription' },
  verify: { key: 'settings.notifications.push.phase_verify', fallback: 'Verification' },
};

function hourOptions(timeFormat: '12h' | '24h'): { value: string; label: string }[] {
  return Array.from({ length: 24 }, (_, h) => {
    const value = `${String(h).padStart(2, '0')}:00`;
    if (timeFormat === '12h') {
      const hour12 = h % 12 === 0 ? 12 : h % 12;
      const suffix = h < 12 ? 'AM' : 'PM';
      return { value, label: `${hour12}:00 ${suffix}` };
    }
    return { value, label: value };
  });
}

export function NotificationSettings() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const locale = useLocaleStore((s) => s.locale);
  const username = useAuthStore((s) => s.username);
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  const client = useAuthStore((s) => s.client);

  const hydrated = useSettingsStore((s) => s.hydrated);
  const hydrate = useSettingsStore((s) => s.hydrate);
  const update = useSettingsStore((s) => s.updateSetting);
  const emailEnabled = useSettingsStore((s) => s.emailNotificationsEnabled);
  const doNotDisturb = useSettingsStore((s) => s.doNotDisturb);
  const quietHoursEnabled = useSettingsStore((s) => s.quietHoursEnabled);
  const quietHoursStart = useSettingsStore((s) => s.quietHoursStart);
  const quietHoursEnd = useSettingsStore((s) => s.quietHoursEnd);
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const notificationMutes = useSettingsStore((s) => s.notificationMutes);
  // Muting works through the server's emailPush filter (#78): offered only
  // where it exists, for the account this screen shows. Single folders are
  // muted from the sidebar.
  let ownJmapAccountId: string | null = null;
  try { ownJmapAccountId = jmapClient.accountId; } catch { ownJmapAccountId = null; }
  const canMuteAccount = ownJmapAccountId !== null && serverSupportsEmailPush();
  const accountMuted = ownJmapAccountId !== null && isAccountMuted(notificationMutes, ownJmapAccountId);
  // The Inbox-only filter needs the server's emailPush filter too (webmail #983).
  const inboxOnly = useSettingsStore((s) => s.pushNotifyInboxOnly);
  const calEnabled = useSettingsStore((s) => s.calendarNotificationsEnabled);
  // Settings the organisation pins or hides (webmail notification-settings.tsx).
  const emailEnabledLocked = useSettingLocked('emailNotificationsEnabled');
  const emailEnabledHidden = useSettingHidden('emailNotificationsEnabled');
  const doNotDisturbLocked = useSettingLocked('doNotDisturb');
  const doNotDisturbHidden = useSettingHidden('doNotDisturb');
  const inboxOnlyLocked = useSettingLocked('pushNotifyInboxOnly');
  const inboxOnlyHidden = useSettingHidden('pushNotifyInboxOnly');
  const calEnabledLocked = useSettingLocked('calendarNotificationsEnabled');
  const calEnabledHidden = useSettingHidden('calendarNotificationsEnabled');
  const invitationParsing = useSettingsStore((s) => s.calendarInvitationParsingEnabled);
  const preferMarkRead = useSettingsStore((s) => s.preferMarkReadNotification);
  const appIconBadge = useSettingsStore((s) => s.appIconUnreadBadge);

  const supported = isPushSupported();
  const inboxOnlyAvailable = supported && !!client && serverSupportsEmailPush();
  const upSupported = isUnifiedPushSupported();
  const [relayUrl, setRelayUrl] = useState(DEFAULT_RELAY_BASE_URL);
  // The address last put into the field by the app: while the field holds
  // anything else, someone is typing a new one, and a re-read leaves it.
  const loadedRelayUrl = React.useRef(DEFAULT_RELAY_BASE_URL);
  const relayUrlNow = React.useRef(relayUrl);
  relayUrlNow.current = relayUrl;
  const showRelayUrl = (url: string) => {
    loadedRelayUrl.current = url;
    setRelayUrl(url);
  };
  const [transport, setTransport] = useState<PushTransport>('fcm');
  const [distributors, setDistributors] = useState<string[]>([]);
  const [savedDistributor, setSavedDistributor] = useState<string | null>(null);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushStatus>({ kind: 'idle' });
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [devices, setDevices] = useState<DevicesState>({ kind: 'idle' });
  const [revokeTarget, setRevokeTarget] = useState<PushDevice | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  // Read again when the app comes back to the front: notifications may have
  // been turned off in the phone's settings meanwhile (webmail #1148).
  const [recheck, setRecheck] = useState(0);
  const pushStatusKind = React.useRef(pushStatus.kind);
  pushStatusKind.current = pushStatus.kind;
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && shouldRecheckPushState(pushStatusKind.current)) setRecheck((n) => n + 1);
    });
    return () => sub.remove();
  }, []);

  // A setup or disable that ends after an account switch says nothing about
  // the account shown now: its own state is read instead.
  const accountLeft = (accountId: string | null) => useAuthStore.getState().activeAccountId !== accountId;
  const settledForOther = (accountId: string | null) => {
    if (!accountLeft(accountId)) return false;
    setPushStatus({ kind: 'idle' });
    setRecheck((n) => n + 1);
    return true;
  };

  useEffect(() => {
    let cancelled = false;
    // An error is never read over (shouldRecheckPushState), so one left here
    // belongs to the account just left.
    if (pushStatusKind.current === 'error') {
      pushStatusKind.current = 'idle';
      setPushStatus({ kind: 'idle' });
    }
    void (async () => {
      const stored = await getStoredRelayBaseUrl();
      const enabled = activeAccountId ? await isPushActiveForAccount(activeAccountId) : false;
      // An enable or disable that started meanwhile has the final word.
      if (!shouldRecheckPushState(pushStatusKind.current)) return;
      if (cancelled) return;
      if (stored && relayUrlNow.current === loadedRelayUrl.current) showRelayUrl(stored);
      setPushEnabled(enabled);
      setPushStatus(enabled ? { kind: 'enabled' } : { kind: 'idle' });
      const storedTransport = await getStoredPushTransport();
      const upDistributors = upSupported ? await getUnifiedPushDistributors() : [];
      const upSaved = upSupported ? await getSavedUnifiedPushDistributor() : null;
      if (cancelled) return;
      setTransport(storedTransport ?? 'fcm');
      setDistributors(upDistributors);
      setSavedDistributor(upSaved);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAccountId, recheck]);

  const trimmed = relayUrl.trim().replace(/\/+$/, '');
  const relayValid = isValidRelayUrl(trimmed);
  const busy = pushStatus.kind === 'busy';

  // `relay` is the relay an enable run just settled on: the field's state
  // has not caught up with it yet.
  // Only the newest read sets the list, and only for the account shown: ids
  // repeat across accounts, and Revoke acts on them.
  const devicesRead = React.useRef(0);
  const refreshDevices = useCallback(async (relay?: string) => {
    if (useAuthStore.getState().activeAccountId !== activeAccountId) return;
    const read = ++devicesRead.current;
    if (!activeAccountId || !client) {
      setDevices({ kind: 'idle' });
      return;
    }
    setDevices({ kind: 'loading' });
    try {
      const list = await listPushDevices({ accountId: activeAccountId, relayBaseUrl: relay ?? trimmed });
      if (read === devicesRead.current) setDevices({ kind: 'loaded', devices: list });
    } catch {
      if (read === devicesRead.current) setDevices({ kind: 'error' });
    }
  }, [activeAccountId, client, trimmed]);

  useEffect(() => {
    if (!supported) return;
    void refreshDevices();
    // Only on mount / account change - the relay URL field should not refetch
    // on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAccountId, supported]);

  // Stalwart pushes only the user's own mailboxes and their groups', so
  // mailboxes shared by other users stay silent in the background (they still
  // update while the app is open). Say so instead of leaving users to wonder.
  const mailboxes = useEmailStore((s) => s.mailboxes);
  const [sharedWithoutPush, setSharedWithoutPush] = useState(false);
  useEffect(() => {
    if (!supported || !client) {
      setSharedWithoutPush(false);
      return;
    }
    let cancelled = false;
    const accountIds = mailboxes.flatMap((m) => (m.isShared && m.accountId ? [m.accountId] : []));
    // Re-read after each enable run too: it may have added refused accounts.
    void mailAccountsWithoutPush(accountIds).then(
      (ids) => { if (!cancelled) setSharedWithoutPush(ids.length > 0); },
      () => undefined,
    );
    return () => { cancelled = true; };
  }, [supported, client, mailboxes, pushStatus.kind]);

  // Push is set up per account, and the switch above is the shown account's.
  // List every signed-in account's state so the others aren't a guess (webmail #1054).
  const accounts = useAccountStore((s) => s.accounts);
  const accountIdsKey = accounts.map((a) => a.id).join('\n');
  const [accountStates, setAccountStates] = useState<Record<string, PushAccountState>>({});
  useEffect(() => {
    if (!supported || accounts.length < 2) return;
    let cancelled = false;
    void readPushAccountStates(accounts.map((a) => a.id)).then(
      (states) => { if (!cancelled) setAccountStates(states); },
      () => undefined,
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supported, accountIdsKey, pushEnabled, pushStatus.kind]);

  const describeError = (error: unknown): string => {
    if (error instanceof PushSetupError) {
      const phase = PHASE_KEYS[error.phase];
      return `${t(phase.key, phase.fallback)}: ${error.message}`;
    }
    return error instanceof Error ? error.message : t('settings.notifications.push.setup_failed', 'Setup failed');
  };

  const handleEnable = async (forceRecreate = false) => {
    if (!relayValid) {
      setPushStatus({
        kind: 'error',
        message: t('settings.notifications.push.relay_invalid', 'Enter a valid https:// URL'),
      });
      return;
    }
    setPushStatus({
      kind: 'busy',
      message: t('settings.notifications.push.status_busy', 'Working…'),
    });
    // The setup stores the relay itself, and keeps the one in use when the
    // mail server refuses the new one's address: the field follows it.
    const outcome = await enablePushFromSettings({
      relayBaseUrl: trimmed,
      accountLabel: username ?? undefined,
      forceRecreate,
    });
    showRelayUrl(outcome.relayBaseUrl);
    if (settledForOther(activeAccountId)) return;
    setPushEnabled(outcome.enabled);
    setPushStatus(outcome.error
      ? { kind: 'error', message: describeError(outcome.error) }
      : { kind: 'enabled' });
    // A Google-free device falls back to UnifiedPush during setup (#186);
    // re-read transport and distributors so the picker appears immediately.
    const nextTransport = await getStoredPushTransport();
    setTransport(nextTransport ?? 'fcm');
    if (upSupported) {
      const [upDistributors, upSaved] = await Promise.all([
        getUnifiedPushDistributors(),
        getSavedUnifiedPushDistributor(),
      ]);
      setDistributors(upDistributors);
      setSavedDistributor(upSaved);
    }
    void refreshDevices(outcome.relayBaseUrl);
  };

  // Switching the transport while push is on re-registers immediately so the
  // relay record flips to the new delivery path; while off it just records
  // the preference for the next enable.
  const handleSelectTransport = async (next: PushTransport) => {
    if (next === transport || busy) return;
    setTransport(next);
    await setStoredPushTransport(next);
    if (pushEnabled) void handleEnable(true);
  };

  const handleSelectDistributor = async (distributor: string) => {
    if (distributor === savedDistributor || busy) return;
    setSavedDistributor(distributor);
    try {
      await saveUnifiedPushDistributor(distributor);
    } catch {
      return;
    }
    if (pushEnabled && transport === 'unifiedpush') void handleEnable(true);
  };

  const performDisable = async () => {
    setConfirmDisable(false);
    setPushStatus({
      kind: 'busy',
      message: t('settings.notifications.push.status_busy', 'Working…'),
    });
    try {
      if (activeAccountId) {
        await disablePushForAccount(activeAccountId);
      }
      // The relay base URL is a device-wide setting shared with any other
      // accounts that are still using push. Only clear it when no accounts
      // are using push any more.
      const remaining = await readPushAccountIds();
      if (remaining.length === 0) {
        await setStoredRelayBaseUrl(null);
        showRelayUrl(DEFAULT_RELAY_BASE_URL);
      }
      if (settledForOther(activeAccountId)) return;
      setPushEnabled(false);
      setPushStatus({ kind: 'idle' });
    } catch (error) {
      if (settledForOther(activeAccountId)) return;
      setPushStatus({ kind: 'error', message: describeError(error) });
    } finally {
      void refreshDevices();
    }
  };

  const performRevoke = async () => {
    const device = revokeTarget;
    setRevokeTarget(null);
    if (!device || !activeAccountId) return;
    setRevokingId(device.id);
    try {
      await revokePushDevice({ accountId: activeAccountId, device, relayBaseUrl: trimmed });
      // A revoke never showed as busy, so the account shown now has its own state already, or a setup under way.
      if (device.isThisDevice && !accountLeft(activeAccountId)) {
        setPushEnabled(false);
        setPushStatus({ kind: 'idle' });
      }
    } catch (error) {
      if (accountLeft(activeAccountId)) return;
      setPushStatus({ kind: 'error', message: describeError(error) });
    } finally {
      setRevokingId(null);
      void refreshDevices();
    }
  };

  const relayStatusLabel = (status: PushDevice['relayStatus']) => {
    if (status === 'active') return t('settings.notifications.push.device_status_active', 'Delivering notifications');
    if (status === 'inactive') return t('settings.notifications.push.device_status_inactive', 'Never delivered a notification');
    return t('settings.notifications.push.device_status_unknown', 'Not known to this relay');
  };

  const statusDescription = !supported
    ? t('settings.notifications.push.status_unavailable', 'This build of the app can\'t receive push notifications.')
    : pushStatus.kind === 'enabled'
      ? t('settings.notifications.push.status_active', 'Active on this device')
      : pushStatus.kind === 'busy'
        ? pushStatus.message
        : t('settings.notifications.push.status_inactive', 'Not enabled on this device');

  return (
    <View style={styles.container}>
      {/* Pausing covers mail and calendar alike, so it has its own section on
          top, as in the webmail (#253). */}
      <SettingsSection title={t('ux_p3_words.dnd_title', 'Do not disturb')}>
        {!doNotDisturbHidden && (
          <SettingItem
            label={t('settings.notifications.email.do_not_disturb', 'Pause notifications')}
            description={t(
              'settings.notifications.email.do_not_disturb_desc',
              'Silence mail notifications and calendar reminders until you turn this off',
            )}
            locked={doNotDisturbLocked}
          >
            <ToggleSwitch
              checked={doNotDisturb}
              onChange={(v) => update('doNotDisturb', v)}
              accessibilityLabel={t('settings.notifications.email.do_not_disturb', 'Pause notifications')}
            />
          </SettingItem>
        )}
        <SettingItem
          label={t('settings.notifications.email.quiet_hours', 'Quiet hours')}
          description={t(
            'settings.notifications.email.quiet_hours_desc',
            'Silence mail notifications on this device during a daily window',
          )}
          noBorder={quietHoursEnabled}
        >
          <ToggleSwitch
            checked={quietHoursEnabled}
            onChange={(v) => update('quietHoursEnabled', v)}
            accessibilityLabel={t('settings.notifications.email.quiet_hours', 'Quiet hours')}
          />
        </SettingItem>
        {quietHoursEnabled && (
          <View style={styles.quietHoursRow}>
            <View style={styles.quietHoursField}>
              <Text style={styles.fieldDescription}>{t('settings.notifications.email.quiet_hours_start', 'Start')}</Text>
              <Select
                value={quietHoursStart}
                onChange={(v) => update('quietHoursStart', v)}
                options={hourOptions(timeFormat)}
              />
            </View>
            <View style={styles.quietHoursField}>
              <Text style={styles.fieldDescription}>{t('settings.notifications.email.quiet_hours_end', 'End')}</Text>
              <Select
                value={quietHoursEnd}
                onChange={(v) => update('quietHoursEnd', v)}
                options={hourOptions(timeFormat)}
              />
            </View>
          </View>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('settings.notifications.push.title', 'Notifications when {appName} is closed', { appName: APP_NAME })}
        description={t(
          'settings.notifications.push.description_mobile',
          'Receive system notifications for new mail when the app is closed. Delivered via the Bulwark push relay; the relay never sees mail content.',
        )}
      >
        <SettingItem label={t('settings.notifications.push.enable', 'Enable')} description={statusDescription}>
          <View style={styles.row}>
            {pushStatus.kind === 'busy' && <ActivityIndicator size="small" color={c.primary} />}
            {pushStatus.kind === 'enabled' && <CheckCircle2 size={16} color={c.success} />}
            <ToggleSwitch
              checked={pushEnabled}
              onChange={(checked) => {
                if (checked) void handleEnable();
                else setConfirmDisable(true);
              }}
              disabled={!supported || busy || !client}
            />
          </View>
        </SettingItem>

        {sharedWithoutPush && (
          <Text style={styles.fieldDescription}>
            {t(
              'settings.notifications.push.shared_mailboxes_no_push',
              "Mailboxes others share with you don't send background notifications.",
            )}
          </Text>
        )}

        {upSupported && (
          <>
            <SettingItem
              label={t('settings.notifications.push.transport_label', 'Delivery method')}
              description={t(
                'settings.notifications.push.transport_desc',
                'How notifications reach this device: Google’s Firebase Cloud Messaging, or a UnifiedPush distributor app (such as ntfy) for Google-free delivery.',
              )}
              noBorder
            >
              <View />
            </SettingItem>
            <View style={styles.transportActions}>
              <Button
                variant={transport === 'fcm' ? 'default' : 'outline'}
                size="sm"
                onPress={() => void handleSelectTransport('fcm')}
                disabled={busy}
              >
                {t('settings.notifications.push.transport_fcm', 'Google (FCM)')}
              </Button>
              <Button
                variant={transport === 'unifiedpush' ? 'default' : 'outline'}
                size="sm"
                onPress={() => void handleSelectTransport('unifiedpush')}
                disabled={busy}
              >
                {t('settings.notifications.push.transport_unifiedpush', 'UnifiedPush')}
              </Button>
            </View>
            {transport === 'unifiedpush' && distributors.length === 0 && (
              <Text style={styles.errorText}>
                {t(
                  'settings.notifications.push.up_no_distributor',
                  'No UnifiedPush distributor app is installed on this device. Install one (for example ntfy) and try again.',
                )}
              </Text>
            )}
            {transport === 'unifiedpush' && distributors.length > 1 && (
              <SettingItem
                label={t('settings.notifications.push.up_distributor_label', 'Distributor')}
                description={t(
                  'settings.notifications.push.up_distributor_desc',
                  'Several UnifiedPush distributor apps are installed. Pick the one that should deliver notifications.',
                )}
              >
                <View style={styles.distributorList}>
                  {distributors.map((d) => (
                    <Button
                      key={d}
                      variant={d === savedDistributor ? 'default' : 'outline'}
                      size="sm"
                      onPress={() => void handleSelectDistributor(d)}
                      disabled={busy}
                    >
                      {d}
                    </Button>
                  ))}
                </View>
              </SettingItem>
            )}
          </>
        )}

        <SettingItem
          label={t('settings.notifications.push.relay_label', 'Push relay')}
          description={t(
            'settings.notifications.push.relay_desc_mobile',
            'The server that delivers your notifications. Defaults to the hosted Bulwark relay; change only if you self-host. Must use https.',
          )}
          noBorder
        >
          <View />
        </SettingItem>
        <TextInput
          value={relayUrl}
          onChangeText={setRelayUrl}
          placeholder={DEFAULT_RELAY_BASE_URL}
          placeholderTextColor={c.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          editable={supported && !busy}
          accessibilityLabel={t('settings.notifications.push.relay_label', 'Push relay')}
          style={[styles.urlInput, !relayValid && styles.urlInputInvalid]}
        />
        {!relayValid && (
          <Text style={styles.errorText}>
            {t('settings.notifications.push.relay_invalid', 'Enter a valid https:// URL')}
          </Text>
        )}
        {pushEnabled && (
          <View style={styles.actions}>
            <Button
              variant="outline"
              size="sm"
              onPress={() => void handleEnable(true)}
              disabled={!supported || busy || !relayValid}
            >
              {t('settings.notifications.push.reenable', 'Re-register')}
            </Button>
          </View>
        )}
        {pushStatus.kind === 'error' && (
          <View style={styles.errorRow} accessibilityRole="alert">
            <AlertCircle size={14} color={c.error} />
            <Text style={[styles.errorText, { flex: 1 }]}>{pushStatus.message}</Text>
          </View>
        )}
      </SettingsSection>

      {supported && client && (
        <SettingsSection
          title={t('settings.notifications.push.devices_title', 'Registered devices')}
          description={t(
            'settings.notifications.push.devices_desc',
            'Every device registered to receive background notifications for this account. Revoking one stops it receiving immediately.',
          )}
        >
          <View style={styles.devicesHeader}>
            <Text style={styles.fieldDescription}>
              {devices.kind === 'loading' && t('settings.notifications.push.devices_loading', 'Loading registered devices…')}
              {devices.kind === 'error' && t('settings.notifications.push.devices_error', 'Could not load registered devices.')}
              {devices.kind === 'loaded' && devices.devices.length === 0
                && t('settings.notifications.push.devices_empty', 'No devices are registered for background notifications.')}
            </Text>
            <Button
              variant="ghost"
              size="sm"
              onPress={() => void refreshDevices()}
              disabled={devices.kind === 'loading'}
              icon={<RefreshCw size={14} color={c.text} />}
            >
              {t('settings.notifications.push.devices_refresh', 'Refresh')}
            </Button>
          </View>
          {devices.kind === 'loaded' && devices.devices.length > 0 && (
            <View style={styles.deviceList}>
              {devices.devices.map((device, index) => (
                <View
                  key={device.id}
                  style={[styles.deviceRow, index > 0 && styles.deviceRowBorder]}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.deviceTitle} numberOfLines={1}>
                      {device.isThisDevice
                        ? t('settings.notifications.push.device_this', 'This device')
                        : t('settings.notifications.push.device_other', 'Other device')}
                      <Text style={styles.deviceId}>  {device.deviceClientId.slice(0, 8)}</Text>
                    </Text>
                    <Text style={styles.fieldDescription}>
                      {relayStatusLabel(device.relayStatus)}
                      {device.expires
                        ? ` · ${t('settings.notifications.push.device_expires', 'Expires {date}', {
                          date: new Date(device.expires).toLocaleDateString(intlLocale(locale)),
                        })}`
                        : ''}
                    </Text>
                  </View>
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => setRevokeTarget(device)}
                    disabled={revokingId !== null}
                    loading={revokingId === device.id}
                  >
                    {t('settings.notifications.push.revoke', 'Revoke')}
                  </Button>
                </View>
              ))}
            </View>
          )}
        </SettingsSection>
      )}

      {supported && accounts.length > 1 && (
        <SettingsSection
          title={t('settings.notifications.push_all.title', 'All accounts')}
          description={t(
            'settings.notifications.push.accounts_desc_mobile',
            'Background notifications of each signed-in account on this device. Switch to an account to turn them on or off for it.',
          )}
        >
          {accounts.map((account, index) => {
            const on = accountStates[account.id]?.enabled === true;
            const address = account.email || account.username;
            const state = on
              ? t('settings.notifications.push_all.state_on', 'notifications on')
              : t('settings.notifications.push_all.state_off', 'notifications off');
            return (
              <SettingItem
                key={account.id}
                label={account.displayName || address}
                description={`${address} · ${state}`}
                noBorder={index === accounts.length - 1}
              >
                {on ? <CheckCircle2 size={16} color={c.success} /> : <View />}
              </SettingItem>
            );
          })}
        </SettingsSection>
      )}

      <SettingsSection
        title={t('settings.notifications.email.title', 'Email Notifications')}
        description={t('settings.notifications.email.description', 'Configure notifications for incoming emails')}
      >
        {!emailEnabledHidden && (
          <SettingItem
            label={t('settings.notifications.email.enabled', 'Email notifications')}
            description={t('settings.notifications.email.enabled_desc', 'Show notifications when new emails arrive')}
            locked={emailEnabledLocked}
          >
            <ToggleSwitch checked={emailEnabled} onChange={(v) => update('emailNotificationsEnabled', v)} />
          </SettingItem>
        )}
        {inboxOnlyAvailable && !inboxOnlyHidden && (
          <SettingItem
            label={t('settings.notifications.email.inbox_only', 'Inbox only')}
            description={t('settings.notifications.email.inbox_only_desc', 'Only notify for mail that lands in the Inbox; skip mail a filter files into another folder')}
            locked={inboxOnlyLocked}
          >
            <ToggleSwitch
              checked={inboxOnly}
              onChange={(v) => update('pushNotifyInboxOnly', v)}
              accessibilityLabel={t('settings.notifications.email.inbox_only', 'Inbox only')}
            />
          </SettingItem>
        )}
        {canMuteAccount && (
          <SettingItem
            label={t('settings.notifications.email.mute_account', 'Mute this account')}
            description={t(
              'settings.notifications.email.mute_account_desc',
              'No alerts for new mail in this account. Long-press a folder in the sidebar to mute or unmute it on its own.',
            )}
          >
            <ToggleSwitch
              checked={accountMuted}
              onChange={(v) => {
                if (ownJmapAccountId) update('notificationMutes', setAccountMuted(notificationMutes, ownJmapAccountId, v));
              }}
            />
          </SettingItem>
        )}
        {Platform.OS === 'android' && (
          <SettingItem
            label={t('settings.notifications.email.prefer_mark_read', 'Show Mark as read instead of Archive')}
            description={t('settings.notifications.email.prefer_mark_read_desc', 'Applies to new mail notifications on this device.')}
          >
            <ToggleSwitch checked={preferMarkRead} onChange={(v) => update('preferMarkReadNotification', v)} />
          </SettingItem>
        )}
        {canBadgeAppIcon() && (
          <SettingItem
            label={t('settings.notifications.email.app_icon_badge', 'Unread count on app icon')}
            description={t(
              'settings.notifications.email.app_icon_badge_desc',
              'Show the inbox unread count as a badge on the app icon.',
            )}
          >
            <ToggleSwitch checked={appIconBadge} onChange={(v) => update('appIconUnreadBadge', v)} />
          </SettingItem>
        )}
        {Platform.OS === 'android' && (
          <Text style={styles.fieldDescription}>
            {t(
              'settings.notifications.email.sound_channel_hint',
              'Sound and vibration for mail alerts are controlled by the Android notification channel: long-press a notification or open the system app settings.',
            )}
          </Text>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('settings.notifications.calendar.title', 'Calendar Notifications')}
        description={t('settings.notifications.calendar.description', 'Configure notifications for calendar events')}
      >
        {!calEnabledHidden && (
          <SettingItem
            label={t('settings.notifications.calendar.enabled', 'Event notifications')}
            description={t('settings.notifications.calendar.enabled_desc', 'Show alerts for upcoming calendar events')}
            locked={calEnabledLocked}
          >
            <ToggleSwitch checked={calEnabled} onChange={(v) => update('calendarNotificationsEnabled', v)} />
          </SettingItem>
        )}
        {calEnabled && <ExactAlarmHint />}
        <SettingItem
          label={t('settings.notifications.calendar.invitation_parsing', 'Parse email invitations')}
          description={t(
            'settings.notifications.calendar.invitation_parsing_desc',
            'Detect calendar invitations in email attachments and show calendar actions',
          )}
        >
          <ToggleSwitch
            checked={invitationParsing}
            onChange={(v) => update('calendarInvitationParsingEnabled', v)}
          />
        </SettingItem>
      </SettingsSection>

      <Dialog
        visible={confirmDisable}
        variant="destructive"
        title={t('settings.notifications.push.confirm_disable_title', 'Disable background notifications?')}
        message={t(
          'settings.notifications.push.confirm_disable_message_mobile',
          'This device will stop receiving new-mail alerts for this account.',
        )}
        confirmText={t('settings.notifications.push.disable', 'Disable')}
        onCancel={() => setConfirmDisable(false)}
        onConfirm={performDisable}
      />
      <Dialog
        visible={revokeTarget !== null}
        variant="destructive"
        title={t('settings.notifications.push.confirm_revoke_title', 'Revoke this device?')}
        message={
          revokeTarget?.isThisDevice
            ? t(
              'settings.notifications.push.confirm_revoke_message_this',
              'This device will stop receiving background notifications immediately.',
            )
            : t(
              'settings.notifications.push.confirm_revoke_message',
              'It will stop receiving background notifications immediately. Enabling push again on that device registers it anew.',
            )
        }
        confirmText={t('settings.notifications.push.revoke', 'Revoke')}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={performRevoke}
      />
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    container: { gap: spacing.xxxl },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    fieldDescription: {
      ...typography.caption,
      color: c.mutedForeground,
      flexShrink: 1,
    },
    urlInput: {
      ...typography.body,
      color: c.text,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: radius.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 8,
      alignSelf: 'stretch',
    },
    urlInputInvalid: { borderColor: c.error },
    distributorList: { flexDirection: 'column', alignItems: 'flex-end', gap: spacing.sm },
    errorRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: spacing.sm },
    errorText: { ...typography.caption, color: c.error },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.sm },
    transportActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      paddingBottom: spacing.md,
      borderBottomWidth: 1,
      borderBottomColor: c.border,
    },
    quietHoursRow: {
      flexDirection: 'row',
      gap: spacing.md,
      paddingBottom: spacing.md,
      borderBottomWidth: 1,
      borderBottomColor: c.border,
    },
    quietHoursField: {
      flex: 1,
      gap: spacing.xs,
    },
    devicesHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    deviceList: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: radius.md,
    },
    deviceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
    },
    deviceRowBorder: { borderTopWidth: 1, borderTopColor: c.border },
    deviceTitle: { ...typography.bodyMedium, color: c.text },
    deviceId: { ...typography.caption, color: c.mutedForeground, fontWeight: '400' },
  });
}
