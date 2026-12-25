import { NativeModules } from 'react-native';

export const APP_LOCK_GRACE_OPTIONS = [0, 30, 60, 300, 900] as const;
export type AppLockGraceSeconds = (typeof APP_LOCK_GRACE_OPTIONS)[number];

export interface AppLockAvailability {
  available: boolean;
  hasBiometric: boolean;
  hasDeviceCredential: boolean;
}

interface BulwarkAppLockNative {
  initialAppLockEnabled?: boolean;
  isAvailable(): Promise<AppLockAvailability>;
  authenticate(title: string, subtitle: string): Promise<boolean>;
  setAppLockEnabled(enabled: boolean): Promise<void>;
}

let activeAuthCount = 0;
let lastAuthEndedAt = 0;
const AUTH_DISMISS_GRACE_MS = 1000;

function nativeModule(): BulwarkAppLockNative | null {
  const mod = NativeModules?.BulwarkAppLock as Partial<BulwarkAppLockNative> | undefined;
  if (!mod || typeof mod.isAvailable !== 'function' || typeof mod.authenticate !== 'function') {
    return null;
  }
  return mod as BulwarkAppLockNative;
}

/**
 * Whether returning from the background should lock the app again.
 * A backward clock jump locks conservatively when a grace window is set.
 */
export function shouldLockAfterBackground(
  enabled: boolean,
  graceSeconds: number,
  backgroundedAt: number | null,
  now: number,
): boolean {
  if (!enabled || backgroundedAt === null) return false;
  if (graceSeconds <= 0) return true;
  if (now < backgroundedAt) return true;
  return now - backgroundedAt >= graceSeconds * 1000;
}

export async function isAppLockAvailable(): Promise<AppLockAvailability> {
  const mod = nativeModule();
  if (!mod) return { available: false, hasBiometric: false, hasDeviceCredential: false };
  try {
    const result = await mod.isAvailable();
    return {
      available: !!result?.available,
      hasBiometric: !!result?.hasBiometric,
      hasDeviceCredential: !!result?.hasDeviceCredential,
    };
  } catch {
    return { available: false, hasBiometric: false, hasDeviceCredential: false };
  }
}

export function getInitialAppLockEnabled(): boolean {
  return Boolean(nativeModule()?.initialAppLockEnabled);
}

export function isDeviceAuthInProgress(now = Date.now()): boolean {
  return activeAuthCount > 0 || (lastAuthEndedAt > 0 && now - lastAuthEndedAt < AUTH_DISMISS_GRACE_MS);
}

/** Whether a device credential prompt is open right now. */
export function isDevicePromptOpen(): boolean {
  return activeAuthCount > 0;
}

/**
 * Whether an app state change means the user leaves the app. An open prompt
 * takes the app out of the foreground itself, and iOS can still report
 * 'inactive' while the prompt closes; 'background' after that is the user.
 */
export function isLeavingApp(next: string, now = Date.now()): boolean {
  if (next === 'active' || isDevicePromptOpen()) return false;
  return next === 'background' || !isDeviceAuthInProgress(now);
}

export async function authenticateDevice(title: string, subtitle: string): Promise<boolean> {
  const mod = nativeModule();
  if (!mod) return false;
  activeAuthCount += 1;
  try {
    return await mod.authenticate(title, subtitle);
  } finally {
    activeAuthCount = Math.max(0, activeAuthCount - 1);
    lastAuthEndedAt = Date.now();
  }
}

export function resetDeviceAuthStateForTest(): void {
  activeAuthCount = 0;
  lastAuthEndedAt = 0;
}

/** Keep the native lock flag in sync so Android redacts lock-screen mail notifications. */
export async function syncNativeAppLockEnabled(enabled: boolean): Promise<void> {
  const mod = nativeModule();
  if (!mod || typeof mod.setAppLockEnabled !== 'function') return;
  try {
    await mod.setAppLockEnabled(enabled);
  } catch {
    // Non-fatal: the in-app lock gate still enforces appLockEnabled.
  }
}
