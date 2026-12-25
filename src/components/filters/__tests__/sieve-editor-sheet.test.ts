import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => ({
  ...(await import('../../email/structured-mail/__tests__/render-native')).reactNativeMock(),
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  TextInput: 'TextInput',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: 'SafeAreaProvider' }));
vi.mock('../../../lib/window-controls', () => ({ WindowControlsSafeArea: ({ children }: { children: unknown }) => children, SafeAreaView: 'SafeAreaView' }));
vi.mock('../../icons', () => Object.fromEntries(['X', 'AlertTriangle', 'CheckCircle', 'AlertCircle'].map((name) => [name, name])));
vi.mock('../../Button', () => ({ default: 'Button' }));
vi.mock('../../../lib/sheet-bottom-inset', () => ({ useModalKeyboardPadding: () => 0 }));

import { Alert } from 'react-native';
import { byLabel, findAll, render, renderHook, textOf, unmountAllHooks } from '../../email/structured-mail/__tests__/render-native';
import { SieveEditorSheet } from '../SieveEditorSheet';

afterEach(() => unmountAllHooks());

describe('closing the Sieve editor', () => {
  it('asks first once the script was changed, whichever way it is closed', () => {
    const onClose = vi.fn();
    const props = { visible: true, content: 'keep;', onSave: vi.fn(async () => undefined), onClose, onValidate: vi.fn(async () => ({ isValid: true })) };
    const sheet = renderHook(() => SieveEditorSheet(props));
    const tree = () => render(sheet.current);
    const closeAllWays = () => {
      findAll(tree(), (n) => n.type === 'Modal')[0].props.onRequestClose();
      byLabel(tree(), 'Close')[0].props.onPress();
      findAll(tree(), (n) => n.type === 'Button' && textOf(n) === 'Cancel')[0].props.onPress();
    };
    vi.mocked(Alert.alert).mockClear();
    closeAllWays();
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(Alert.alert).not.toHaveBeenCalled();

    findAll(tree(), (n) => n.type === 'TextInput')[0].props.onChangeText('discard;');
    closeAllWays();
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(Alert.alert).toHaveBeenCalledTimes(3);
  });
});
