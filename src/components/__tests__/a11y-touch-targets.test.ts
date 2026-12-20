import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('accessibility labels and touch targets (#240)', () => {
  it('announces the contact name on ContactListRow checkboxes', () => {
    const src = read('components/contacts/ContactListRow.tsx');
    expect(src).toMatch(/contacts\.select_contact[\s\S]*?\{ name \}/);
    expect(src).toMatch(/contacts\.deselect_contact[\s\S]*?\{ name \}/);
    expect(src).not.toMatch(/contacts\.shortcuts\.toggle/);
  });

  it('keeps the ContactListRow selection checkbox as a sibling of the row body (#247)', () => {
    const src = read('components/contacts/ContactListRow.tsx');
    expect(src).toMatch(/if \(onToggleSelect\)[\s\S]*?<View[\s\S]*?<Pressable[\s\S]*?accessibilityRole="checkbox"[\s\S]*?<\/Pressable>[\s\S]*?<Pressable[\s\S]*?onPress=\{onPress\}[\s\S]*?<\/Pressable>[\s\S]*?<\/View>/);
  });

  it('gives small controls hitSlop reaching at least 44 dp effective area', () => {
    expect(read('screens/ContactsScreen.tsx')).toMatch(/setFiltersOpen\(\(v\) => !v\)\}\s+hitSlop=\{14\}/);
    const header = read('components/email/MessageHeader.tsx');
    expect(header).toMatch(/onToggleStar\(email\)\}\s+hitSlop=\{13\}/);
    expect(header).toMatch(/detailsToggle\}\s+hitSlop=\{\{ top: 14, bottom: 14, left: 8, right: 8 \}\}/);
    const files = read('screens/FilesScreen.tsx');
    expect(files).toMatch(/onPress=\{toggleSelectAll\}\s+hitSlop=\{10\}/);
    expect(files).toMatch(/setSortSheetOpen\(true\)\}\s+hitSlop=\{\{ top: 8, bottom: 8, left: 6, right: 6 \}\}/);
    expect(read('components/email/VerificationCodeChip.tsx')).toMatch(/hitSlop=\{\{ top: 10, bottom: 10, left: 6, right: 6 \}\}/);
  });
});
