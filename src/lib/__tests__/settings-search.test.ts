import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDictionary, translate } from '../../i18n';
import {
  type SettingsTabId,
  type SubResultKeys,
  SETTINGS_SEARCH_PATHS,
  buildSettingsSearchIndex,
  collectSubResultKeys,
  collectTabKeys,
  getByPath,
  normalizeSettingsQuery,
  subResultsForQuery,
  tabMatchesQuery,
} from '../settings-search';

const en = getDictionary('en');
const tEn = (key: string) => translate('en', key);

function labelsFor(tab: SettingsTabId): string[] {
  return (buildSettingsSearchIndex(en, tEn).subResults[tab] ?? []).map((r) => r.label);
}

describe('collectSubResultKeys', () => {
  it('emits label/description objects, *_label keys and foo/foo_desc pairs', () => {
    const list: SubResultKeys[] = [];
    collectSubResultKeys(
      {
        name_label: 'Name',
        free_scroll: 'Free scrolling',
        free_scroll_desc: 'Scroll continuously',
        hover_preview_off: 'Disabled',
        nested: { label: 'Theme', description: 'Pick one', dark: 'Dark' },
      },
      'x',
      list,
    );
    expect(list).toEqual([
      { label: 'x.name_label', description: undefined },
      { label: 'x.free_scroll', description: 'x.free_scroll_desc' },
      { label: 'x.nested.label', description: 'x.nested.description' },
    ]);
  });

  it('prefers the mobile label and description the native panes render', () => {
    const list: SubResultKeys[] = [];
    collectSubResultKeys(
      {
        swipe: { label: 'Swipe (mobile)', label_mobile: 'Swipe', description: 'Web', description_mobile: 'Phone' },
        show_avatars: 'Show avatars',
        show_avatars_description: 'Load logos',
        week_numbers: 'Week numbers',
        week_numbers_desc: 'Web',
        week_numbers_mobile_desc: 'Phone',
      },
      'x',
      list,
    );
    expect(list).toEqual([
      { label: 'x.show_avatars', description: 'x.show_avatars_description' },
      { label: 'x.week_numbers', description: 'x.week_numbers_mobile_desc' },
      { label: 'x.swipe.label_mobile', description: 'x.swipe.description_mobile' },
    ]);
  });
});

describe('settings search index (English catalog)', () => {
  it('every pane path resolves to a translation', () => {
    const missing = Object.values(SETTINGS_SEARCH_PATHS)
      .flat()
      .filter((path) => getByPath(en, path) === undefined);
    expect(missing).toEqual([]);
  });

  // Panes whose sub-result labels must be the keys the pane renders, so a
  // result never points at a setting the phone does not have. Panes that
  // still render literal English are left out.
  const PANE_FILES: Partial<Record<SettingsTabId, string | string[]>> = {
    account: 'AccountSettings.tsx',
    language: 'LanguageSettings.tsx',
    notifications: 'NotificationSettings.tsx',
    accessibility: 'AccessibilitySettings.tsx',
    appearance: 'AppearanceSettings.tsx',
    layout: 'LayoutSettings.tsx',
    reading: 'ReadingSettings.tsx',
    composing: 'ComposingSettings.tsx',
    identities: 'IdentitySettings.tsx',
    vacation: 'VacationSettings.tsx',
    filters: 'FilterSettings.tsx',
    templates: 'TemplateSettings.tsx',
    folders: 'FolderSettings.tsx',
    keywords: 'KeywordSettings.tsx',
    downloads: 'DownloadsSettings.tsx',
    security: ['AccountSecuritySettings.tsx', 'MaskedAddressesSection.tsx'],
    calendar: 'CalendarSettings.tsx',
    contacts: 'ContactsSettings.tsx',
    files: 'FilesSettings.tsx',
    sidebar_apps: 'SidebarAppsSettings.tsx',
    about_data: 'StorageSettings.tsx',
    about: 'AboutSettings.tsx',
    debug: 'TroubleshootingSettings.tsx',
    updates: 'UpdatesSettings.tsx',
    sharing: 'DelegateSettings.tsx',
    recovery: 'RecoverDeletedSettings.tsx',
  };

  for (const [tab, files] of Object.entries(PANE_FILES) as [SettingsTabId, string | string[]][]) {
    const list = Array.isArray(files) ? files : [files];
    it(`${tab}: every result is a setting ${list.join(' or ')} renders`, () => {
      const source = list
        .map((file) => readFileSync(join(__dirname, '..', '..', 'components', 'settings', file), 'utf8'))
        .join('\n');
      const notRendered = collectTabKeys(en, tab).subResults
        .map((r) => r.label)
        .filter((key) => !source.includes(`'${key}'`));
      expect(notRendered).toEqual([]);
    });
  }

  it('finds the offline sync toggle when searching for banner', () => {
    const index = buildSettingsSearchIndex(en, tEn);
    expect(subResultsForQuery(index, 'about_data', 'banner').map(r => r.label))
      .toContain('Show offline sync banner');
  });

  // The emulator walkthrough: these three found nothing, and "out of office"
  // listed the filters page's banner as if it were a setting.
  it('finds Search in, Compact shared mailboxes and Timed events in month view', () => {
    const index = buildSettingsSearchIndex(en, tEn);
    const q = (tab: SettingsTabId, text: string) =>
      subResultsForQuery(index, tab, normalizeSettingsQuery(text)).map((r) => r.label);
    expect(q('reading', 'search in')).toContain('Search in');
    expect(q('layout', 'compact')).toContain('Compact shared mailboxes');
    expect(q('calendar', 'timed')).toContain('Timed events in month view');
    expect(labelsFor('filters')).not.toContain('Out of office is on');
    expect(q('filters', 'out of office')).toEqual([]);
  });

  it('lists settings where the native app shows them', () => {
    // Text size moved to Accessibility (webmail 1.19), with the presets.
    expect(labelsFor('accessibility')).toContain('Text size');
    expect(labelsFor('accessibility')).toContain('Low vision');
    expect(labelsFor('appearance')).not.toContain('Font Size');
    expect(labelsFor('layout')).toContain('Message list order');
    expect(labelsFor('layout')).toContain('Reading pane');
    expect(labelsFor('notifications')).toContain('Parse email invitations');
    expect(labelsFor('calendar')).toContain('Show week numbers');
    expect(labelsFor('reading')).toContain('Clear search when switching folders');
    expect(labelsFor('composing')).toContain('Quick reply');
    expect(labelsFor('notifications')).toContain('Unread count on app icon');
    expect(labelsFor('security')).toContain('Block screenshots');
    expect(labelsFor('security')).toContain('Masked addresses');
    expect(labelsFor('security')).toContain('Incoming mail (IMAP)');
    expect(labelsFor('contacts')).toContain('Show the directory');
    expect(labelsFor('composing')).toContain('Signature on new mail');
    expect(labelsFor('composing')).toContain('Signature on replies & forwards');
    // A section title takes the section's intro, not its "Description" field label.
    const index = buildSettingsSearchIndex(en, tEn);
    expect(subResultsForQuery(index, 'security', 'masked')[0]?.description)
      .toBe(tEn('settings.security.masked_addresses.intro'));
    // Webmail-only settings are not offered.
    expect(labelsFor('calendar')).not.toContain('Free scrolling');
    expect(labelsFor('notifications')).not.toContain('Notification sound');
  });

  it('finds device sync in Contacts and Calendar on Android (#34)', () => {
    // The tests run as Android (src/test-setup.ts).
    expect(labelsFor('contacts')).toContain('Sync to this device');
    expect(labelsFor('calendar')).toContain('Sync to this device');
    const index = buildSettingsSearchIndex(en, tEn);
    expect(subResultsForQuery(index, 'contacts', 'contacts app')).toEqual([
      {
        label: 'Sync to this device',
        description: 'Show your address books in the Contacts app and other apps on this device. Changes sync both ways.',
      },
    ]);
    expect(tabMatchesQuery(index, 'calendar', 'Calendar', 'android')).toBe(true);
  });
});

