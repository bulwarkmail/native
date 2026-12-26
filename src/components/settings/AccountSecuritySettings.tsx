import React, { useCallback, useEffect, useState } from 'react';
import { Alert, View, Text, StyleSheet, Pressable, Linking, ActivityIndicator, Platform } from 'react-native';
import { endOfDay } from 'date-fns';
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import {
  Key, Smartphone, Lock, Eye, EyeOff, Trash2,
  Plus, Shield, Check, ExternalLink, Calendar, X,
  KeyRound,
  Password, PlugConnected, Certificate,
} from '../icons';
import { SettingsSection, SettingItem, Select, ToggleSwitch } from './settings-section';
import { toast } from '../../stores/toast-store';
import {
  APP_LOCK_GRACE_OPTIONS,
  authenticateDevice,
  isAppLockAvailable,
  syncNativeAppLockEnabled,
  type AppLockGraceSeconds,
} from '../../lib/app-lock';
import Input from '../Input';
import Button from '../Button';
import { spacing, radius, typography, type ThemePalette } from '../../theme/tokens';
import { useColors } from '../../theme/colors';
import { jmapClient } from '../../api/jmap-client';
import {
  clearClientCert,
  clientCertLabel,
  getClientCert,
  isClientCertSupported,
  pickClientCert,
  type ClientCert,
} from '../../lib/client-cert';
import { useLocaleStore } from '../../stores/locale-store';
import { useAuthStore } from '../../stores/auth-store';
import { useSettingsStore } from '../../stores/settings-store';
import { passwordChangeOutcome } from './password-change';
import { clientCertCopy } from './client-cert-copy';
import { mayReplaceClientCert } from '../../lib/replace-client-cert';
import { intlLocale } from '../../lib/intl-locale';
import {
  AccountSecurityForbiddenError,
  isLimitedStalwartSignIn,
  isStalwartSupported,
  signedInWithPassword,
  fetchAuthInfo,
  fetchCryptoInfo,
  fetchPrincipal,
  fetchPublicKeys,
  createPublicKey,
  removePublicKey,
  serverOffersSecurityScope,
  encryptionDialect,
  updateEncryptionAtRest,
  changePassword,
  updateDisplayName,
  enableTotp,
  disableTotp,
  createAppPassword,
  removeAppPassword,
  createApiKey,
  removeApiKey,
  type AppCredentialInfo,
  type AppCredentialInput,
  type AuthInfo,
  type CryptoInfo,
  type EncryptionType,
  type PublicKeyInfo,
} from '../../api/account-security';
import { generateTotpEnrolment, type TotpEnrolment } from '../../lib/totp';
import { stayInLogin } from '../../lib/login-guard';
import { MaskedAddressesSection } from './MaskedAddressesSection';
import { fetchMailClientConfig, type MailClientConfig, type MailSocketSecurity } from '../../lib/mail-client-config';
import * as Clipboard from 'expo-clipboard';

