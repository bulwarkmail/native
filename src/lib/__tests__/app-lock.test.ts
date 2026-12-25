import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeModules } from 'react-native';
import {
  authenticateDevice,
  getInitialAppLockEnabled,
  isAppLockAvailable,
  isDeviceAuthInProgress,
  isLeavingApp,
  resetDeviceAuthStateForTest,
  shouldLockAfterBackground,
  syncNativeAppLockEnabled,
} from '../app-lock';
import { DEVICE_LOCAL_KEYS, SYNCED_SETTING_KEYS, useSettingsStore } from '../../stores/settings-store';

describe('app lock (#203)', () => {
  beforeEach(() => {
    useSettingsStore.getState().reset();
    resetDeviceAuthStateForTest();
    delete (NativeModules as Record<string, unknown>).BulwarkAppLock;
  });

  it('keeps lock settings device-local with safe defaults', () => {
    const state = useSettingsStore.getState();
    expect(state.appLockEnabled).toBe(false);
    expect(state.appLockGraceSeconds).toBe(0);
    expect(DEVICE_LOCAL_KEYS.has('appLockEnabled')).toBe(true);
    expect(DEVICE_LOCAL_KEYS.has('appLockGraceSeconds')).toBe(true);
    expect(SYNCED_SETTING_KEYS).not.toContain('appLockEnabled');
    expect(SYNCED_SETTING_KEYS).not.toContain('appLockGraceSeconds');
  });

  it('decides when to re-lock after returning from the background', () => {
    expect(shouldLockAfterBackground(false, 0, 1000, 999999)).toBe(false);
    expect(shouldLockAfterBackground(true, 0, null, 1000)).toBe(false);
    expect(shouldLockAfterBackground(true, 0, 1000, 1000)).toBe(true);
    expect(shouldLockAfterBackground(true, 30, 1000, 30_999)).toBe(false);
    expect(shouldLockAfterBackground(true, 30, 1000, 31_000)).toBe(true);
    expect(shouldLockAfterBackground(true, 300, 50_000, 49_000)).toBe(true);
  });

  it('falls back cleanly when the native module is absent and delegates when present', async () => {
    expect(await isAppLockAvailable()).toEqual({
      available: false,
      hasBiometric: false,
      hasDeviceCredential: false,
    });
    expect(await authenticateDevice('Unlock', 'Confirm')).toBe(false);
    await expect(syncNativeAppLockEnabled(true)).resolves.toBeUndefined();

    const isAvailable = vi.fn().mockResolvedValue({ available: true, hasBiometric: true, hasDeviceCredential: true });
    const authenticate = vi.fn().mockResolvedValue(true);
    const setAppLockEnabled = vi.fn().mockResolvedValue(undefined);
    (NativeModules as Record<string, unknown>).BulwarkAppLock = { isAvailable, authenticate, setAppLockEnabled };

    expect(await isAppLockAvailable()).toEqual({
      available: true,
      hasBiometric: true,
      hasDeviceCredential: true,
    });
    expect(await authenticateDevice('Unlock', 'Confirm')).toBe(true);
    await syncNativeAppLockEnabled(true);
    expect(setAppLockEnabled).toHaveBeenCalledWith(true);
  });

  it('reads initial native lock state and tracks active auth prompts', async () => {
    expect(getInitialAppLockEnabled()).toBe(false);
    expect(isDeviceAuthInProgress(1000)).toBe(false);

    let finishAuth!: (value: boolean) => void;
    const authenticate = vi.fn().mockImplementation(() => new Promise<boolean>((resolve) => {
      finishAuth = resolve;
    }));
    (NativeModules as Record<string, unknown>).BulwarkAppLock = {
      initialAppLockEnabled: true,
      isAvailable: vi.fn(),
      authenticate,
      setAppLockEnabled: vi.fn(),
    };

    expect(getInitialAppLockEnabled()).toBe(true);
    const pending = authenticateDevice('Unlock', 'Confirm');
    expect(isDeviceAuthInProgress(Date.now())).toBe(true);
    finishAuth(true);
    expect(await pending).toBe(true);
    const endedAt = Date.now();
    expect(isDeviceAuthInProgress(endedAt + 500)).toBe(true);
    expect(isDeviceAuthInProgress(endedAt + 1500)).toBe(false);
  });

  it('counts going to the background right after unlocking as leaving the app', async () => {
    let finishAuth!: (value: boolean) => void;
    (NativeModules as Record<string, unknown>).BulwarkAppLock = {
      isAvailable: vi.fn(),
      authenticate: () => new Promise<boolean>((resolve) => { finishAuth = resolve; }),
    };
    const pending = authenticateDevice('Unlock', 'Confirm');
    expect(isLeavingApp('background')).toBe(false);
    finishAuth(true);
    await pending;
    const now = Date.now();
    expect(isLeavingApp('background', now + 300)).toBe(true);
    expect(isLeavingApp('inactive', now + 300)).toBe(false);
    expect(isLeavingApp('inactive', now + 1500)).toBe(true);
  });
});
