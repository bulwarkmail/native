import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DARK_COLORS, LIGHT_COLORS } from '../tokens';
import { parseColor, relativeLuminance } from '../../lib/event-colors';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

function contrastRatio(fg: string, bg: string): number {
  const a = relativeLuminance(parseColor(fg)!);
  const b = relativeLuminance(parseColor(bg)!);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const BANNER_FILES = [
  'screens/CalendarScreen.tsx',
  'screens/ContactsScreen.tsx',
  'components/contacts/ContactImportSheet.tsx',
  'components/calendar/ICalSubscriptionSheet.tsx',
  'components/calendar/ICalImportSheet.tsx',
];

describe('error banner contrast (#226)', () => {
  it('never pairs c.errorBg with c.errorForeground on tinted error banners', () => {
    for (const rel of BANNER_FILES) {
      const src = read(rel);
      expect(src, rel).toContain('backgroundColor: c.errorBg');
      expect(src, rel).not.toMatch(/errorText:\s*\{[^}]*c\.errorForeground/);
      expect(src, rel).toMatch(/errorText:\s*\{[^}]*color:\s*c\.error\b/);
    }
  });

  it('keeps c.error readable against c.errorBg in dark and light themes', () => {
    expect(contrastRatio(DARK_COLORS.errorForeground, DARK_COLORS.errorBg)).toBeLessThan(1.5);
    expect(contrastRatio(LIGHT_COLORS.errorForeground, LIGHT_COLORS.errorBg)).toBeLessThan(1.5);
    expect(contrastRatio(DARK_COLORS.error, DARK_COLORS.errorBg)).toBeGreaterThanOrEqual(4.0);
    expect(contrastRatio(LIGHT_COLORS.error, LIGHT_COLORS.errorBg)).toBeGreaterThanOrEqual(3.8);
  });
});
