import React from 'react';
import { AppState, Modal, StyleSheet, Text, View, type AppStateStatus } from 'react-native';
import { Lock } from './icons';
import Button from './Button';
import { MODAL_ORIENTATIONS } from '../lib/modal-orientations';
import {
  authenticateDevice,
  getInitialAppLockEnabled,
  isDeviceAuthInProgress,
  isDevicePromptOpen,
  isLeavingApp,
  shouldLockAfterBackground,
  syncNativeAppLockEnabled,
} from '../lib/app-lock';
import { useSettingsStore } from '../stores/settings-store';
import { useLocaleStore } from '../stores/locale-store';
import { useColors } from '../theme/colors';
import { spacing, typography, type ThemePalette } from '../theme/tokens';

/**
 * Full-screen device-credential lock gate (#203). Uses a native Modal so it
 * covers every screen and open sheet, and raises an opaque cover while inactive
 * so app-switcher snapshots never expose mail content.
 */
export function AppLockGate() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const hydrated = useSettingsStore((s) => s.hydrated);
  const appLockEnabled = useSettingsStore((s) => s.appLockEnabled);
  const appLockGraceSeconds = useSettingsStore((s) => s.appLockGraceSeconds);

  const [locked, setLocked] = React.useState(() => getInitialAppLockEnabled());
  const [privacyCover, setPrivacyCover] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [unlocking, setUnlocking] = React.useState(false);

  const lockedRef = React.useRef(locked);
  lockedRef.current = locked;
  const initializedRef = React.useRef(false);
  const backgroundedAtRef = React.useRef<number | null>(null);
  const authenticatingRef = React.useRef(false);
  const appStateRef = React.useRef<AppStateStatus>(AppState.currentState);

  const promptUnlock = React.useCallback(async () => {
    if (authenticatingRef.current) return;
    authenticatingRef.current = true;
    setUnlocking(true);
    setError(null);
    try {
      const ok = await authenticateDevice(
        t('settings.security.app_lock.prompt_title', 'Unlock Bulwark'),
        t('settings.security.app_lock.prompt_subtitle', 'Confirm your device credentials to continue.'),
      );
      if (ok) {
        backgroundedAtRef.current = null;
        setLocked(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.security.app_lock.failed', 'Could not verify your device credentials.'));
    } finally {
      authenticatingRef.current = false;
      setUnlocking(false);
    }
  }, [t]);

  React.useEffect(() => {
    if (!hydrated) return;
    void syncNativeAppLockEnabled(appLockEnabled);
    if (!appLockEnabled) {
      initializedRef.current = true;
      backgroundedAtRef.current = null;
      setLocked(false);
      setPrivacyCover(false);
      setError(null);
      return;
    }
    if (!initializedRef.current) {
      initializedRef.current = true;
      setLocked(true);
      void promptUnlock();
    }
  }, [hydrated, appLockEnabled, promptUnlock]);

  React.useEffect(() => {
    if (!hydrated || !appLockEnabled) return undefined;
    const sub = AppState.addEventListener('change', (next) => {
      const prev = appStateRef.current;
      appStateRef.current = next;
      if (next !== 'active') {
        if (!authenticatingRef.current && isLeavingApp(next)) {
          if (backgroundedAtRef.current === null) backgroundedAtRef.current = Date.now();
          setPrivacyCover(true);
        }
        return;
      }
      if (prev !== 'active') {
        setPrivacyCover(false);
        if (authenticatingRef.current || isDevicePromptOpen()) return;
        // Still locked: the prompt was just dismissed, so it isn't opened again at once.
        if (lockedRef.current && isDeviceAuthInProgress()) return;
        const mustLock = shouldLockAfterBackground(appLockEnabled, appLockGraceSeconds, backgroundedAtRef.current, Date.now());
        if (mustLock) {
          setLocked(true);
          void promptUnlock();
        } else {
          backgroundedAtRef.current = null;
        }
      }
    });
    return () => sub.remove();
  }, [hydrated, appLockEnabled, appLockGraceSeconds, promptUnlock]);

  if (!locked && !privacyCover) return null;

  return (
    <Modal
      visible
      transparent={false}
      animationType="none"
      statusBarTranslucent
      supportedOrientations={MODAL_ORIENTATIONS}
      onRequestClose={() => undefined}
    >
      <View style={styles.screen} testID="app-lock-gate">
        {locked && (
          <View style={styles.content}>
            <Lock size={32} color={c.text} />
            <Text style={styles.title}>{t('settings.security.app_lock.locked_title', 'Bulwark is locked')}</Text>
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <Button
              size="lg"
              disabled={unlocking}
              onPress={() => { void promptUnlock(); }}
            >
              {t('settings.security.app_lock.unlock', 'Unlock')}
            </Button>
          </View>
        )}
      </View>
    </Modal>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: c.background,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.xxxl,
    },
    content: {
      alignItems: 'center',
      gap: spacing.xl,
      maxWidth: 320,
    },
    title: {
      ...typography.h2,
      color: c.text,
      textAlign: 'center',
    },
    error: {
      ...typography.caption,
      color: c.error,
      textAlign: 'center',
    },
  });
}
