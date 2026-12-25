import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => (await import('../../email/structured-mail/__tests__/render-native')).reactNativeMock());
vi.mock('../settings-section', () => ({
  SettingsSection: 'SettingsSection', SettingItem: 'SettingItem', RadioGroup: 'RadioGroup', Select: 'Select', ToggleSwitch: 'ToggleSwitch',
}));
vi.mock('../../../stores/policy-store', () => ({ useSettingHidden: () => false, useSettingLocked: () => false }));

import { byLabel, findAll, render, renderHook, unmountAllHooks } from '../../email/structured-mail/__tests__/render-native';
import { AppearanceSettings } from '../AppearanceSettings';
import { useSettingsStore } from '../../../stores/settings-store';

afterEach(() => unmountAllHooks());

describe('per-widget opacity', () => {
  it('is on while a widget has its own value, and turning it off clears the values', () => {
    useSettingsStore.setState({ hydrated: true, widgetOpacities: { AgendaWidget: 0 } });
    const page = renderHook(() => AppearanceSettings());
    const tree = () => render(page.current);
    const toggle = () => byLabel(tree(), 'Per-widget opacity')[0].props;
    const agenda = () => findAll(tree(), (n) => n.type === 'SettingItem' && n.props.label === 'Agenda');
    expect(toggle().checked).toBe(true);
    expect(agenda()).toHaveLength(1);

    toggle().onChange(false);
    expect(useSettingsStore.getState().widgetOpacities).toEqual({});
    expect(toggle().checked).toBe(false);
    expect(agenda()).toHaveLength(0);
  });
});
