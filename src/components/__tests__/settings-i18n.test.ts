// Settings panes whose every user-visible string goes through t(). A literal
// English label, description, option label, alert or JSX text sneaking back
// in stays English in every locale, so this scans the source for them.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { findUntranslatedLiterals } from './untranslated-literals';

// Pane file (relative to src/components/) → texts that stay as they are on
// purpose: product names, units, format patterns and sample data.
const TRANSLATED_PANES: Record<string, string[]> = {
  'settings/AboutSettings.tsx': [],
  'settings/AccountSecuritySettings.tsx': ['AES-128', 'AES-256'],
  'settings/AccountSettings.tsx': [],
  'settings/AppearanceSettings.tsx': [],
  'settings/CalendarSettings.tsx': [],
  // Sub-address delimiter samples ("user+tag").
  'settings/ComposingSettings.tsx': ['user tag'],
  'settings/ContactsSettings.tsx': [],
  'settings/ContentSendersSettings.tsx': [],
  'settings/DownloadsSettings.tsx': [],
  'settings/FilesSettings.tsx': [],
  'settings/FilterSettings.tsx': [],
  'settings/FolderSettings.tsx': [],
  'settings/IdentitySettings.tsx': [
    // Example signatures in the placeholders.
    '--&#10;Jane Doe&#10;Bulwark Mail',
    '<p><b>Jane Doe</b><br>Bulwark Mail</p>',
  ],
  // The raw keyword prefix shown next to a tag id.
  'settings/KeywordSettings.tsx': ['$label:'],
  // Date order patterns next to the translated names (#218).
  'settings/LanguageSettings.tsx': ['(YYYY-MM-DD)', '(DD/MM/YYYY)', '(MM/DD/YYYY)'],
  'settings/LayoutSettings.tsx': [],
  'settings/NotificationSettings.tsx': [],
  'settings/LicencesSettings.tsx': ['GNU Affero General Public License v3.0'],
  'settings/PrivacySettings.tsx': [],
  'settings/ReadingSettings.tsx': [],
  'settings/SidebarAppsSettings.tsx': ['https://example.com'],
  'settings/StorageSettings.tsx': ['MB'],
  'settings/TemplateSettings.tsx': ['JSON', '{"templates": [...]}'],
  'settings/ThemesSettings.tsx': [],
  'settings/TroubleshootingSettings.tsx': [],
  'settings/UpdatesSettings.tsx': [],
  'settings/VacationSettings.tsx': ['YYYY-MM-DD HH:MM'],
  'settings/settings-section.tsx': [],
  // Device sync (Android, #34).
  'settings/device-sync/DeviceSyncSection.tsx': [],
  'settings/device-sync/DeviceSyncAccountRow.tsx': [],
  'settings/device-sync/DeviceSyncCollectionsSheet.tsx': [],
  'settings/device-sync/status.ts': [],
  'filters/RuleEditorSheet.tsx': [],
  'filters/SieveEditorSheet.tsx': [],
  'filters/QuickRuleSheet.tsx': [],
};

describe('translated settings panes', () => {
  for (const [file, allow] of Object.entries(TRANSLATED_PANES)) {
    it(`${file} has no hard-coded English text`, () => {
      const literals = findUntranslatedLiterals(join(__dirname, '..', file), allow);
      expect(literals).toEqual([]);
    });
  }
});