// ── TLS client certificate (mobile-only) ──────────────────
// Picks an installed Android cert (iOS: imports a .p12 file) for mTLS handshakes. Independent of the
// Stalwart account features below, so it stays visible even on non-Stalwart
// servers.
function ClientCertSection() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const [cert, setCert] = useState<ClientCert | null>(null);
  const [certBusy, setCertBusy] = useState(false);
  const copy = clientCertCopy(Platform.OS, t);

  useEffect(() => {
    void getClientCert().then(setCert);
  }, []);

  const onPickCert = async () => {
    const { serverUrl } = jmapClient;
    if (certBusy || !serverUrl || !(await mayReplaceClientCert(cert, serverUrl, t))) return;
    setCertBusy(true);
    try {
      const picked = await pickClientCert(serverUrl);
      if (picked) setCert(picked);
    } catch (err) {
      Alert.alert(t('settings.security.client_cert.pick_failed', "Pick failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setCertBusy(false);
    }
  };

  const onClearCert = () => {
    if (certBusy) return;
    Alert.alert(
      t('settings.security.client_cert.clear_title', "Stop using client certificate?"),
      copy.clearMessage,
      [
        { text: t('common.cancel', "Cancel"), style: 'cancel' },
        {
          text: t('settings.security.client_cert.clear', "Clear"),
          style: 'destructive',
          onPress: async () => {
            setCertBusy(true);
            try {
              await clearClientCert();
              setCert(null);
            } finally {
              setCertBusy(false);
            }
          },
        },
      ],
    );
  };

  return (
    <SettingsSection
      title={t('settings.security.client_cert.title', "TLS client certificate")}
      description={copy.description}
    >
      <View style={styles.certRow}>
        <Certificate size={18} color={cert ? c.success : c.mutedForeground} />
        <View style={{ flex: 1 }}>
          <Text style={styles.certStatus}>
            {cert
              ? t('settings.security.client_cert.active', 'Active: {alias}', { alias: clientCertLabel(cert) })
              : t('settings.security.client_cert.not_set', "Not set")}
          </Text>
          <Text style={styles.certHint}>
            {copy.hint}
          </Text>
        </View>
      </View>
      <View style={styles.rowGap}>
        <Button variant="outline" size="sm" disabled={certBusy} onPress={() => { void onPickCert(); }}>
          {cert ? t('settings.security.client_cert.choose_another', "Choose another") : t('settings.security.client_cert.pick', "Pick certificate")}
        </Button>
        {cert && (
          <Button variant="outline" size="sm" disabled={certBusy} onPress={onClearCert}>
            {t('settings.security.client_cert.clear', "Clear")}
          </Button>
        )}
      </View>
    </SettingsSection>
  );
}

// ── Screen privacy (mobile-only) ──────────────────────────
// The webmail has no counterpart: a browser can't block screenshots.
// lib/screen-privacy applies the setting.
function ScreenPrivacySection() {
  const t = useLocaleStore((s) => s.t);
  const blockScreenshots = useSettingsStore((s) => s.blockScreenshots);
  const appLockEnabled = useSettingsStore((s) => s.appLockEnabled);
  const appLockGraceSeconds = useSettingsStore((s) => s.appLockGraceSeconds);
  const update = useSettingsStore((s) => s.updateSetting);
  const [lockBusy, setLockBusy] = useState(false);

  const toggleAppLock = async (next: boolean) => {
    if (lockBusy) return;
    setLockBusy(true);
    try {
      if (next) {
        const availability = await isAppLockAvailable();
        if (!availability.available) {
          toast.error(t(
            'settings.security.app_lock.unavailable',
            'Set up a PIN, pattern, fingerprint, or face unlock in your device settings first.',
          ));
          return;
        }
      }
      const ok = await authenticateDevice(
        next
          ? t('settings.security.app_lock.enable_title', 'Turn on screen unlock')
          : t('settings.security.app_lock.disable_title', 'Turn off screen unlock'),
        t('settings.security.app_lock.prompt_subtitle', 'Confirm your device credentials to continue.'),
      );
      if (!ok) return;
      update('appLockEnabled', next);
      await syncNativeAppLockEnabled(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.security.app_lock.failed', 'Could not verify your device credentials.'));
    } finally {
      setLockBusy(false);
    }
  };

  const graceLabel = (seconds: AppLockGraceSeconds) => {
    if (seconds === 0) return t('settings.security.app_lock.grace_immediate', 'Immediately');
    if (seconds === 30) return t('settings.security.app_lock.grace_30s', '30 seconds');
    if (seconds === 60) return t('settings.security.app_lock.grace_1m', '1 minute');
    if (seconds === 300) return t('settings.security.app_lock.grace_5m', '5 minutes');
    return t('settings.security.app_lock.grace_15m', '15 minutes');
  };

  return (
    <View style={{ gap: spacing.xxxl }}>
      <SettingsSection title={t('settings.security.app_lock.title', 'Screen unlock')}>
        <SettingItem
          label={t('settings.security.app_lock.label', 'Require screen unlock')}
          description={t('settings.security.app_lock.description', 'Ask for your fingerprint, face, or device PIN when opening Bulwark. Notifications stay hidden on the lock screen while enabled.')}
          noBorder={!appLockEnabled}
        >
          <ToggleSwitch
            checked={appLockEnabled}
            disabled={lockBusy}
            onChange={(v) => { void toggleAppLock(v); }}
            accessibilityLabel={t('settings.security.app_lock.label', 'Require screen unlock')}
          />
        </SettingItem>
        {appLockEnabled && (
          <SettingItem
            label={t('settings.security.app_lock.grace_label', 'Lock after')}
            description={t('settings.security.app_lock.grace_description', 'How long Bulwark can stay in the background before locking again.')}
            noBorder
          >
            <Select
              value={String(appLockGraceSeconds)}
              onChange={(v) => update('appLockGraceSeconds', Number(v) as AppLockGraceSeconds)}
              options={APP_LOCK_GRACE_OPTIONS.map((seconds) => ({
                value: String(seconds),
                label: graceLabel(seconds),
              }))}
            />
          </SettingItem>
        )}
      </SettingsSection>

      <SettingsSection title={t('settings.security.screen_privacy.title', "Screen privacy")}>
        <SettingItem
          label={t('settings.security.screen_privacy.block_screenshots', "Block screenshots")}
          description={t('settings.security.screen_privacy.block_screenshots_description', "Stops screenshots and screen recordings of the app and hides its content in the recent apps view.")}
          noBorder
        >
          <ToggleSwitch checked={blockScreenshots} onChange={(v) => update('blockScreenshots', v)} />
        </SettingItem>
      </SettingsSection>
    </View>
  );
}

/**
 * A check before each request of the page: throws unless the client serves
 * the account the page shows. A switch hands the client to the next account
 * before the page follows it.
 */
function useStayInAccount(): () => void {
  const accountId = useAuthStore((s) => s.activeAccountId);
  return React.useMemo(() => stayInLogin(jmapClient, accountId), [accountId]);
}

// ── Password change ───────────────────────────────────────
// With TOTP on, Stalwart wants the current code for the change too. A change
// also ends the sign-in's tokens (checked on 0.16.27), so a token sign-in has
// to sign in again with the new password.
function PasswordChangeSection({ otpEnabled }: { otpEnabled: boolean }) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const stay = useStayInAccount();
  const [currentPwd, setCurrentPwd] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    setError(null);
    if (otpEnabled && !otpCode.trim()) { setError(t('settings.security.two_factor.code_required', "Enter the 6-digit code from your app.")); return; }
    if (newPwd.length < 8) { setError(t('settings.security.password.too_short', "New password must be at least 8 characters.")); return; }
    if (newPwd !== confirmPwd) { setError(t('settings.security.password.mismatch', "Passwords do not match.")); return; }
    setSaving(true);
    const tokenSignIn = jmapClient.usesBearerAuth;
    const accountId = useAuthStore.getState().activeAccountId;
    let failure: unknown = null;
    try {
      stay();
      await changePassword(currentPwd, newPwd, otpEnabled ? otpCode : undefined);
    } catch (err) {
      failure = err ?? new Error('Failed to change password');
    } finally {
      setSaving(false);
    }
    const outcome = passwordChangeOutcome(failure, tokenSignIn);
    if (outcome.kind === 'error') {
      setError(outcome.message || t('settings.security.password.error', "Failed to change password."));
      return;
    }
    setCurrentPwd(''); setOtpCode(''); setNewPwd(''); setConfirmPwd('');
    if (outcome.kind === 'changed') {
      Alert.alert(
        t('settings.security.password.changed_title', "Password changed"),
        t('settings.security.password.changed', "Your account password was updated."),
      );
      return;
    }
    // The change ended the session (see password-change): say so, then open
    // the sign-in to this account, filled in, instead of letting the next
    // request fail with a generic error.
    Alert.alert(
      outcome.changed
        ? t('settings.security.password.changed_title', "Password changed")
        : t('settings.security.password.session_ended_title', "Sign in again"),
      outcome.changed
        ? t('settings.security.password.changed_sign_in_again', "Your account password was updated. Sign in again with the new password.")
        : t('settings.security.password.session_ended', "Changing the password ended this session. Sign in again with your new password."),
      [{
        text: t('login.mobile.continue', 'Continue'),
        onPress: () => { if (accountId) void useAuthStore.getState().requestReauth(accountId); },
      }],
      { cancelable: false },
    );
  };

  return (
    <SettingsSection title={t('settings.security.password.title', "Password")} description={t('settings.security.password.description', "Change the password for this account.")}>
      <View style={{ gap: spacing.md }}>
        <View style={styles.pwField}>
          <Text style={styles.pwLabel}>{t('settings.security.password.current', "Current password")}</Text>
          <View style={styles.pwInputRow}>
            <Input accessibilityLabel={t('settings.security.password.current', "Current password")} value={currentPwd} onChangeText={setCurrentPwd} secureTextEntry={!showCurrent} autoCapitalize="none" containerStyle={{ flex: 1 }} />
            <Pressable style={styles.eyeBtn} onPress={() => setShowCurrent((v) => !v)} accessibilityRole="button" accessibilityLabel={t('settings.security.password.toggle_visibility', "Show or hide password")}>
              {showCurrent ? <EyeOff size={16} color={c.mutedForeground} /> : <Eye size={16} color={c.mutedForeground} />}
            </Pressable>
          </View>
        </View>

        {otpEnabled && (
          <View style={styles.pwField}>
            <Text style={styles.pwLabel}>{t('settings.security.two_factor.code', "Verification code")}</Text>
            <Input accessibilityLabel={t('settings.security.two_factor.code', "Verification code")} value={otpCode} onChangeText={setOtpCode} keyboardType="number-pad" maxLength={6} textContentType="oneTimeCode" autoComplete="one-time-code" />
          </View>
        )}

        <View style={styles.pwField}>
          <Text style={styles.pwLabel}>{t('settings.security.password.new', "New password")}</Text>
          <View style={styles.pwInputRow}>
            <Input accessibilityLabel={t('settings.security.password.new', "New password")} value={newPwd} onChangeText={setNewPwd} secureTextEntry={!showNew} autoCapitalize="none" containerStyle={{ flex: 1 }} />
            <Pressable style={styles.eyeBtn} onPress={() => setShowNew((v) => !v)} accessibilityRole="button" accessibilityLabel={t('settings.security.password.toggle_visibility', "Show or hide password")}>
              {showNew ? <EyeOff size={16} color={c.mutedForeground} /> : <Eye size={16} color={c.mutedForeground} />}
            </Pressable>
          </View>
        </View>

        <View style={styles.pwField}>
          <Text style={styles.pwLabel}>{t('settings.security.password.confirm', "Confirm password")}</Text>
          <Input accessibilityLabel={t('settings.security.password.confirm', "Confirm password")} value={confirmPwd} onChangeText={setConfirmPwd} secureTextEntry={!showNew} autoCapitalize="none" />
        </View>

        {error && <Text style={styles.errorText}>{error}</Text>}

        <View style={{ alignItems: 'flex-end' }}>
          <Button
            size="sm"
            loading={saving}
            disabled={saving || !currentPwd || !newPwd || !confirmPwd || (otpEnabled && !otpCode.trim())}
            onPress={() => { void submit(); }}
            icon={<Password size={14} color={c.primaryForeground} />}
          >
            {t('settings.security.password.change', "Change password")}
          </Button>
        </View>
      </View>
    </SettingsSection>
  );
}

