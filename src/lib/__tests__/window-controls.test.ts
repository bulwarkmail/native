import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('react-native', () => ({ Platform: { OS: 'ios', isPad: true }, StyleSheet: { flatten: (s: unknown) => s } }));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaInsetsContext: { Provider: () => null },
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

import { besideInsets, clearOfWindowControls, leadingBesideWindowControls, topFromContext, withLeading } from '../window-controls';

const WINDOWED = { top: 0, right: 0, bottom: 20, left: 0 };
const BELOW_CONTROLS = { top: 44, right: 0, bottom: 20, left: 0 };

describe('clearOfWindowControls', () => {
  it('moves the top of an iPad window below its close, minimise and resize buttons', () => {
    expect(clearOfWindowControls(WINDOWED, BELOW_CONTROLS, true)).toEqual({ top: 44, right: 0, bottom: 20, left: 0 });
  });

  it('keeps a full-screen iPad, whose status bar already clears the buttons', () => {
    const fullScreen = { top: 24, right: 0, bottom: 20, left: 0 };
    expect(clearOfWindowControls(fullScreen, fullScreen, true)).toBe(fullScreen);
  });

  it('leaves phones alone', () => {
    expect(clearOfWindowControls(WINDOWED, BELOW_CONTROLS, false)).toBe(WINDOWED);
  });

  it('takes only the top from the adapted insets', () => {
    const adapted = { top: 44, right: 9, bottom: 9, left: 9 };
    expect(clearOfWindowControls(WINDOWED, adapted, true)).toEqual({ ...WINDOWED, top: 44 });
  });
});

const BESIDE_CONTROLS = { top: 0, right: 0, bottom: 20, left: 72 };

describe('leadingBesideWindowControls', () => {
  it('measures how far a header row has to start right of the window buttons', () => {
    expect(leadingBesideWindowControls(WINDOWED, BESIDE_CONTROLS, true)).toBe(72);
  });

  it('is zero full screen and on phones', () => {
    expect(leadingBesideWindowControls(WINDOWED, WINDOWED, true)).toBe(0);
    expect(leadingBesideWindowControls(WINDOWED, BESIDE_CONTROLS, false)).toBe(0);
  });
});

describe('besideInsets', () => {
  it('keeps a narrow window screen on the top row and moves its header right of the buttons', () => {
    expect(besideInsets(WINDOWED, BELOW_CONTROLS, 72, true)).toEqual({ insets: WINDOWED, leading: 72 });
  });

  it('keeps the panes beside the tab rail at the top without moving their headers', () => {
    expect(besideInsets(WINDOWED, BELOW_CONTROLS, 72, false)).toEqual({ insets: WINDOWED, leading: 0 });
  });

  it('falls back to below the buttons when the system reports no room beside them', () => {
    expect(besideInsets(WINDOWED, BELOW_CONTROLS, 0, true)).toEqual({ insets: BELOW_CONTROLS, leading: 0 });
  });
});

describe('withLeading', () => {
  it('adds the room beside the buttons to the header row\'s own start padding', () => {
    expect(withLeading({ paddingHorizontal: 8 }, 72)).toEqual([{ paddingHorizontal: 8 }, { paddingLeft: 80 }]);
    expect(withLeading({ paddingLeft: 4, padding: 12 }, 72)).toEqual([{ paddingLeft: 4, padding: 12 }, { paddingLeft: 76 }]);
  });

  it('returns the style untouched when no room is needed', () => {
    const style = { paddingHorizontal: 8 };
    expect(withLeading(style, 0)).toBe(style);
  });
});

describe('topFromContext', () => {
  it('takes the top of an iPad screen from the insets that clear the window controls', () => {
    expect(topFromContext(['top', 'left', 'right'], true)).toEqual(['left', 'right']);
    expect(topFromContext(undefined, true)).toEqual(['right', 'bottom', 'left']);
  });

  it('leaves bottom-only sheets, views without a top edge and phones to the native view', () => {
    expect(topFromContext(['bottom'], true)).toBeNull();
    expect(topFromContext([], true)).toBeNull();
    expect(topFromContext(['top', 'bottom'], false)).toBeNull();
  });
});

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('window controls wiring', () => {
  it('clears the controls for everything in the app window and in modals', () => {
    const app = read('App.tsx');
    expect(app.match(/<WindowControlsSafeArea>/g)?.length).toBeGreaterThanOrEqual(2);
    expect(read('src/components/SafeAreaModal.tsx')).toContain('<WindowControlsSafeArea>');
  });

  it('keeps the panes beside the tab rail at their usual top, without remounting tabs on resize', () => {
    const app = read('App.tsx');
    expect(app).toContain('screenLayout={besideRail}');
    expect(app).toContain('<BesideWindowControls shiftHeaders={!isSplit}>');
  });

  it('moves the header rows of tab and pushed screens beside the buttons', () => {
    const app = read('App.tsx');
    expect(app).toContain('<BesideWindowControls shiftHeaders>');
    for (const route of ['EmailThread', 'EmailSource', 'ContactDetail', 'GroupDetail', 'Scheduled']) {
      expect(app).toMatch(new RegExp(`HEADERS_BESIDE_WINDOW_CONTROLS = new Set\\([^)]*'${route}'`));
    }
    for (const screen of ['EmailListScreen', 'CalendarScreen', 'ContactsScreen', 'FilesScreen', 'SettingsScreen', 'UnifiedInboxScreen', 'EmailThreadScreen', 'EmailSourceScreen', 'ContactDetailScreen', 'GroupDetailScreen', 'ScheduledScreen']) {
      expect(read(`src/screens/${screen}.tsx`)).toMatch(/style=\{besideControls\(/);
    }
    expect(read('src/components/compose/ScheduledMessageView.tsx')).toMatch(/style=\{besideControls\(/);
  });

  it('gives every native SafeAreaView the window controls rule', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); continue; }
        if (!/\.tsx?$/.test(e.name) || p.endsWith('window-controls.tsx')) continue;
        if (/import \{[^}]*\bSafeAreaView\b[^}]*\} from 'react-native-safe-area-context'/.test(fs.readFileSync(p, 'utf8'))) offenders.push(p);
      }
    };
    walk(path.join(ROOT, 'src'));
    expect(offenders).toEqual([]);
  });
});
