import { beforeEach, describe, expect, it } from 'vitest';
import { resolveStartTab } from '../start-tab';
import { DEVICE_LOCAL_KEYS, SYNCED_SETTING_KEYS, useSettingsStore } from '../../stores/settings-store';

const allAvailable = {
  calendarVisible: true,
  contactsVisible: true,
  hasCalendar: true,
  hasContacts: true,
  enableCalendarTasks: true,
};

describe('start tab preference (#215)', () => {
  beforeEach(() => {
    useSettingsStore.getState().reset();
  });

  it('defaults to mail and stays device-local', () => {
    expect(useSettingsStore.getState().openAtStart).toBe('mail');
    expect(DEVICE_LOCAL_KEYS.has('openAtStart')).toBe(true);
    expect(SYNCED_SETTING_KEYS).not.toContain('openAtStart');
  });

  it('resolves every tab when visible and supported', () => {
    expect(resolveStartTab('mail', allAvailable)).toEqual({ tab: 'Mail', openTasks: false });
    expect(resolveStartTab('calendar', allAvailable)).toEqual({ tab: 'Calendar', openTasks: false });
    expect(resolveStartTab('contacts', allAvailable)).toEqual({ tab: 'Contacts', openTasks: false });
    expect(resolveStartTab('tasks', allAvailable)).toEqual({ tab: 'Calendar', openTasks: true });
  });

  it('falls back to mail when the selected tab is hidden, unsupported, or tasks are disabled', () => {
    expect(resolveStartTab('calendar', { ...allAvailable, calendarVisible: false })).toEqual({ tab: 'Mail', openTasks: false });
    expect(resolveStartTab('calendar', { ...allAvailable, hasCalendar: false })).toEqual({ tab: 'Mail', openTasks: false });
    expect(resolveStartTab('contacts', { ...allAvailable, contactsVisible: false })).toEqual({ tab: 'Mail', openTasks: false });
    expect(resolveStartTab('contacts', { ...allAvailable, hasContacts: false })).toEqual({ tab: 'Mail', openTasks: false });
    expect(resolveStartTab('tasks', { ...allAvailable, enableCalendarTasks: false })).toEqual({ tab: 'Mail', openTasks: false });
    expect(resolveStartTab('tasks', { ...allAvailable, calendarVisible: false })).toEqual({ tab: 'Mail', openTasks: false });
  });
});
