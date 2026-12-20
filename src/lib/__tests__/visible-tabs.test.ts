import { beforeEach, describe, expect, it } from 'vitest';
import { resolveVisibleTabs } from '../visible-tabs';
import { DEVICE_LOCAL_KEYS, SYNCED_SETTING_KEYS, useSettingsStore } from '../../stores/settings-store';

describe('tab visibility toggles (#184)', () => {
  beforeEach(() => {
    useSettingsStore.getState().reset();
  });

  it('defaults all optional tabs to visible and keeps preferences device-local', () => {
    const state = useSettingsStore.getState();
    expect(state.showCalendarTab).toBe(true);
    expect(state.showContactsTab).toBe(true);
    expect(state.showFilesTab).toBe(true);
    for (const key of ['showCalendarTab', 'showContactsTab', 'showFilesTab'] as const) {
      expect(DEVICE_LOCAL_KEYS.has(key)).toBe(true);
      expect(SYNCED_SETTING_KEYS).not.toContain(key);
    }
  });

  it('combines organisation policy with user toggles', () => {
    expect(resolveVisibleTabs({
      policy: { calendar: true, contacts: false, files: true },
      prefs: { calendar: false, contacts: true, files: true },
    })).toEqual({
      calendar: false,
      contacts: false,
      files: true,
    });
  });
});
