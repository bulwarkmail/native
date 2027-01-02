import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  closeDrawer, openDrawer, openMailDrawer, removeScreenDrawer, setAccountMenuOpen, setMailDrawerAvailable, useDrawerStore,
} from '../../stores/drawer-store';
import { closesOnRelease, draggedProgress } from '../drawer-gesture';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('drawer state', () => {
  beforeEach(() => useDrawerStore.setState({ mailAvailable: true, open: null, accountMenu: false, screenDrawers: {} }));

  it('opens with or without the account menu, and closes', () => {
    openMailDrawer(true);
    expect(useDrawerStore.getState()).toMatchObject({ open: 'mail', accountMenu: true });
    closeDrawer();
    expect(useDrawerStore.getState().open).toBeNull();
    openMailDrawer(false);
    expect(useDrawerStore.getState()).toMatchObject({ open: 'mail', accountMenu: false });
  });

  // Kept here and not in the drawer's state: React replayed the reset of an
  // already closed menu on top of the next open, which collapsed it.
  it('opens the account menu after an open without it', () => {
    openMailDrawer(false);
    closeDrawer();
    setAccountMenuOpen(false);
    openMailDrawer(true);
    expect(useDrawerStore.getState().accountMenu).toBe(true);
  });

  it('closes when the folder list becomes a docked sidebar', () => {
    openMailDrawer(false);
    setMailDrawerAvailable(false);
    expect(useDrawerStore.getState()).toMatchObject({ mailAvailable: false, open: null });
  });

  it('keeps another tab\'s drawer open when the folder list is docked', () => {
    openDrawer('calendar');
    setMailDrawerAvailable(false);
    expect(useDrawerStore.getState().open).toBe('calendar');
  });

  it('closes only the drawer whose screen went away', () => {
    openDrawer('contacts');
    removeScreenDrawer('calendar');
    expect(useDrawerStore.getState().open).toBe('contacts');
    removeScreenDrawer('contacts');
    expect(useDrawerStore.getState().open).toBeNull();
  });
});

describe('dragging a drawer', () => {
  it('follows the finger and stops at both ends', () => {
    expect(draggedProgress(1, -85, 340)).toBeCloseTo(0.75);
    expect(draggedProgress(1, 50, 340)).toBe(1);
    expect(draggedProgress(1, -500, 340)).toBe(0);
    expect(draggedProgress(0.6, -34, 340)).toBeCloseTo(0.5);
  });

  it('closes past half way, or on a flick from anywhere', () => {
    expect(closesOnRelease(0.7, 0)).toBe(false);
    expect(closesOnRelease(0.4, 0)).toBe(true);
    expect(closesOnRelease(0.9, -900)).toBe(true);
    expect(closesOnRelease(0.2, 900)).toBe(false);
  });
});

describe('drawer slide', () => {
  const overlay = read('components/DrawerOverlay.tsx');
  const drawer = read('components/SidebarDrawer.tsx');

  it('is a spring at the screen\'s own frame rate, and builds no Modal', () => {
    expect(overlay.match(/Animated\.spring\(/g)).toHaveLength(1);
    expect(overlay).not.toMatch(/<Modal|onShow|Animated\.timing|from 'react-native-reanimated'/);
  });

  it('is on the right, and closes to the right, in a right-to-left language', () => {
    expect(overlay).toMatch(/const direction = I18nManager\.isRTL \? -1 : 1;/);
    expect(overlay).toMatch(/outputRange: \[-direction \* \(width \+ 1\), 0\]/);
    expect(overlay).toMatch(/draggedProgress\(1, direction \* e\.translationX, width\)/);
    expect(overlay).toMatch(/const velocityX = direction \* e\.velocityX;/);
    expect(overlay).not.toMatch(/\b(left|right): 0|borderRight/);
  });

  it('is shared by every tab, and opens without rendering the screen', () => {
    for (const [file, name] of [
      ['components/SidebarDrawer.tsx', 'mail'],
      ['components/calendar/CalendarSidebarDrawer.tsx', 'calendar'],
      ['components/contacts/ContactsSidebarDrawer.tsx', 'contacts'],
    ]) {
      expect(read(file)).toMatch(new RegExp(`<DrawerOverlay\\s+name="${name}"`));
      expect(read(file)).toMatch(/React\.memo\(function/);
      expect(read(file)).not.toMatch(/Animated\./);
    }
    expect(read('screens/CalendarScreen.tsx')).toMatch(/onPress=\{\(\) => openDrawer\('calendar'\)\}/);
    expect(read('screens/ContactsScreen.tsx')).toMatch(/onPress=\{\(\) => openDrawer\('contacts'\)\}/);
    const calendar = read('screens/CalendarScreen.tsx');
    const drawer = calendar.slice(calendar.indexOf('<CalendarSidebarDrawer'), calendar.indexOf('</ScreenDrawer>'));
    expect(drawer).not.toMatch(/=>/);
  });

  it('keeps the memoized rows from rendering with the drawer', () => {
    expect(drawer).toMatch(/const SidebarRow = React\.memo\(/);
    const rows = drawer.split('<SidebarRow\n').slice(1).map((part) => part.slice(0, part.indexOf('/>')));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row).not.toMatch(/=> |icon=\{</);
  });

  it('counts tags only after the slide', () => {
    expect(drawer).toMatch(/if \(!settled \|\| !tagsExpanded/);
  });
});
