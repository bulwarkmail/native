import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// #194: the unified views (All inboxes, All sent, Unread, ...) have the same
// floating compose button as a folder, writing from the active account. No
// React Native renderer in the test env, so this checks the wiring.

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('compose button in the unified views', () => {
  const unified = read('screens/UnifiedInboxScreen.tsx');
  const mailTab = read('screens/MailTab.tsx');
  const folder = read('screens/EmailListScreen.tsx');

  it('draws the compose button in the unified list column, under the folder drawer', () => {
    const start = unified.indexOf('const listColumn = (');
    const column = unified.slice(start, unified.indexOf('if (!layout.isSplit) {', start));
    const fab = column.indexOf('<ComposeFab onPress={onComposePress} split={layout.isSplit} />');
    expect(fab).toBeGreaterThan(column.indexOf('<SwipeLockedFlatList'));
    expect(fab).toBeLessThan(column.indexOf('<SidebarDrawer'));
  });

  it('keeps the last row of a unified list clear of the button, as in a folder', () => {
    expect(unified).toMatch(/listContent: \{ paddingBottom: LIST_BOTTOM_CLEARANCE \}/);
    expect(folder).toMatch(/listContent: \{ paddingBottom: LIST_BOTTOM_CLEARANCE \}/);
  });

  it('opens the composer for the active account from a folder and a unified view alike', () => {
    expect(mailTab).toMatch(/const compose = React\.useCallback\(\(\) => navigation\.navigate\('Compose'\), \[navigation\]\);/);
    expect(mailTab).toMatch(/<EmailListScreen\s+onComposePress=\{compose\}/);
    expect(mailTab).toMatch(/<UnifiedInboxScreen[^>]*\s+onComposePress=\{compose\}\s+\/>/);
  });

  it('uses the folder list button, lifted over the undo bar the same way', () => {
    expect(folder).toMatch(/<ComposeFab onPress=\{\(\) => onComposePress\?\.\(\)\} split=\{isSplit\} \/>/);
    const fab = read('components/ComposeFab.tsx');
    expect(fab).toMatch(/const undoBarUp = !split && \(listUndo \|\| sendUndo\);/);
    expect(fab).toMatch(/accessibilityLabel=\{t\('sidebar\.mobile\.compose', 'Compose'\)\}/);
  });
});