describe('buildSettingsSearchIndex', () => {
  it('translates labels through t() for the current locale', () => {
    const index = buildSettingsSearchIndex(en, (key) => translate('de', key));
    const textSize = translate('de', 'settings.accessibility.text_size.label');
    expect(index.subResults.accessibility?.map((r) => r.label)).toContain(textSize);
    expect(index.haystacks.accessibility).toContain(textSize.toLowerCase());
  });

  it('adds extra sub-results to the pane and its haystack', () => {
    const index = buildSettingsSearchIndex(en, tEn, {
      themes: [{ label: 'Nord', description: 'Arctic palette' }],
    });
    expect(index.subResults.themes).toEqual([{ label: 'Nord', description: 'Arctic palette' }]);
    expect(index.haystacks.themes).toContain('arctic');
  });

  it('drops duplicate labels within a pane', () => {
    const index = buildSettingsSearchIndex(en, () => 'Same');
    expect(index.subResults.appearance).toEqual([{ label: 'Same', description: 'Same' }]);
  });
});

describe('matching', () => {
  const index = buildSettingsSearchIndex(en, tEn);

  it('normalizes the query', () => {
    expect(normalizeSettingsQuery('  Font SIZE ')).toBe('font size');
  });

  it('matches a pane by name, rendered text or keyword', () => {
    expect(tabMatchesQuery(index, 'appearance', 'Appearance', '')).toBe(true);
    expect(tabMatchesQuery(index, 'appearance', 'Appearance', 'appear')).toBe(true);
    expect(tabMatchesQuery(index, 'appearance', 'Appearance', 'font size')).toBe(true);
    expect(tabMatchesQuery(index, 'filters', 'Filters & Rules', 'sieve')).toBe(true);
    expect(tabMatchesQuery(index, 'vacation', 'Vacation Responder', 'out of office')).toBe(true);
    expect(tabMatchesQuery(index, 'appearance', 'Appearance', 'sieve')).toBe(false);
  });

  it('returns the matching settings of a pane, by label or description', () => {
    expect(subResultsForQuery(index, 'accessibility', 'text size')).toEqual([
      { label: 'Text size', description: "Scales the app's text on top of your device's text size. 100% is your device's size." },
    ]);
    expect(subResultsForQuery(index, 'accessibility', 'archived').map((r) => r.label)).toEqual(['Confirm before archiving']);
    expect(subResultsForQuery(index, 'accessibility', '')).toEqual([]);
  });

  it('caps the settings listed under one pane', () => {
    expect(subResultsForQuery(index, 'reading', 'e')).toHaveLength(6);
    expect(subResultsForQuery(index, 'reading', 'e', 2)).toHaveLength(2);
  });
});