// ── Display name ──────────────────────────────────────────
function DisplayNameSection({ initial, onSaved }: { initial: string; onSaved: (name: string) => void }) {
  const c = useColors();
  const t = useLocaleStore((s) => s.t);
  const stay = useStayInAccount();
  const [name, setName] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => { setName(initial); }, [initial]);

  const save = async () => {
    setSaving(true);
    try {
      stay();
      await updateDisplayName(name);
      onSaved(name);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      Alert.alert(t('settings.security.display_name.error_title', "Update failed"), err instanceof Error ? err.message : t('settings.security.display_name.error', "Failed to update display name."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingItem label={t('settings.security.display_name.label', "Display name")} description={t('settings.security.display_name.description', "The name shown on this account.")}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
        <Input accessibilityLabel={t('settings.security.display_name.label', "Display name")} value={name} onChangeText={setName} placeholder={t('settings.security.display_name.label', "Display name")} containerStyle={{ width: 150 }} />
        <Button size="sm" loading={saving} disabled={saving || name === initial} onPress={() => { void save(); }}>
          {saved ? <Check size={14} color={c.primaryForeground} /> : t('common.save', "Save")}
        </Button>
      </View>
    </SettingItem>
  );
}

// ── Two-factor authentication ─────────────────────────────
function TotpSection({ enabled, onChanged }: { enabled: boolean; onChanged: () => void }) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const stay = useStayInAccount();
  // As the page loaded: a switch puts the next account in the client.
  const [username] = useState(() => jmapClient.username);
  const [enrolment, setEnrolment] = useState<TotpEnrolment | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setEnrolment(null); setDisableOpen(false);
    setPassword(''); setOtpCode(''); setError(null);
  };

  const handleToggle = (enable: boolean) => {
    setError(''); setPassword(''); setOtpCode('');
    if (enable) {
      setEnrolment(generateTotpEnrolment(username ?? 'account'));
      setDisableOpen(false);
    } else {
      setEnrolment(null);
      setDisableOpen(true);
    }
  };

  const confirmEnable = async () => {
    if (!enrolment) return;
    if (!password) { setError(t('settings.security.two_factor.password_required', "Enter your current password.")); return; }
    if (!otpCode.trim()) { setError(t('settings.security.two_factor.code_required', "Enter the 6-digit code from your app.")); return; }
    setSaving(true);
    // An app password keeps working without a code, and so do tokens.
    const passwordSession = jmapClient.signsInWith(password);
    const accountId = useAuthStore.getState().activeAccountId;
    try {
      stay();
      await enableTotp(password, enrolment.url, otpCode.trim());
      reset();
      if (passwordSession) {
        // The server takes the bare password no longer: go on to the sign-in,
        // which asks for the code and gets tokens.
        Alert.alert(
          t('settings.security.two_factor.enabled_title', "Two-factor enabled"),
          t('settings.security.two_factor.enabled_sign_in_again', "Sign in again with your password and a code from your authenticator app."),
          [{
            text: t('login.mobile.continue', 'Continue'),
            onPress: () => { if (accountId) void useAuthStore.getState().requestReauth(accountId); },
          }],
          { cancelable: false },
        );
        return;
      }
      onChanged();
      Alert.alert(t('settings.security.two_factor.enabled_title', "Two-factor enabled"), t('settings.security.two_factor.enabled_message', "You will be asked for a code at next sign-in."));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.security.two_factor.enable_error', "Failed to enable two-factor authentication."));
    } finally {
      setSaving(false);
    }
  };

  const confirmDisable = async () => {
    if (!password) { setError(t('settings.security.two_factor.password_required', "Enter your current password.")); return; }
    if (!otpCode.trim()) { setError(t('settings.security.two_factor.code_required', "Enter the 6-digit code from your app.")); return; }
    setSaving(true);
    try {
      stay();
      await disableTotp(password, otpCode.trim());
      reset();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.security.two_factor.disable_error', "Failed to disable two-factor authentication."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={{ gap: spacing.md }}>
      <View style={styles.headerRow}>
        <Shield size={16} color={c.mutedForeground} />
        <Text style={styles.headerTitle}>{t('settings.security.two_factor.section_title', "Two-factor authentication")}</Text>
      </View>

      <SettingItem label={t('settings.security.two_factor.label', "Authenticator app")} description={t('settings.security.two_factor.description', "Require a one-time code at login.")} noBorder>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
          <ToggleSwitch checked={enabled || !!enrolment} onChange={handleToggle} disabled={saving} />
          <Text style={[styles.statusText, { color: enabled ? c.success : c.mutedForeground }]}>
            {enabled ? t('settings.security.two_factor.active', "Active") : t('settings.security.two_factor.inactive', "Inactive")}
          </Text>
        </View>
      </SettingItem>

      {enrolment && (
        <View style={styles.panel}>
          <Text style={styles.panelHint}>
            {t('settings.security.two_factor.enrol_hint', "Add this secret to your authenticator app, then enter the 6-digit code to confirm.")}
          </Text>
          <Button
            variant="outline"
            size="sm"
            icon={<ExternalLink size={14} color={c.text} />}
            onPress={() => { void Linking.openURL(enrolment.url).catch(() => Alert.alert(t('settings.security.two_factor.no_app_title', "No authenticator app"), t('settings.security.two_factor.no_app', "Could not open an authenticator app. Add the secret below manually."))); }}
          >
            {t('settings.security.two_factor.open_app', "Add to authenticator app")}
          </Button>
          <View>
            <Text style={styles.pwLabel}>{t('settings.security.two_factor.manual_secret', "Or enter this secret manually")}</Text>
            <Text selectable style={styles.secretText}>{enrolment.secretFormatted}</Text>
          </View>
          <View>
            <Text style={styles.pwLabel}>{t('settings.security.password.current', "Current password")}</Text>
            <Input accessibilityLabel={t('settings.security.password.current', "Current password")} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" />
          </View>
          <View>
            <Text style={styles.pwLabel}>{t('settings.security.two_factor.code', "Verification code")}</Text>
            <Input accessibilityLabel={t('settings.security.two_factor.code', "Verification code")} value={otpCode} onChangeText={setOtpCode} keyboardType="number-pad" maxLength={6} />
          </View>
          {error ? <Text style={styles.errorText}>{error}</Text> : null}
          <View style={styles.rowGap}>
            <Button size="sm" loading={saving} disabled={saving || !password || !otpCode} onPress={() => { void confirmEnable(); }}>
              {t('common.confirm', "Confirm")}
            </Button>
            <Button variant="ghost" size="sm" onPress={reset}>{t('common.cancel', "Cancel")}</Button>
          </View>
        </View>
      )}

      {disableOpen && (
        <View style={styles.panel}>
          <Text style={styles.panelHint}>{t('settings.security.two_factor.disable_hint_code', "Enter your password and a code from your authenticator app to turn off two-factor authentication.")}</Text>
          <Input accessibilityLabel={t('settings.security.password.current', "Current password")} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" placeholder={t('settings.security.password.current', "Current password")} />
          <Input accessibilityLabel={t('settings.security.two_factor.code', "Verification code")} value={otpCode} onChangeText={setOtpCode} keyboardType="number-pad" maxLength={6} textContentType="oneTimeCode" autoComplete="one-time-code" placeholder={t('settings.security.two_factor.code', "Verification code")} />
          {error ? <Text style={styles.errorText}>{error}</Text> : null}
          <View style={styles.rowGap}>
            <Button variant="destructive" size="sm" loading={saving} disabled={saving || !password || !otpCode.trim()} onPress={() => { void confirmDisable(); }}>
              {t('settings.security.two_factor.disable', "Disable")}
            </Button>
            <Button variant="ghost" size="sm" onPress={reset}>{t('common.cancel', "Cancel")}</Button>
          </View>
        </View>
      )}
    </View>
  );
}

// ── App passwords / API keys ──────────────────────────────
function parseIpList(raw: string): string[] {
  return raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

interface CredentialSectionProps {
  icon: typeof Smartphone;
  title: string;
  description: string;
  nameLabel: string;
  namePlaceholder: string;
  entries: AppCredentialInfo[];
  onCreate: (input: AppCredentialInput) => Promise<{ id: string; secret: string }>;
  onRemove: (id: string) => Promise<void>;
}

function CredentialSection({ icon: Icon, title, description, nameLabel, namePlaceholder, entries, onCreate, onRemove }: CredentialSectionProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const locale = useLocaleStore((s) => s.locale);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState<Date | null>(null);
  const [showPicker, setShowPicker] = useState(false);
  const [allowedIpsRaw, setAllowedIpsRaw] = useState('');
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const resetForm = () => { setName(''); setExpiry(null); setAllowedIpsRaw(''); };

  const handleAdd = async () => {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const result = await onCreate({
        description: name.trim(),
        expiresAt: expiry ? endOfDay(expiry).toISOString() : null,
        allowedIps: parseIpList(allowedIpsRaw),
      });
      setCreatedSecret(result.secret);
      resetForm();
      setShowAdd(false);
    } catch (err) {
      Alert.alert(t('settings.security.credentials.create_error', "Could not create"), err instanceof Error ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = (id: string) => {
    Alert.alert(t('settings.security.credentials.remove_title', "Remove credential?"), t('settings.security.credentials.remove_message', "Any client using it will stop working."), [
      { text: t('common.cancel', "Cancel"), style: 'cancel' },
      {
        text: t('common.remove', "Remove"),
        style: 'destructive',
        onPress: async () => {
          try {
            await onRemove(id);
          } catch (err) {
            Alert.alert(t('settings.security.credentials.remove_error', "Could not remove"), err instanceof Error ? err.message : undefined);
          }
        },
      },
    ]);
  };

  const onPickDate = (_e: DateTimePickerEvent, date?: Date) => {
    setShowPicker(false);
    if (date) setExpiry(date);
  };

  return (
    <View style={{ gap: spacing.md }}>
      <View style={styles.headerRowBetween}>
        <View style={styles.headerRow}>
          <Icon size={16} color={c.mutedForeground} />
          <Text style={styles.headerTitle}>{title}</Text>
        </View>
        <Button variant="outline" size="sm" icon={<Plus size={14} color={c.text} />} onPress={() => setShowAdd((v) => !v)}>
          {t('common.add', "Add")}
        </Button>
      </View>
      <Text style={styles.panelHint}>{description}</Text>

      {createdSecret && (
        <View style={styles.panel}>
          <Text style={styles.panelHint}>{t('settings.security.credentials.copy_now', "Copy this now. It is shown only once. Tap and hold to select.")}</Text>
          <Text selectable style={styles.secretText}>{createdSecret}</Text>
          <View style={{ alignItems: 'flex-start' }}>
            <Button variant="ghost" size="sm" onPress={() => setCreatedSecret(null)}>{t('common.done', "Done")}</Button>
          </View>
        </View>
      )}

      {showAdd && (
        <View style={styles.panel}>
          <View>
            <Text style={styles.pwLabel}>{nameLabel}</Text>
            <Input accessibilityLabel={nameLabel} value={name} onChangeText={setName} placeholder={namePlaceholder} />
          </View>
          <View>
            <Text style={styles.pwLabel}>{t('settings.security.credentials.expires', "Expires (optional)")}</Text>
            <View style={styles.rowGap}>
              <Button variant="outline" size="sm" icon={<Calendar size={14} color={c.text} />} onPress={() => setShowPicker(true)}>
                {expiry ? expiry.toLocaleDateString(intlLocale(locale)) : t('settings.security.credentials.no_expiry', "No expiry")}
              </Button>
              {expiry && (
                <Pressable style={styles.clearExpiry} onPress={() => setExpiry(null)} accessibilityRole="button" accessibilityLabel={t('settings.security.credentials.clear_expiry', "Clear expiry")}>
                  <X size={14} color={c.mutedForeground} />
                </Pressable>
              )}
            </View>
            {showPicker && (
              <DateTimePicker value={expiry ?? new Date()} mode="date" minimumDate={new Date()} onChange={onPickDate} />
            )}
          </View>
          <View>
            <Text style={styles.pwLabel}>{t('settings.security.credentials.allowed_ips', "Allowed IPs (optional)")}</Text>
            <Input accessibilityLabel={t('settings.security.credentials.allowed_ips', "Allowed IPs (optional)")} value={allowedIpsRaw} onChangeText={setAllowedIpsRaw} placeholder="1.2.3.4, 10.0.0.0/8" autoCapitalize="none" />
            <Text style={styles.fieldHint}>{t('settings.security.credentials.allowed_ips_hint', "Comma or space separated. Leave empty to allow any IP.")}</Text>
          </View>
          <View style={styles.rowGap}>
            <Button size="sm" loading={saving} disabled={saving || !name.trim()} onPress={() => { void handleAdd(); }}>{t('common.create', "Create")}</Button>
            <Button variant="ghost" size="sm" onPress={() => { setShowAdd(false); resetForm(); }}>{t('common.cancel', "Cancel")}</Button>
          </View>
        </View>
      )}

      {entries.length > 0 ? (
        <View style={{ gap: spacing.sm }}>
          {entries.map((entry) => (
            <View key={entry.id} style={styles.credRow}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.credName} numberOfLines={1}>{entry.description || entry.id}</Text>
                {entry.createdAt && (
                  <Text style={styles.credMeta}>
                    {new Date(entry.createdAt).toLocaleDateString(intlLocale(locale))}
                    {entry.expiresAt ? ` · ${t('settings.security.credentials.expires_on', 'expires {date}', { date: new Date(entry.expiresAt).toLocaleDateString(intlLocale(locale)) })}` : ''}
                  </Text>
                )}
                {entry.allowedIps.length > 0 && (
                  <View style={styles.ipWrap}>
                    {entry.allowedIps.map((ip) => (
                      <View key={ip} style={styles.ipPill}><Text style={styles.ipText}>{ip}</Text></View>
                    ))}
                  </View>
                )}
              </View>
              <Pressable style={styles.iconBtn} onPress={() => handleRemove(entry.id)} accessibilityRole="button" accessibilityLabel={t('common.remove', "Remove")}>
                <Trash2 size={16} color={c.error} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : (
        <Text style={styles.emptyText}>{t('settings.security.credentials.none', "None yet.")}</Text>
      )}
    </View>
  );
}

// ── Email client (OAuth accounts) ─────────────────────────
// Settings > Security > "Use your mail in other apps" (webmail
// components/settings/mail-apps-setup.tsx): the user name, the IMAP and SMTP
// servers with port and encryption, and the CalDAV and CardDAV addresses,
// each with a Copy button, from the mail server's autoconfig document. When
// it has none, only the user name shows, with a line saying so.
function MailAppCopyRow({ label, value, detail }: { label: string; value: string; detail?: string }) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <View style={{ gap: 4 }}>
      <Text style={styles.pwLabel}>{label}</Text>
      <View style={styles.pwInputRow}>
        <Text selectable style={[styles.secretText, { flex: 1 }]}>{value}</Text>
        <Button
          size="sm"
          variant="outline"
          accessibilityLabel={t('uxs_wording.mail_apps.copy_label', 'Copy {name}', { name: label })}
          onPress={() => { void Clipboard.setStringAsync(value).then(() => setCopied(true), () => undefined); }}
        >
          {copied ? t('settings.security.email_client.copied', 'Copied') : t('settings.security.email_client.copy', 'Copy')}
        </Button>
      </View>
      {detail ? <Text style={styles.panelHint}>{detail}</Text> : null}
    </View>
  );
}

function EmailClientSection() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const identities = useSettingsStore((s) => s.identities);
  const username = jmapClient.username ?? '';
  const serverUrl = jmapClient.serverUrl ?? '';
  // The autoconfig asks for an address; a bare login name takes the first identity's.
  const emailAddress = username.includes('@') ? username : (identities.find((i) => i.email)?.email ?? '');
  const [config, setConfig] = useState<MailClientConfig | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!serverUrl || !emailAddress) {
      setConfig(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void fetchMailClientConfig(serverUrl, emailAddress).then((result) => {
      if (cancelled) return;
      setConfig(result);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [serverUrl, emailAddress]);

  const portSecurity = (port: number, security: MailSocketSecurity) => t('uxs_wording.mail_apps.port_security', 'Port {port}, {security}', {
    port,
    security: security === 'ssl' ? t('uxs_wording.mail_apps.security_ssl', 'SSL/TLS')
      : security === 'starttls' ? t('uxs_wording.mail_apps.security_starttls', 'STARTTLS')
        : t('uxs_wording.mail_apps.security_none', 'No encryption'),
  });

  return (
    <View style={{ gap: spacing.md }}>
      <View style={styles.headerRow}>
        <PlugConnected size={16} color={c.mutedForeground} />
        <Text style={styles.headerTitle}>{t('settings.security.email_client.title', 'Use your mail in other apps')}</Text>
      </View>
      <Text style={styles.panelHint}>
        {t('settings.security.email_client.description', 'Thunderbird, Apple Mail, Outlook and phone mail apps can use these settings.')}
      </Text>
      <View style={styles.panel}>
        <MailAppCopyRow label={t('settings.security.email_client.jmap_username_label', 'User name')} value={config?.username || username} />
        {config?.imap && (
          <MailAppCopyRow label={t('uxs_wording.mail_apps.imap', 'Incoming mail (IMAP)')} value={config.imap.hostname} detail={portSecurity(config.imap.port, config.imap.security)} />
        )}
        {config?.smtp && (
          <MailAppCopyRow label={t('uxs_wording.mail_apps.smtp', 'Outgoing mail (SMTP)')} value={config.smtp.hostname} detail={portSecurity(config.smtp.port, config.smtp.security)} />
        )}
        {config?.caldav && <MailAppCopyRow label={t('uxs_wording.mail_apps.caldav', 'Calendars (CalDAV)')} value={config.caldav} />}
        {config?.carddav && <MailAppCopyRow label={t('uxs_wording.mail_apps.carddav', 'Contacts (CardDAV)')} value={config.carddav} />}
        {loading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={c.mutedForeground} />
            <Text style={styles.panelHint}>{t('uxs_wording.mail_apps.loading', 'Reading the settings from your mail server…')}</Text>
          </View>
        ) : !config ? (
          <Text style={styles.panelHint}>
            {t('uxs_wording.mail_apps.not_found', "Your mail server didn't share its server names for other apps. Ask your administrator for them.")}
          </Text>
        ) : null}
        <Text style={styles.panelHint}>
          {t('settings.security.email_client.password_instructions', 'For the password, use an app password, not your normal one. You can create one in the section below.')}
        </Text>
      </View>
    </View>
  );
}

// ── Public keys (S/MIME / PGP) ────────────────────────────
function PublicKeysSection({
  keys,
  onChanged,
}: {
  keys: PublicKeyInfo[];
  onChanged: () => Promise<void>;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const locale = useLocaleStore((s) => s.locale);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [keyText, setKeyText] = useState('');
  const stay = useStayInAccount();
  const [saving, setSaving] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const add = async () => {
    if (!name.trim() || !keyText.trim()) return;
    setSaving(true);
    try {
      stay();
      await createPublicKey({ description: name.trim(), key: keyText.trim() });
      setName(''); setKeyText(''); setShowAdd(false);
      await onChanged();
    } catch (err) {
      Alert.alert(
        t('settings.security.public_keys.add_error', 'Failed to add public key'),
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setSaving(false);
    }
  };

  const remove = (key: PublicKeyInfo) => {
    Alert.alert(
      t('settings.security.public_keys.remove_title', 'Remove public key?'),
      t('settings.security.public_keys.remove_message', 'Encryption at rest that uses this key will stop working.'),
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('common.remove', 'Remove'),
          style: 'destructive',
          onPress: async () => {
            setRemovingId(key.id);
            try {
              stay();
              await removePublicKey(key.id);
              await onChanged();
            } catch (err) {
              Alert.alert(
                t('settings.security.public_keys.remove_error', 'Failed to remove public key'),
                err instanceof Error ? err.message : undefined,
              );
            } finally {
              setRemovingId(null);
            }
          },
        },
      ],
    );
  };

  return (
    <View style={{ gap: spacing.md }}>
      <View style={styles.headerRowBetween}>
        <View style={styles.headerRow}>
          <Key size={16} color={c.mutedForeground} />
          <Text style={styles.headerTitle}>{t('settings.security.public_keys.title', 'Public keys')}</Text>
        </View>
        <Button variant="outline" size="sm" icon={<Plus size={14} color={c.text} />} onPress={() => setShowAdd((v) => !v)}>
          {t('common.add', 'Add')}
        </Button>
      </View>
      <Text style={styles.panelHint}>
        {t('settings.security.public_keys.description', 'S/MIME certificates and PGP keys stored on the server. They are used for encryption at rest.')}
      </Text>

      {showAdd && (
        <View style={styles.panel}>
          <View>
            <Text style={styles.pwLabel}>{t('settings.security.public_keys.name_label', 'Public Key name')}</Text>
            <Input accessibilityLabel={t('settings.security.public_keys.name_label', 'Public Key name')} value={name} onChangeText={setName} placeholder={t('settings.security.public_keys.name_placeholder', 'e.g. My Key')} />
          </View>
          <View>
            <Text style={styles.pwLabel}>{t('settings.security.public_keys.key_label', 'Public Key (S/MIME or PGP ASCII-armored)')}</Text>
            <Input accessibilityLabel={t('settings.security.public_keys.key_label', 'Public Key (S/MIME or PGP ASCII-armored)')}
              value={keyText}
              onChangeText={setKeyText}
              placeholder={t('settings.security.public_keys.key_placeholder', 'Paste your public key here')}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              style={{ minHeight: 120, textAlignVertical: 'top', fontFamily: 'monospace' }}
            />
          </View>
          <View style={styles.rowGap}>
            <Button size="sm" loading={saving} disabled={saving || !name.trim() || !keyText.trim()} onPress={() => { void add(); }}>
              {t('common.add', 'Add')}
            </Button>
            <Button variant="ghost" size="sm" onPress={() => { setShowAdd(false); setName(''); setKeyText(''); }}>
              {t('common.cancel', 'Cancel')}
            </Button>
          </View>
        </View>
      )}

      {keys.length > 0 ? (
        <View style={{ gap: spacing.sm }}>
          {keys.map((key) => (
            <View key={key.id} style={styles.credRow}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.credName} numberOfLines={1}>{key.description || key.id}</Text>
                <Text style={styles.credMeta} numberOfLines={2}>
                  {[
                    key.emailAddresses.join(', '),
                    key.expiresAt
                      ? t('settings.security.public_keys.expires', 'expires {date}', { date: new Date(key.expiresAt).toLocaleDateString(intlLocale(locale)) })
                      : null,
                  ].filter(Boolean).join(' · ')}
                </Text>
              </View>
              <Pressable
                style={styles.iconBtn}
                onPress={() => remove(key)}
                disabled={removingId !== null}
                accessibilityRole="button"
                accessibilityLabel={t('common.remove', 'Remove')}
              >
                {removingId === key.id
                  ? <ActivityIndicator size="small" color={c.error} />
                  : <Trash2 size={16} color={c.error} />}
              </Pressable>
            </View>
          ))}
        </View>
      ) : (
        <Text style={styles.emptyText}>{t('settings.security.public_keys.none', 'No public keys configured')}</Text>
      )}
    </View>
  );
}

// ── Encryption at rest ────────────────────────────────────
function EncryptionSection({
  info,
  keys,
  onChanged,
}: {
  info: CryptoInfo;
  keys: PublicKeyInfo[];
  onChanged: () => Promise<void>;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const stay = useStayInAccount();
  const [type, setType] = useState<EncryptionType>(info.type);
  const [keyId, setKeyId] = useState<string | null>(info.publicKeyId ?? keys[0]?.id ?? null);
  const [encryptOnAppend, setEncryptOnAppend] = useState(info.encryptOnAppend);
  const [allowSpamTraining, setAllowSpamTraining] = useState(info.allowSpamTraining);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setType(info.type);
    setKeyId(info.publicKeyId ?? keys[0]?.id ?? null);
    setEncryptOnAppend(info.encryptOnAppend);
    setAllowSpamTraining(info.allowSpamTraining);
  }, [info, keys]);

  const enabled = type !== 'Disabled';
  const dirty =
    type !== info.type
    || (enabled && keyId !== info.publicKeyId)
    || (enabled && encryptOnAppend !== info.encryptOnAppend)
    || (enabled && allowSpamTraining !== info.allowSpamTraining);

  // Stalwart 1.0.2+ has no cipher to pick: encryption is on or off.
  const dialect = encryptionDialect(info, keys);

  const save = async () => {
    setSaving(true);
    try {
      stay();
      await updateEncryptionAtRest({
        type,
        publicKeyId: keyId,
        encryptOnAppend,
        allowSpamTraining,
        headerProtection: info.headerProtection,
        dialect,
      });
      await onChanged();
      Alert.alert(
        t('settings.security.encryption.section_title', 'Encryption at Rest'),
        enabled
          ? t('settings.security.encryption.enabled_success', 'Encryption at rest enabled')
          : t('settings.security.encryption.disabled_success', 'Encryption at rest disabled'),
      );
    } catch (err) {
      Alert.alert(
        t('settings.security.encryption.error', 'Failed to update encryption settings'),
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setSaving(false);
    }
  };

  const algorithms: { value: EncryptionType; label: string }[] = [
    { value: 'Disabled', label: t('settings.security.encryption.inactive', 'Disabled') },
    { value: 'Aes128', label: 'AES-128' },
    { value: 'Aes256', label: 'AES-256' },
  ];

  return (
    <View style={{ gap: spacing.md }}>
      <View style={styles.headerRow}>
        <Lock size={16} color={c.mutedForeground} />
        <Text style={styles.headerTitle}>{t('settings.security.encryption.section_title', 'Encryption at Rest')}</Text>
      </View>
      <Text style={styles.panelHint}>
        {t('settings.security.encryption.description', 'Encrypt stored emails on the server for additional privacy')}
        {' '}
        {info.type === 'Enabled'
          ? t('settings.security.encryption.enabled', 'Encryption at rest enabled')
          : info.type !== 'Disabled'
            ? t('settings.security.encryption.active', '{type} encryption enabled', { type: info.type })
            : t('settings.security.encryption.inactive', 'Disabled')}
      </Text>
      {info.turnedOffOnServer && (
        <Text style={styles.errorText}>
          {t(
            'settings.security.encryption.turned_off_on_server',
            'Encryption at rest was on and has been turned off on the server, as the update to Stalwart 1.0.2 does. New mail is stored unencrypted until you turn it on again here.',
          )}
        </Text>
      )}

      {dialect === 'enabled' ? (
        <SettingItem label={t('settings.security.encryption.label', 'Email encryption')} noBorder>
          <ToggleSwitch checked={enabled} onChange={(on) => setType(on ? 'Enabled' : 'Disabled')} />
        </SettingItem>
      ) : (
        <View>
          <Text style={styles.pwLabel}>{t('settings.security.encryption.algorithm_label', 'Encryption Algorithm')}</Text>
          <View style={styles.rowGap}>
            {algorithms.map((opt) => (
              <Button
                key={opt.value}
                size="sm"
                variant={type === opt.value ? 'default' : 'outline'}
                onPress={() => setType(opt.value)}
              >
                {opt.label}
              </Button>
            ))}
          </View>
        </View>
      )}

      {enabled && (
        <View style={styles.panel}>
          <Text style={styles.pwLabel}>{t('settings.security.public_keys.title', 'Public keys')}</Text>
          {keys.length === 0 ? (
            <Text style={styles.errorText}>
              {t('settings.security.encryption.no_keys', 'Add a public key first. Encryption at rest needs one.')}
            </Text>
          ) : (
            <View style={{ gap: spacing.xs }}>
              {keys.map((key) => (
                <Pressable
                  key={key.id}
                  onPress={() => setKeyId(key.id)}
                  style={styles.keyChoice}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: keyId === key.id }}
                >
                  {keyId === key.id ? <Check size={14} color={c.primary} /> : <View style={{ width: 14 }} />}
                  <Text style={styles.credName} numberOfLines={1}>{key.description || key.id}</Text>
                </Pressable>
              ))}
            </View>
          )}
          <SettingItem
            label={t('settings.security.encryption.encrypt_on_append', 'Encrypt new emails on upload')}
            noBorder
          >
            <ToggleSwitch checked={encryptOnAppend} onChange={setEncryptOnAppend} />
          </SettingItem>
          <SettingItem
            label={t('settings.security.encryption.allow_spam_training', 'Allow spam training before encrypting emails')}
            noBorder
          >
            <ToggleSwitch checked={allowSpamTraining} onChange={setAllowSpamTraining} />
          </SettingItem>
        </View>
      )}

      <View style={{ alignItems: 'flex-start' }}>
        <Button
          size="sm"
          loading={saving}
          disabled={saving || !dirty || (enabled && !keyId)}
          onPress={() => { void save(); }}
        >
          {t('common.save', 'Save')}
        </Button>
      </View>
    </View>
  );
}

// ── Screen ────────────────────────────────────────────────
export function AccountSecuritySettings() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const certSupported = isClientCertSupported();
  const activeAccountId = useAuthStore((s) => s.activeAccountId);

  return (
    <View style={styles.container}>
      <ScreenPrivacySection />

      {certSupported && <ClientCertSection />}

      {/* Keyed per account: the page stays mounted through a switch, and
          nothing read or typed for one account may reach another. */}
      <AccountSecuritySection key={activeAccountId ?? 'none'} />
    </View>
  );
}

function AccountSecuritySection() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const isOAuth = jmapClient.usesBearerAuth;

  // null = still probing; false = server lacks the Stalwart extension.
  const [supported, setSupported] = useState<boolean | null>(null);
  // The server has the extension but refuses it to this sign-in: Stalwart
  // 1.0.0 to 1.0.2 with a client that isn't first-party, or a 1.0.3+ grant
  // without the `security` scope (one from before the upgrade).
  const [restricted, setRestricted] = useState(false);
  // Restricted on a server that gives these settings to a new sign-in
  // (1.0.3+ lists the `security` scope).
  const [signInFixes, setSignInFixes] = useState(false);
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  // Null until the server has answered; the page loads once it is there.
  const liveSession = useAuthStore((s) => s.session);
  // Another account is loading: the client serves that one, or none.
  const switching = useAuthStore((s) => s.isLoading);
  const signInAgain = useAuthStore((s) => s.signInAgain);
  const stay = useStayInAccount();
  const [auth, setAuth] = useState<AuthInfo | null>(null);
  const t = useLocaleStore((s) => s.t);
  const [displayName, setDisplayName] = useState('');
  const [crypto, setCrypto] = useState<CryptoInfo | null>(null);
  const [publicKeys, setPublicKeys] = useState<PublicKeyInfo[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  // The password + TOTP sign-in holds tokens, yet the password is the user's
  // to change and TOTP theirs to turn off; that is the only way in with TOTP on.
  const [passwordSignIn, setPasswordSignIn] = useState(!isOAuth);

  /** A read for this page, dropped when the client went to another account meanwhile. */
  const read = useCallback(async <T,>(fetch: () => Promise<T>): Promise<T> => {
    stay();
    const result = await fetch();
    stay();
    return result;
  }, [stay]);

  useEffect(() => {
    if (switching) return;
    let cancelled = false;
    void signedInWithPassword().then((yes) => { if (!cancelled) setPasswordSignIn(yes); });
    return () => { cancelled = true; };
  }, [isOAuth, switching]);

  const reloadCrypto = useCallback(async () => {
    const [info, keys] = await Promise.allSettled([read(fetchCryptoInfo), read(fetchPublicKeys)]);
    if (info.status === 'fulfilled') setCrypto(info.value);
    if (keys.status === 'fulfilled') setPublicKeys(keys.value);
  }, [read]);

  const reloadAuth = useCallback(async () => {
    try {
      setAuth(await read(fetchAuthInfo));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : t('settings.security.load_error', 'Failed to load security settings.'));
    }
  }, [read, t]);

  useEffect(() => {
    if (switching) return;
    let cancelled = false;
    if (!jmapClient.currentSession) {
      // A page that has loaded keeps what it shows while the session is renewed.
      setOffline(true);
      setSupported((known) => known ?? false);
      return;
    }
    setOffline(false);
    setLoadError(null);
    if (!isStalwartSupported()) {
      // Stalwart 1.0 hides its extension from the client the app registered.
      if (isLimitedStalwartSignIn()) {
        setSupported(true);
        setRestricted(true);
        return;
      }
      setSupported(false);
      return;
    }
    setSupported(true);
    setRestricted(false);

    (async () => {
      try {
        const authInfo = await read(fetchAuthInfo);
        if (cancelled) return;
        setAuth(authInfo);
        if (!isOAuth) {
          // Principal + crypto only matter for password accounts; failures are
          // non-fatal (e.g. a non-admin principal read is forbidden).
          const [principal] = await Promise.allSettled([read(fetchPrincipal), reloadCrypto()]);
          if (cancelled) return;
          if (principal.status === 'fulfilled') setDisplayName(principal.value.displayName);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof AccountSecurityForbiddenError) {
          setRestricted(true);
          return;
        }
        setLoadError(err instanceof Error ? err.message : t('settings.security.load_error', 'Failed to load security settings.'));
      }
    })();

    return () => { cancelled = true; };
  }, [isOAuth, read, reloadCrypto, t, liveSession, switching]);

  useEffect(() => {
    if (!restricted) { setSignInFixes(false); return; }
    let cancelled = false;
    void serverOffersSecurityScope().then((yes) => { if (!cancelled) setSignInFixes(yes); });
    return () => { cancelled = true; };
  }, [restricted]);

  return (
    <>
      {supported === null && (
        <View style={styles.loadingRow}>
          <ActivityIndicator color={c.mutedForeground} />
          <Text style={styles.panelHint}>{t('settings.security.detecting', "Detecting server features…")}</Text>
        </View>
      )}

      {supported === false && (
        <SettingsSection
          title={t('settings.security.title', 'Account Security')}
          description={t('settings.security.description', 'Manage your password, two-factor authentication, and security settings')}
        >
          <Text style={styles.emptyText}>
            {offline
              ? t('settings.security.offline', 'You are offline. Account security settings need a live connection to the server.')
              : t('settings.security.not_supported', 'Account security management requires a Stalwart server. These features are not available for this account.')}
          </Text>
        </SettingsSection>
      )}

      {supported && restricted && (
        <SettingsSection
          title={t('settings.security.title', 'Account Security')}
          description={t('settings.security.description', 'Manage your password, two-factor authentication, and security settings')}
        >
          {signInFixes ? (
            <View style={{ gap: spacing.md, alignItems: 'flex-start' }}>
              <Text style={styles.emptyText}>
                {t('settings.security.restricted_sign_in_again', 'Bulwark signed in before your server let apps manage these settings. Sign in again to manage the password, two-factor sign-in, app passwords and API keys here.')}
              </Text>
              {activeAccountId ? (
                <Button size="sm" onPress={() => { void signInAgain(activeAccountId); }}>
                  {t('sidebar.account_sign_in_again', 'Sign in again')}
                </Button>
              ) : null}
            </View>
          ) : (
            <Text style={styles.emptyText}>
              {t('settings.security.restricted', "Your server lets only apps its administrator approved change the password, two-factor sign-in, app passwords and API keys. Bulwark signed in without that approval, so mail, contacts, calendars and files work, but these settings don't. Change them in your server's web interface or the Bulwark webmail.")}
            </Text>
          )}
        </SettingsSection>
      )}

      {supported && !restricted && (
        <SettingsSection
          title={t('settings.security.title', 'Account Security')}
          description={t('settings.security.description', 'Manage your password, two-factor authentication, and security settings')}
        >
          <View style={{ gap: spacing.xxxl }}>
            {loadError ? <Text style={styles.errorText}>{loadError}</Text> : null}

            {passwordSignIn && <PasswordChangeSection otpEnabled={!!auth?.otpEnabled} />}
            {!isOAuth && <DisplayNameSection initial={displayName} onSaved={setDisplayName} />}
            {passwordSignIn && <TotpSection enabled={!!auth?.otpEnabled} onChanged={() => { void reloadAuth(); }} />}

            <EmailClientSection />

            <CredentialSection
              icon={Password}
              title={t('settings.security.app_passwords.title', "App Passwords")}
              description={t('settings.security.app_passwords.description', "Generate passwords for other mail clients that can't do interactive login.")}
              nameLabel={t('settings.security.app_passwords.name_label', "Name")}
              namePlaceholder={t('settings.security.app_passwords.name_placeholder', "e.g. Thunderbird laptop")}
              entries={auth?.appPasswords ?? []}
              onCreate={async (input) => { stay(); const r = await createAppPassword(input); await reloadAuth(); return r; }}
              onRemove={async (id) => { stay(); await removeAppPassword(id); await reloadAuth(); }}
            />

            <CredentialSection
              icon={KeyRound}
              title={t('settings.security.api_keys.title', "API Keys")}
              description={t('settings.security.api_keys.description', "Create API keys for scripts and integrations that talk to the server directly")}
              nameLabel={t('settings.security.api_keys.name_label', "Key Name")}
              namePlaceholder={t('settings.security.api_keys.name_placeholder', "e.g. Backup script, CI runner")}
              entries={auth?.apiKeys ?? []}
              onCreate={async (input) => { stay(); const r = await createApiKey(input); await reloadAuth(); return r; }}
              onRemove={async (id) => { stay(); await removeApiKey(id); await reloadAuth(); }}
            />

            <MaskedAddressesSection />

            {!isOAuth && (
              <>
                <PublicKeysSection keys={publicKeys} onChanged={reloadCrypto} />
                {crypto && <EncryptionSection info={crypto} keys={publicKeys} onChanged={reloadCrypto} />}
              </>
            )}
          </View>
        </SettingsSection>
      )}
    </>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    container: { gap: spacing.xxxl },
    rowGap: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap', alignItems: 'center' },
    loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.lg },

    headerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    headerRowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    headerTitle: { ...typography.bodyMedium, color: c.text },

    statusText: { ...typography.caption, fontWeight: '500' },

    pwField: { gap: 4 },
    pwLabel: { ...typography.caption, color: c.mutedForeground, marginBottom: 4 },
    pwInputRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    eyeBtn: { padding: spacing.sm },
    fieldHint: { ...typography.caption, color: c.mutedForeground, marginTop: 4, fontSize: 11 },
    errorText: { ...typography.caption, color: c.error },

    panel: {
      gap: spacing.md,
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: c.muted,
    },
    panelHint: { ...typography.caption, color: c.mutedForeground },
    secretText: {
      ...typography.body,
      fontFamily: 'monospace',
      color: c.text,
      backgroundColor: c.background,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: radius.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    clearExpiry: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },

    credRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: spacing.md,
      padding: spacing.md,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
    },
    credName: { ...typography.bodyMedium, color: c.text },
    credMeta: { ...typography.caption, color: c.mutedForeground, marginTop: 2 },
    ipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 4 },
    ipPill: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.xs, backgroundColor: c.background, borderWidth: 1, borderColor: c.border },
    ipText: { fontSize: 10, fontFamily: 'monospace', color: c.mutedForeground },
    iconBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
    keyChoice: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: 6 },
    emptyText: { ...typography.caption, color: c.mutedForeground, fontStyle: 'italic' },

    // TLS client cert
    certRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md, paddingVertical: spacing.md },
    certStatus: { ...typography.bodyMedium, color: c.text },
    certHint: { ...typography.caption, color: c.mutedForeground, marginTop: 4 },
  });
}
