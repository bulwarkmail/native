// The tables that pick an icon for a role or an app draw the glyph decided for
// that meaning, the same one the webmail draws: mailbox roles (sidebar, move
// sheet, folder settings), the tab bar, the drawer's unified views and the
// home-screen widgets.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAP, WIDGET_OUTLINE } from '../../../../scripts/generate-icons.mjs';

vi.mock('react-native-svg', () => ({ RNSVGPath: 'Path', RNSVGSvgAndroid: 'Svg', RNSVGSvgIOS: 'Svg' }));

const ROOT = join(__dirname, '..', '..', '..', '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const glyphs = MAP as Record<string, string>;
const widgetGlyphs = WIDGET_OUTLINE as Record<string, string>;

/** The Tabler glyph an icon component draws, by the name makeIcon gave it. */
function glyphOf(icon: unknown): string {
  const name = (icon as { type: { displayName: string } }).type.displayName;
  return glyphs[name];
}

describe('icon tables', () => {
  it('gives each mailbox role its glyph', async () => {
    const { MAILBOX_ICONS } = await import('../../mailbox-icons');
    const drawn = Object.fromEntries(Object.entries(MAILBOX_ICONS).map(([kind, icon]) => [kind, glyphOf(icon)]));
    expect(drawn).toEqual({
      inbox: 'inbox',
      sent: 'send',
      drafts: 'file-pencil',
      trash: 'trash',
      junk: 'shield-exclamation',
      archive: 'archive',
      important: 'label-important',
      flagged: 'star',
      all: 'stack-2',
      memos: 'notebook',
      scheduled: 'calendar-clock',
      snoozed: 'alarm-snooze',
      shared: 'users',
      folder: 'folder',
      'folder-open': 'folder-open',
    });
  });

  it('draws each tab with its app glyph', () => {
    const app = read('App.tsx');
    const tabs: Record<string, string> = {};
    for (const m of app.matchAll(/name="(\w+)"[\s\S]*?<TabIcon Icon=\{(\w+)\}/g)) {
      tabs[m[1]] = glyphs[m[2]];
    }
    expect(tabs).toEqual({
      Mail: 'mail',
      Calendar: 'calendar',
      Contacts: 'users',
      Files: 'folder',
      Settings: 'settings',
    });
  });

  it('draws the unified views in the drawer like the folders they gather', () => {
    const drawer = read('src/components/SidebarDrawer.tsx');
    const rows: Record<string, string> = {};
    for (const m of drawer.matchAll(/\{ view: '(\w+)' as const, Icon: (\w+),/g)) rows[m[1]] = glyphs[m[2]];
    expect(rows).toEqual({ unread: 'mail', starred: 'star', all: 'stack-2' });
    // The unified inbox, sent, drafts and so on come from the role table.
    expect(drawer).toContain('mailboxIcon(role, false, false)');
  });

  it('draws the widget folders and shortcuts with the app glyphs', () => {
    const mail = read('src/widgets/layouts/mail.tsx');
    const table = mail.slice(mail.indexOf('const FOLDER_ICON'), mail.indexOf('};', mail.indexOf('const FOLDER_ICON')));
    const folders = Object.fromEntries([...table.matchAll(/^\s+(\w+): '(\w+)',$/gm)].map((m) => [m[1], widgetGlyphs[m[2]]]));
    expect(folders).toEqual({
      inbox: 'inbox',
      drafts: 'file-pencil',
      sent: 'send',
      archive: 'archive',
      junk: 'shield-exclamation',
      trash: 'trash',
      scheduled: 'calendar-clock',
    });
    const tiles = Object.fromEntries([...mail.matchAll(/tile\('(\w+)', '(\w+)'/g)].map((m) => [m[1], widgetGlyphs[m[2]]]));
    expect(tiles).toEqual({ compose: 'edit', calendar: 'calendar', contacts: 'users', files: 'folder' });
    const more = read('src/widgets/layouts/more-mail.tsx');
    const people = more.slice(more.indexOf('export const FavouritePeopleLayout'));
    expect(widgetGlyphs[/iconName="(\w+)"/.exec(people)?.[1] ?? '']).toBe('users');
  });

  it('draws Contacts with two people and a contact group with three', () => {
    const drawer = read('src/components/contacts/ContactsSidebarDrawer.tsx');
    const at = (source: string, pattern: RegExp) => glyphs[pattern.exec(source)?.[1] ?? ''];
    expect(at(drawer, /icon=\{<(\w+) size=\{16\} color=\{c\.primary\} \/>\}/)).toBe('users');
    expect(at(drawer, /key=\{g\.id\}\s*icon=\{<(\w+) /)).toBe('users-group');
    expect(at(read('src/screens/SettingsScreen.tsx'), /id: 'contacts',[^\n]*?icon: (\w+),/)).toBe('users');
    expect(at(read('src/components/contacts/ContactListRow.tsx'), /const fallbackAvatar = group \? \([\s\S]*?<(\w+) size=\{18\}/)).toBe('users-group');
    expect(at(read('src/screens/GroupDetailScreen.tsx'), /<(\w+) size=\{32\} color=\{c\.primary\} \/>/)).toBe('users-group');
  });
});
