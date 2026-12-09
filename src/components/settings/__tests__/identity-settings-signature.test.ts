import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('react-native', () => ({
  NativeModules: {}, Linking: { openURL: async () => undefined },
  NativeEventEmitter: class { addListener() { return { remove: () => undefined }; } removeAllListeners() {} },
  Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove: () => undefined }) },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  View: 'View', Text: 'Text', TextInput: 'TextInput', Pressable: 'Pressable', ActivityIndicator: 'ActivityIndicator',
  Modal: 'Modal', ScrollView: 'ScrollView',
  StyleSheet: { create: (s: unknown) => s },
  Alert: { alert: vi.fn() },
  Platform: { OS: 'android', select: (s: any) => s.android ?? s.default },
}));
vi.mock('lucide-react-native', () => ({ Plus: 'Plus', Star: 'Star', Trash2: 'Trash2', X: 'X' }));
vi.mock('../../../theme/colors', () => ({ useColors: () => new Proxy({}, { get: () => '#000' }) }));
vi.mock('../../../api/identity', () => ({
  createIdentity: vi.fn(), deleteIdentity: vi.fn(), updateIdentity: vi.fn(),
}));

import { Alert } from 'react-native';
import { IdentitySettings } from '../IdentitySettings';
import { renderComponent, findElement, resetHooks } from '../../email/__tests__/hook-harness';
import { jmapClient } from '../../../api/jmap-client';
import { updateIdentity } from '../../../api/identity';
import { JMAPMethodError } from '../../../api/jmap-result';
import { useSettingsStore } from '../../../stores/settings-store';

const own = { id: 'b', name: 'Bob', email: 'bob@x', mayDelete: true, textSignature: '', htmlSignature: '' };

function openEditor() {
  useSettingsStore.setState({
    identities: [own], sendAccounts: {}, preferredIdentityIds: {}, loading: false, error: null,
    fetchIdentities: async () => undefined, updateSetting: vi.fn(),
  } as never);
  const view = renderComponent(IdentitySettings, {});
  findElement(view.tree(), (p) => typeof p.onPress === 'function' && typeof p.style === 'function'
    && JSON.stringify(p.children).includes('bob@x'))!.props.onPress();
  return view;
}
const typeText = (view: ReturnType<typeof openEditor>, sig: string) =>
  findElement(view.tree(), (p) => typeof p.placeholder === 'string' && p.placeholder.startsWith('--'))!.props.onChangeText(sig);
const save = (view: ReturnType<typeof openEditor>) =>
  findElement(view.tree(), (p) => p.variant === 'default' && p.size === 'sm' && p.loading !== undefined)!.props.onPress();
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('IdentitySettings signature size', () => {
  beforeEach(() => {
    vi.spyOn(jmapClient, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(jmapClient, 'accountId', 'get').mockReturnValue('a');
    vi.mocked(updateIdentity).mockReset();
    vi.mocked(Alert.alert).mockClear();
  });
  afterEach(() => { resetHooks(); vi.restoreAllMocks(); });

  it('sends a 5000-byte signature instead of refusing it', async () => {
    vi.mocked(updateIdentity).mockResolvedValue(undefined);
    const view = openEditor();
    typeText(view, 'x'.repeat(5000));
    save(view);
    await flush();
    expect(updateIdentity).toHaveBeenCalledTimes(1);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('explains a signature the server refuses as too large', async () => {
    vi.mocked(updateIdentity).mockRejectedValue(new JMAPMethodError('invalidProperties', 'Field could not be set.', ['htmlSignature']));
    const view = openEditor();
    typeText(view, 'x'.repeat(5000));
    save(view);
    await flush();
    expect(Alert.alert).toHaveBeenCalledWith('Server limit reached', 'The signature is larger than this server allows.');
  });
});
