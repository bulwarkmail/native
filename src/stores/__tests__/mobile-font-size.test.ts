import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEVICE_LOCAL_KEYS,
  SYNCED_SETTING_KEYS,
  effectiveFontSize,
  fromExportShape,
  toExportShape,
  useSettingsStore,
} from '../settings-store';

describe('device-local mobile font size override (#210)', () => {
  beforeEach(() => {
    useSettingsStore.getState().reset();
  });

  it('defaults to following the synced account size and stays device-local', () => {
    const state = useSettingsStore.getState();
    expect(state.mobileFontSize).toBe('default');
    expect(DEVICE_LOCAL_KEYS.has('mobileFontSize')).toBe(true);
    expect(SYNCED_SETTING_KEYS).not.toContain('mobileFontSize');
    expect(SYNCED_SETTING_KEYS).toContain('fontSize');
    expect(toExportShape({ ...state, mobileFontSize: 'x-large' })).not.toHaveProperty('mobileFontSize');
    expect(fromExportShape({ mobileFontSize: 'x-large' })).not.toHaveProperty('mobileFontSize');
  });

  it('resolves the effective text size without overwriting the synced account setting', () => {
    expect(effectiveFontSize('large', 'default')).toBe('large');
    expect(effectiveFontSize('large', 'small')).toBe('small');

    useSettingsStore.getState().updateSetting('fontSize', 'large');
    useSettingsStore.getState().updateSetting('mobileFontSize', 'x-large');
    const state = useSettingsStore.getState();
    expect(state.fontSize).toBe('large');
    expect(state.mobileFontSize).toBe('x-large');
    expect(effectiveFontSize(state.fontSize, state.mobileFontSize)).toBe('x-large');
  });
});
