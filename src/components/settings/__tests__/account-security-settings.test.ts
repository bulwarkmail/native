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
vi.mock('../../../lib/totp', () => ({ generateTotpEnrolment: () => ({ url: 'otpauth://totp/a', secretFormatted: 'ABCD' }) }));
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
  return { useAuthStore: create(() => ({ activeAccountId: 'a@one.example', session: null, isLoading: false, signInAgain: vi.fn(), requestReauth: vi.fn() })) };
});
const client = vi.hoisted(() => ({
  currentSession: null as object | null,
  usesBearerAuth: false,
  signsInWith: (password: string) => password === 'signed-in-with',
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

import { Alert } from 'react-native';
import { byLabel, findAll, render, renderHook, textOf, unmountAllHooks, waitFor } from '../../email/structured-mail/__tests__/render-native';
import { AccountSecuritySettings } from '../AccountSecuritySettings';
import { useAuthStore } from '../../../stores/auth-store';
import { enableTotp, fetchAuthInfo, removeAppPassword } from '../../../api/account-security';

type Element = React.ReactElement<{ children?: React.ReactNode }>;

/** The part of the page that belongs to the account: its one keyed child. */
function accountPart(page: Element): Element {
  const parts = [page.props.children].flat().filter((child): child is Element => React.isValidElement(child) && child.key !== null);
  expect(parts).toHaveLength(1);
  return parts[0];
}

/** The element of a section of the page, by its component's name. */
function section(node: React.ReactNode, name: string): Element | null {
  for (const child of [node].flat(5)) {
    if (!React.isValidElement(child)) continue;
    const element = child as Element;
    if ((element.type as { name?: string }).name === name) return element;
    const found = section(element.props.children, name);
    if (found) return found;
  }
  return null;
}

function openAccountPart() {
  const Part = accountPart(renderHook(() => AccountSecuritySettings() as Element).current).type as () => Element;
  const part = renderHook(() => Part());
  const tree = () => render(createElement(Fragment, null, part.current));
  return { part, tree, text: () => textOf(tree()) };
}

const setAuth = (patch: object) => useAuthStore.setState(patch as never);

beforeEach(() => {
  Object.assign(client, { currentSession: null, username: 'a', serverUrl: 'https://one.example' });
  setAuth({ activeAccountId: 'a@one.example', session: null, isLoading: false });
  vi.mocked(fetchAuthInfo).mockClear();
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
    const { text } = openAccountPart();
    expect(text()).toContain('You are offline');

    client.currentSession = {};
    setAuth({ session: {} });
    await waitFor(() => expect(text()).toContain('Laptop'));
    expect(text()).not.toContain('You are offline');
  });

  it('wait for a switch under way, and load when it failed', async () => {
    Object.assign(client, { currentSession: {}, username: 'b', serverUrl: 'https://two.example' });
    setAuth({ session: {}, isLoading: true });
    const { text } = openAccountPart();
    expect(fetchAuthInfo).not.toHaveBeenCalled();
    expect(text()).not.toContain('You are offline');

    Object.assign(client, { username: 'a', serverUrl: 'https://one.example' });
    setAuth({ isLoading: false });
    await waitFor(() => expect(text()).toContain('Laptop'));
  });

  it('change nothing in the account the client went on to', async () => {
    client.currentSession = {};
    setAuth({ session: {} });
    const { tree, text } = openAccountPart();
    await waitFor(() => expect(text()).toContain('Laptop'));
    const remove = async () => {
      vi.mocked(Alert.alert).mockClear();
      byLabel(tree(), 'Remove')[0].props.onPress();
      await vi.mocked(Alert.alert).mock.calls[0][2]![1].onPress!();
    };

    Object.assign(client, { username: 'b', serverUrl: 'https://two.example' });
    await remove();
    expect(removeAppPassword).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenLastCalledWith('Could not remove', expect.any(String));

    Object.assign(client, { username: 'a', serverUrl: 'https://one.example' });
    await remove();
    expect(removeAppPassword).toHaveBeenCalledWith('1');
  });

  it.each([
    ['the account password', 'signed-in-with', true],
    ['an app password', 'account-password', false],
  ])('ask for a new sign-in after two-factor is turned on in a session on %s', async (_session, password, asks) => {
    client.currentSession = {};
    setAuth({ session: {} });
    const { part, text } = openAccountPart();
    await waitFor(() => expect(text()).toContain('Laptop'));
    const totp = section(part.current, 'TotpSection')!;
    const hook = renderHook(() => (totp.type as (props: object) => Element)(totp.props));
    const tree = () => render(hook.current);
    vi.mocked(Alert.alert).mockClear();
    vi.mocked(enableTotp).mockClear();

    findAll(tree(), (n) => n.type === 'ToggleSwitch')[0].props.onChange(true);
    byLabel(tree(), 'Current password')[0].props.onChangeText(password);
    byLabel(tree(), 'Verification code')[0].props.onChangeText('123456');
    findAll(tree(), (n) => n.type === 'Button' && textOf(n) === 'Confirm')[0].props.onPress();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledTimes(1));
    expect(enableTotp).toHaveBeenCalledWith(password, 'otpauth://totp/a', '123456');

    const [, message, buttons] = vi.mocked(Alert.alert).mock.calls[0];
    expect(message).toContain(asks ? 'Sign in again' : 'at next sign-in');
    buttons?.[0].onPress?.();
    const { requestReauth } = useAuthStore.getState();
    if (asks) expect(requestReauth).toHaveBeenCalledWith('a@one.example');
    else expect(buttons).toBeUndefined();
  });
});
