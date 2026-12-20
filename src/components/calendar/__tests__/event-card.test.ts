import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  StyleSheet: { create: <T,>(styles: T) => styles },
  useWindowDimensions: () => ({ width: 412, height: 915, scale: 2.625, fontScale: 1 }),
}));
vi.mock('../../icons', () => ({ Clock: 'Clock', MapPin: 'MapPin', Users: 'Users' }));
vi.mock('../EventGlyph', () => ({ EventGlyph: 'EventGlyph' }));
vi.mock('../../../theme/colors', () => ({ useColors: () => ({}), useCvdColor: () => (c: string) => c }));
vi.mock('../../../lib/calendar-locale', () => ({ useCalendarLocale: () => ({ locale: undefined, t: (_k: string, f: string) => f }) }));
vi.mock('../../../stores/locale-store', () => ({ useLocaleStore: (sel: (s: { t: (_k: string, f: string) => string }) => unknown) => sel({ t: (_k, f) => f }) }));

import { phoneTimeColumnWidth } from '../EventCard';

describe('EventCard phone time column width (#234)', () => {
  it('fits Ganztägig at normal scale and scales smoothly up to 1.5x', () => {
    expect(phoneTimeColumnWidth(0.85)).toBe(76);
    expect(phoneTimeColumnWidth(1.0)).toBeGreaterThanOrEqual(74);
    expect(phoneTimeColumnWidth(1.35)).toBeGreaterThanOrEqual(100);
    expect(phoneTimeColumnWidth(2.5)).toBe(114);
  });
});

describe('EventCard wide agenda all-day label (#236)', () => {
  it('renders plain muted text instead of a clipped blue pill badge', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'EventCard.tsx'), 'utf8');
    expect(src).not.toMatch(/allDayBadge/);
    expect(src).not.toMatch(/backgroundColor:\s*c\.primaryBg/);
    expect(src).not.toMatch(/borderRadius:\s*radius\.full/);
    expect(src).toMatch(/allDayText:\s*\{[^}]*flexShrink:\s*0/);
  });
});
