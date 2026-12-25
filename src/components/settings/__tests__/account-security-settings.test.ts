import React, { createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => (await import('../../email/structured-mail/__tests__/render-native')).reactNativeMock());
vi.mock('@react-native-community/datetimepicker', () => ({ default: 'DateTimePicker' }));
vi.mock('../../icons', () => Object.fromEntries([
  'Key', 'Smartphone', 'Lock', 'Eye', 'EyeOff', 'Trash2', 'Plus', 'Shield', 'Check', 'ExternalLink', 'Calendar', 'X',
  'KeyRound', 'Password', 'PlugConnected', 'Certificate',
].map((name) => [name, name])));
vi.mock('../settings-section', () => ({
  SettingsSection: 'SettingsSection', SettingItem: 'SettingItem', Select: 'Select', ToggleSwitch: 'ToggleSwitch',
}));
vi.mock('../MaskedAddressesSection', () => ({ MaskedAddressesSection: 'MaskedAddressesSection' }));
vi.mock('../../Input', () => ({ default: 'Input' }));
vi.mock('../../Button', () => ({ default: 'Button' }));
vi.mock('../../../theme/colors', () => ({ useColors: () => ({}) }));
vi.mock('../../../lib/app-lock', () => ({
  APP_LOCK_GRACE_OPTIONS: [], authenticateDevice: vi.fn(), isAppLockAvailable: vi.fn(), syncNativeAppLockEnabled: vi.fn(),
}));
vi.mock('../../../lib/client-cert', () => ({
  isClientCertSupported: () => false, clearClientCertAlias: vi.fn(), getClientCertAlias: vi.fn(), pickClientCertAlias: vi.fn(),
}));
vi.mock('../../../lib/totp', () => ({ generateTotpEnrolment: vi.fn() }));
vi.mock('../../../lib/mail-client-config', () => ({ fetchMailClientConfig: vi.fn(async () => null) }));
vi.mock('../../../stores/toast-store', () => ({ toast: { error: vi.fn() } }));
vi.mock('../../../stores/locale-store', () => {
  const state = { t: (key: string, fallback?: string) => fallback ?? key, locale: 'en' };
  return { useLocaleStore: (select: (s: typeof state) => unknown) => select(state) };
});
vi.mock('../../../stores/settings-store', () => {
  const state = { identities: [] };
  return { useSettingsStore: (select: (s: typeof state) => unknown) => select(state) };
});
vi.mock('../../../stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ activeAccountId: 'a@one.example', session: null, signInAgain: vi.fn() })) };
});
const client = vi.hoisted(() => ({
  currentSession: null as object | null,
  usesBearerAuth: false,
  isConnected: true,
  username: 'a',
  serverUrl: 'https://one.example',
}));
vi.mock('../../../api/jmap-client', () => ({ jmapClient: client }));
vi.mock('../../../api/account-security', () => ({
  AccountSecurityForbiddenError: class extends Error {},
  isLimitedStalwartSignIn: () => false,
  isStalwartSupported: () => client.currentSession !== null,
  signedInWithPassword: vi.fn(async () => true),
  serverOffersSecurityScope: vi.fn(async () => false),
  fetchAuthInfo: vi.fn(async () => ({
    otpEnabled: false,
    appPasswords: [{ id: '1', description: 'Laptop', createdAt: null, expiresAt: null, allowedIps: [] }],
    apiKeys: [],
  })),
  fetchCryptoInfo: vi.fn(async () => { throw new Error('none'); }),
  fetchPublicKeys: vi.fn(async () => []),
  fetchPrincipal: vi.fn(async () => ({ displayName: 'A', emails: [], quota: 0, roles: [] })),
  encryptionDialect: vi.fn(),
  createPublicKey: vi.fn(), removePublicKey: vi.fn(), updateEncryptionAtRest: vi.fn(), changePassword: vi.fn(),
  updateDisplayName: vi.fn(), enableTotp: vi.fn(), disableTotp: vi.fn(), createAppPassword: vi.fn(),
  removeAppPassword: vi.fn(), createApiKey: vi.fn(), removeApiKey: vi.fn(),
}));

import { render, renderHook, textOf, unmountAllHooks, waitFor } from '../../email/structured-mail/__tests__/render-native';
import { AccountSecuritySettings } from '../AccountSecuritySettings';
import { useAuthStore } from '../../../stores/auth-store';

type Element = React.ReactElement<{ children?: React.ReactNode }>;

/** The part of the page that belongs to the account: its one keyed child. */
function accountPart(page: Element): Element {
  const parts = [page.props.children].flat().filter((child): child is Element => React.isValidElement(child) && child.key !== null);
  expect(parts).toHaveLength(1);
  return parts[0];
}

const setAuth = (patch: object) => useAuthStore.setState(patch as never);

beforeEach(() => {
  client.currentSession = null;
  setAuth({ activeAccountId: 'a@one.example', session: null });
});
afterEach(() => unmountAllHooks());

describe('the account settings on the Security page', () => {
  it('start afresh for the account switched to', () => {
    const page = renderHook(() => AccountSecuritySettings() as Element);
    const before = accountPart(page.current).key;
    setAuth({ activeAccountId: 'b@two.example' });
    expect(accountPart(page.current).key).not.toBe(before);
  });

  it('load once the session is there', async () => {
    const Part = accountPart(renderHook(() => AccountSecuritySettings() as Element).current).type as () => Element;
    const part = renderHook(() => Part());
    const text = () => textOf(render(createElement(Fragment, null, part.current)));
    expect(text()).toContain('You are offline');

    client.currentSession = {};
    setAuth({ session: {} });
    await waitFor(() => expect(text()).toContain('Laptop'));
    expect(text()).not.toContain('You are offline');
  });
});
