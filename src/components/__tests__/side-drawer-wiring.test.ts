import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');

const DRAWERS = [
  'components/SidebarDrawer.tsx',
  'components/contacts/ContactsSidebarDrawer.tsx',
  'components/calendar/CalendarSidebarDrawer.tsx',
];

describe('side drawers', () => {
  it.each(DRAWERS)('%s opens and closes through SideDrawerModal', (file) => {
    const source = read(file);
    expect(source).toMatch(/<SideDrawerModal[\s>]/);
    expect(source).not.toMatch(/maxWidth:\s*340/);
    expect(source).not.toMatch(/width:\s*'85%'/);
    expect(source).not.toMatch(/Dimensions\.get\('window'\)\.width/);
    expect(source).not.toMatch(/Animated\.timing/);
  });

  it('keeps the Modal on screen until the slide-out has finished', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/visible=\{mounted && focused\}/);
    expect(source).not.toMatch(/visible=\{visible\}/);
    expect(source).toMatch(/onShow=/);
  });

  it('can be dragged closed from the drawer or the dimmed list, without taking taps or scrolling', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/onMoveShouldSetPanResponderCapture/);
    expect(source).toMatch(/sideDrawerClaimsDrag\(/);
    expect(source).toMatch(/sideDrawerReleaseCloses\(/);
    expect(source.match(/\{\.\.\.drag\.panHandlers\}/g)?.length).toBe(2);
  });

  it('uses one motion curve and the reduce-motion setting', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/Easing\.bezier\(\.\.\.SIDE_DRAWER_CURVE\)/);
    expect(source).toMatch(/useAnimDuration\(SIDE_DRAWER_OPEN_MS\)/);
    expect(source).toMatch(/useAnimDuration\(SIDE_DRAWER_CLOSE_MS\)/);
    expect(source).not.toMatch(/Easing\.(in|out)\(/);
  });

  it('slides by the drawer width, not the window width', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/sideDrawerWidth\(/);
    expect(source).toMatch(/sideDrawerHiddenOffset\(/);
  });

  const SCREENS = [
    'screens/EmailListScreen.tsx',
    'screens/UnifiedInboxScreen.tsx',
    'screens/ContactsScreen.tsx',
    'screens/CalendarScreen.tsx',
  ];

  it.each(SCREENS)('%s opens its drawer when you swipe in from the screen edge', (file) => {
    const source = read(file);
    expect(source).toMatch(/useSideDrawerPull\(/);
    expect(source).toMatch(/<SideDrawerPullArea pull=\{/);
    expect(source).toMatch(/<(Sidebar|ContactsSidebar|CalendarSidebar)Drawer\s+visible=\{\w+\}\s+pull=\{drawerPull\}/);
  });

  it('has no edge swipe beside the tab rail, where the screen does not reach the edge', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/const enabled = EDGE_PULL_SUPPORTED && !isSplit;/);
    expect(source).toMatch(/\.enabled\(enabled\)/);
  });

  it('takes its window off the screen when an item leads to another tab, which freezes this one', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/const focused = useIsFocused\(\);/);
  });

  it('opens a calendar sheet only once the drawer is gone, as iOS drops a second modal', () => {
    const source = read('screens/CalendarScreen.tsx');
    const drawer = source.match(/<CalendarSidebarDrawer[\s\S]*?\n      \/>/)![0];
    expect(drawer).toMatch(/onDismiss=\{afterSidebar\.flush\}/);
    for (const prop of ['onImport', 'onManageSubscriptions', 'onCreate', 'onRename', 'onShare']) {
      expect(drawer).toMatch(new RegExp(`${prop}=\\{\\([^)]*\\) => openAfterSidebar\\(`));
    }
    expect(read('components/calendar/CalendarSidebarDrawer.tsx')).toMatch(/onDismiss=\{onDismiss\}/);
  });

  it('frees the screen as soon as a dragged drawer is out of sight', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source.match(/releaseVelocity\.current = [^;]+;\n\s*close\(\);/g)?.length).toBe(2);
  });

  it('starts closed on every open, even when the last slide was cut short by leaving the screen', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/if \(visible\) \{\s*if \(!shown\.current && !pulled\?\.current\) progress\.setValue\(0\);\s*setMounted\(true\);/);
  });

  it.each(DRAWERS)('%s hands the edge swipe to the drawer it slides out', (file) => {
    expect(read(file)).toMatch(/<SideDrawerModal[^>]*\bpull=\{pull\}/);
  });

  it('drives the same drawer from the edge strip, under the finger', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/\.hitSlop\(sideDrawerEdgeHitSlop\(/);
    expect(source).toMatch(/sideDrawerPullOffsets\(/);
    expect(source).not.toMatch(/manualActivation/);
    expect(source).toMatch(/sideDrawerPullProgress\(/);
    expect(source).toMatch(/sideDrawerReleaseOpens\(/);
  });

  it('leaves a swipe that starts in the edge strip to the drawer instead of the email row', () => {
    const source = read('components/SwipeableRow.tsx');
    expect(source).toMatch(/useContext\(SideDrawerPullGestureContext\)/);
    expect(source).toMatch(/\.hitSlop\(sideDrawerRowHitSlop\(/);
  });

  it('leaves the edge to the Back swipe on Android, with no edge gesture mounted at all', () => {
    const source = read('components/SideDrawerModal.tsx');
    expect(source).toMatch(/const EDGE_PULL_SUPPORTED = Platform\.OS === 'ios';/);
    expect(source).toMatch(/if \(!EDGE_PULL_SUPPORTED\) return children;/);
  });

  it('keeps the mail list from scrolling off with a swipe that starts in the edge strip', () => {
    expect(read('components/SideDrawerModal.tsx')).toMatch(/SideDrawerPullGestureContext\.Provider value=\{pull\.enabled \? pull\.gesture : null\}/);
    const list = read('components/SwipeLockedFlatList.tsx');
    expect(list).toMatch(/useContext\(SideDrawerPullGestureContext\)/);
    expect(list).toMatch(/requireExternalGestureToFail\(pullGesture\)/);
  });
});
