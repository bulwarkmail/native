import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../api/identity', () => ({ getIdentities: vi.fn(async () => []) }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  useSettingsStore,
  mergeWithDefaults,
  setSettingsUserChangeListener,
  toExportShape,
  fromExportShape,
} from '../settings-store';

describe('settings-store', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    useSettingsStore.getState().resetToDefaults();
  });

  describe('defaults', () => {
    it('match the webmail where behaviour is identical', () => {
      const s = useSettingsStore.getState();
      expect(s.includeGroupInUnified).toBe(true);
      expect(s.autoSelectReplyIdentity).toBe(false);
      expect(s.replyIdentityMatch).toBe('domain');
      expect(s.showBirthdayCalendar).toBe(false);
      // Webmail 1.21: tasks are on by default.
      expect(s.enableCalendarTasks).toBe(true);
      expect(s.showTasksOnCalendar).toBe(true);
      expect(s.attachmentReminderKeywords).toContain('anhang');
      expect(s.attachmentReminderKeywords).toContain('添付');
    });
  });

  it('lets this device hide the banner without disabling offline mail', () => {
    expect(useSettingsStore.getState().showOfflineCacheBanner).toBe(true);
    const settings = mergeWithDefaults({ offlineCacheEnabled: true, showOfflineCacheBanner: false });
    expect(settings.offlineCacheEnabled).toBe(true);
    expect(settings.showOfflineCacheBanner).toBe(false);
    expect(toExportShape(settings)).not.toHaveProperty('showOfflineCacheBanner');
  });

  describe('week start', () => {
    it('keeps a Saturday week start across a restart', () => {
      expect(mergeWithDefaults({ calendarFirstDayOfWeek: 6 } as never).calendarFirstDayOfWeek).toBe(6);
      expect(mergeWithDefaults({ calendarFirstDayOfWeek: 3 } as never).calendarFirstDayOfWeek).not.toBe(3);
    });
  });

  describe('mergeWithDefaults', () => {
    it('keeps a chosen theme and the trusted senders book choice across a restart', () => {
      // Both default to null, so there is no default shape to compare with.
      const out = mergeWithDefaults({ activeThemeId: 'builtin-nord', trustedSendersAddressBook: false } as never);
      expect(out.activeThemeId).toBe('builtin-nord');
      expect(out.trustedSendersAddressBook).toBe(false);
      const bad = mergeWithDefaults({ activeThemeId: 7, trustedSendersAddressBook: 'yes' } as never);
      expect(bad.activeThemeId).toBeNull();
      expect(bad.trustedSendersAddressBook).toBeNull();
    });

    it('rejects values outside the allowed set', () => {
      const out = mergeWithDefaults({
        density: 'x' as never,
        swipeLeftAction: 'foo' as never,
        sendDelaySeconds: 17,
        emailsPerPage: -4,
        theme: 'dark',
      });
      expect(out.density).toBe('regular');
      expect(out.swipeLeftAction).toBe('archive');
      expect(out.sendDelaySeconds).toBe(5);
      expect(out.emailsPerPage).toBe(25);
      expect(out.theme).toBe('dark');
    });

    it('keeps valid values and normalises the quick-action bar', () => {
      const out = mergeWithDefaults({
        sendDelaySeconds: 30,
        bottomQuickActions: ['delete', 'delete', 'bogus' as never],
      });
      expect(out.sendDelaySeconds).toBe(30);
      expect(out.bottomQuickActions).toEqual(['prev', 'delete', 'none', 'none', 'next']);
    });

    it('accepts only the known reply identity match modes', () => {
      expect(mergeWithDefaults({ replyIdentityMatch: 'exact' }).replyIdentityMatch).toBe('exact');
      expect(mergeWithDefaults({ replyIdentityMatch: 'loose' as never }).replyIdentityMatch).toBe('domain');
    });

    it('fills missing debug categories from the default', () => {
      const out = mergeWithDefaults({ debugCategories: { push: false } as never });
      expect(out.debugCategories.push).toBe(false);
      expect(out.debugCategories.jmap).toBe(true);
    });
  });

  describe('trusted senders', () => {
    it('strips a display name in angle form', () => {
      const s = useSettingsStore.getState();
      s.addTrustedSender('Alice Example <Alice@Example.com>');
      expect(useSettingsStore.getState().trustedSenders).toEqual(['alice@example.com']);
      expect(useSettingsStore.getState().isSenderTrusted('alice@example.com')).toBe(true);
      expect(useSettingsStore.getState().isSenderTrusted('"Alice" <ALICE@example.com>')).toBe(true);
      useSettingsStore.getState().removeTrustedSender('Alice <alice@example.com>');
      expect(useSettingsStore.getState().trustedSenders).toEqual([]);
    });
  });

  describe('export / import', () => {
    it('keeps the theme and the trusted senders book choice when a file is imported', () => {
      // The import runs the whole state through mergeWithDefaults, also for keys the file doesn't have.
      const store = useSettingsStore.getState();
      store.updateSetting('activeThemeId', 'builtin-nord');
      store.updateSetting('trustedSendersAddressBook', true);
      expect(store.importSettings(JSON.stringify({ showPreview: false }))).toBe(true);
      expect(useSettingsStore.getState()).toMatchObject({
        showPreview: false, activeThemeId: 'builtin-nord', trustedSendersAddressBook: true,
      });
      // And a file that carries them brings them in.
      expect(store.importSettings(JSON.stringify({ activeThemeId: 'builtin-solarized', trustedSendersAddressBook: false }))).toBe(true);
      expect(useSettingsStore.getState()).toMatchObject({ activeThemeId: 'builtin-solarized', trustedSendersAddressBook: false });
    });

    it('renames keys to the webmail names and drops device-local keys', () => {
      const shape = toExportShape({
        ...useSettingsStore.getState(),
        calendarFirstDayOfWeek: 0,
        emailExportTemplate: 'x',
        swipeMode: 'reveal',
        readingPane: 'off',
      } as never);
      expect(shape.firstDayOfWeek).toBe(0);
      expect(shape.emailDownloadTemplate).toBe('x');
      expect(shape).not.toHaveProperty('calendarFirstDayOfWeek');
      expect(shape).not.toHaveProperty('swipeMode');
      // The reading pane is a choice per device (a foldable, a tablet), #93.
      expect(shape).not.toHaveProperty('readingPane');
      expect(shape).not.toHaveProperty('offlineCacheDays');
    });

    it('imports a webmail export, ignoring unknown and invalid keys', () => {
      const ok = useSettingsStore.getState().importSettings(JSON.stringify({
        firstDayOfWeek: 0,
        density: 'compact',
        sendDelaySeconds: 99,
        messageListOrder: [{ property: 'receivedAt' }],
        swipeMode: 'reveal',
        unknownKey: 'whatever',
      }));
      expect(ok).toBe(true);
      const s = useSettingsStore.getState();
      expect(s.calendarFirstDayOfWeek).toBe(0);
      expect(s.density).toBe('compact');
      expect(s.sendDelaySeconds).toBe(5);
      expect(s.swipeMode).toBe('instant');
    });

    it('keeps the current value of a setting the file has an unknown value for', () => {
      const store = useSettingsStore.getState();
      store.updateSetting('density', 'compact');
      store.updateSetting('swipeRightAction', 'star');
      const changed: string[] = [];
      setSettingsUserChangeListener(({ keys }) => changed.push(...keys));
      try {
        expect(store.importSettings(JSON.stringify({ density: 'roomy', swipeRightAction: 'snooze', fontSize: 'large' }))).toBe(true);
      } finally {
        setSettingsUserChangeListener(null);
      }
      expect(useSettingsStore.getState()).toMatchObject({ density: 'compact', swipeRightAction: 'star', fontSize: 'large' });
      expect(changed).toEqual(['fontSize']);
    });

    it('takes over "mark as read" swipes and the chosen settings under the webmail\'s names', () => {
      const store = useSettingsStore.getState();
      store.resetToDefaults();
      store.importSettings(JSON.stringify({ swipeLeftAction: 'markRead', firstDayOfWeek: 0, explicitSettings: ['swipeLeftAction', 'firstDayOfWeek'] }));
      const after = useSettingsStore.getState();
      expect(after.swipeLeftAction).toBe('read');
      expect(after.explicitSettings).toEqual(['swipeLeftAction', 'calendarFirstDayOfWeek']);
      const exported = JSON.parse(after.exportSettings());
      expect(exported.swipeLeftAction).toBe('markRead');
      expect(exported.explicitSettings).toEqual(['swipeLeftAction', 'firstDayOfWeek']);
    });

    it('round-trips through exportSettings', () => {
      useSettingsStore.getState().updateSetting('fontSize', 'large');
      const json = useSettingsStore.getState().exportSettings();
      useSettingsStore.getState().resetToDefaults();
      expect(useSettingsStore.getState().fontSize).toBe('medium');
      expect(useSettingsStore.getState().importSettings(json)).toBe(true);
      expect(useSettingsStore.getState().fontSize).toBe('large');
    });

    it('rejects non-object JSON', () => {
      expect(useSettingsStore.getState().importSettings('[1,2]')).toBe(false);
      expect(useSettingsStore.getState().importSettings('not json')).toBe(false);
    });

    it('fromExportShape maps webmail names back', () => {
      expect(fromExportShape({ expandedFilterView: true, filenameLowercase: true })).toEqual({
        filtersExpandedView: true,
        exportLowercase: true,
      });
    });
  });

  describe('resetToDefaults', () => {
    it('restores every persisted key', () => {
      const s = useSettingsStore.getState();
      s.updateSetting('density', 'compact');
      s.updateSetting('debugMode', true);
      s.addTrustedSender('x@y.z');
      useSettingsStore.getState().resetToDefaults();
      const after = useSettingsStore.getState();
      expect(after.density).toBe('regular');
      expect(after.debugMode).toBe(false);
      expect(after.trustedSenders).toEqual([]);
    });
  });
});
