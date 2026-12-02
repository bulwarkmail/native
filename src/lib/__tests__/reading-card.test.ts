import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ useWindowDimensions: () => ({ width: 1180, height: 820 }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
import fs from 'node:fs';
import path from 'node:path';
import { MEASURE_RELEASED_ATTR, READING_CARD_GUTTER, READING_MEASURE, readingLayout } from '../mail-reading';
import { layoutFor } from '../use-layout';
import { buildBodyDocument } from '../email-body-document';
import { READING_WIDTHS, SETTINGS_KEY_MAP, SYNCED_SETTING_KEYS, mergeWithDefaults } from '../../stores/settings-store';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');
const tablet = layoutFor(1180, 820);

const base = {
  key: 'k', emptyLabel: '-', blockRemoteImages: false, cidMap: {}, isDark: false,
  messageSpacing: 'auto' as const, plainTextFont: 'sans' as const, quoteLabels: { show: 's', hide: 'h' },
};
const html = { ...base, rawHtml: '<p>Hi</p>', text: null };
const plain = { ...base, rawHtml: null, text: 'Hi' };
const measureRule = `body:not([${MEASURE_RELEASED_ATTR}]) { max-width: ${READING_MEASURE} !important; margin-left: auto !important; margin-right: auto !important; min-width: 0 !important; }`;

describe('reading width', () => {
  it('offers the webmail options in its order: Full width, Centered, About 80 characters', () => {
    expect(READING_WIDTHS).toEqual(['full', 'centered', 'comfortable']);
    const en = JSON.parse(read('../locales/en/common.json')).settings.accessibility.reading_width;
    expect([en.full, en.centered, en.comfortable]).toEqual(['Full width', 'Centered', 'About 80 characters']);
  });

  it('keeps the webmail setting name and values, so the choice syncs between devices', () => {
    expect(SYNCED_SETTING_KEYS).toContain('readingWidth');
    expect(SETTINGS_KEY_MAP.readingWidth).toBeUndefined();
    expect(mergeWithDefaults({}).readingWidth).toBe('full');
    expect(mergeWithDefaults({ readingWidth: 'centered' }).readingWidth).toBe('centered');
    expect(mergeWithDefaults({ readingWidth: 'comfortable' }).readingWidth).toBe('comfortable');
    expect(mergeWithDefaults({ readingWidth: 'narrow' } as never).readingWidth).toBe('full');
  });

  it('shows Centered as a card up to 882 wide whose body fills it', () => {
    expect(readingLayout('centered', tablet, 1)).toEqual({ cardWidth: 882, column: 'fill' });
    expect(readingLayout('centered', tablet, 2)).toEqual({ cardWidth: 882, column: 'fill' });
    expect(buildBodyDocument({ ...html, readingColumn: 'fill' }).html).not.toMatch(/max-width: (720px|80ch|60ch)/);
    expect(buildBodyDocument({ ...plain, readingColumn: 'fill' }).html).not.toMatch(/max-width: (720px|80ch|60ch)/);
  });

  it('holds About 80 characters to a 60ch column in a card sized to the text, like the webmail', () => {
    expect(READING_MEASURE).toBe('60ch');
    expect(readingLayout('comfortable', tablet, 1)).toEqual({ cardWidth: 14 * 44 + 32, column: 'measure' });
    expect(readingLayout('comfortable', tablet, 1.5)).toEqual({ cardWidth: 21 * 44 + 32, column: 'measure' });
    const htmlDoc = buildBodyDocument({ ...html, readingColumn: 'measure' }).html;
    expect(htmlDoc).toContain(measureRule);
    expect(htmlDoc).not.toContain('max-width: 720px');
    const plainDoc = buildBodyDocument({ ...plain, readingColumn: 'measure' }).html;
    expect(plainDoc).toContain(`body { max-width: ${READING_MEASURE}; margin-left: auto; margin-right: auto; }`);
    expect(plainDoc).not.toContain('max-width: 80ch');
    const monoDoc = buildBodyDocument({ ...plain, plainTextFont: 'mono', readingColumn: 'measure' }).html;
    expect(monoDoc).toContain('body { max-width: 80ch; margin-left: auto; margin-right: auto; }');
  });

  it('lets a mail laid out wider than the column out of it, and puts the column back when it fits again', () => {
    const view = read('components/EmailBodyView.tsx');
    expect(view).toContain(`var MEASURE_RELEASED = '${MEASURE_RELEASED_ATTR}';`);
    expect(view).toMatch(/nodeCall\(b, 'setAttribute', \[MEASURE_RELEASED, ''\]\);\s*var lifted = availWidth\(\);\s*nodeCall\(b, 'removeAttribute', \[MEASURE_RELEASED\]\);\s*var column = availWidth\(\);\s*if \(lifted > column \+ 1 && \(w\.scrollWidth > column \+ 1 \|\| growsWhenReleased\(b\)\)\) nodeCall\(b, 'setAttribute', \[MEASURE_RELEASED, ''\]\);/);
    expect(view).toMatch(/function growsWhenReleased\(b\)/);
    expect(view).toMatch(/rec\.attributeName === MEASURE_RELEASED/);
    expect(view).toMatch(/function shown\(el\)[\s\S]*?checkVisibility[\s\S]*?visibilityProperty: true/);
    expect(view).toMatch(/function shown\(el\)[\s\S]*?window\.getComputedStyle\(el\)\.visibility === 'hidden'[\s\S]*?details:not\(\[open\]\)/);
    expect(view).toMatch(/var px = declaredPx\(els\[i\]\), now = nodePart\(els\[i\], 'offsetWidth'\);\s*if \(px > now \+ 1 && shown\(els\[i\]\)\) \{ wide\.push\(els\[i\]\); before\.push\(now\); \}[\s\S]*?nodeCall\(b, 'setAttribute', \[MEASURE_RELEASED, ''\]\);[\s\S]*?nodePart\(wide\[j\], 'offsetWidth'\) > before\[j\] \+ 1[\s\S]*?nodeCall\(b, 'removeAttribute', \[MEASURE_RELEASED\]\);/);
    expect(view).toMatch(/function shown\(el\)[\s\S]*?while \(closed\)[\s\S]*?':scope > summary'/);
    expect(view).toMatch(/function declaredPx\(el\)[\s\S]*?\/\/ Shrink-to-fit:/);
  });

  it('zooms a pinch about the fingers when the column sits off the left edge', () => {
    const view = read('components/EmailBodyView.tsx');
    expect(view).toMatch(/cx0: \(t0\.clientX \+ t1\.clientX\) \/ 2 - ox,/);
    expect(view).toMatch(/var cx = \(t0\.clientX \+ t1\.clientX\) \/ 2 - pinch\.ox;/);
    expect(view).toMatch(/function originX\(\)[\s\S]*?nodePart\(b, 'clientLeft'\)/);
  });

  it('never shows a card on a phone, upright or on its side', () => {
    for (const width of READING_WIDTHS) {
      expect(readingLayout(width, layoutFor(393, 852), 1)).toBeNull();
      expect(readingLayout(width, layoutFor(932, 430), 1)).toBeNull();
    }
  });

  it('leaves Full width as it was', () => {
    expect(readingLayout('full', tablet, 1)).toBeNull();
    expect(buildBodyDocument(html).html).toContain('max-width: 720px');
    expect(buildBodyDocument(plain).html).toContain('max-width: 80ch');
    expect(buildBodyDocument(html).html).not.toContain(MEASURE_RELEASED_ATTR);
  });

  it('frames the card like the webmail: the pane less 20 a side', () => {
    expect(READING_CARD_GUTTER).toBe(20);
  });

  it('is wired into the message screen and offered in Settings only where it shows', () => {
    const screen = read('screens/EmailThreadScreen.tsx');
    expect(screen).toMatch(/const reading = readingLayout\(readingWidth, layout, textFactor\);/);
    expect(screen).toMatch(/style=\{reading \? \[styles\.readingCard, \{ maxWidth: reading\.cardWidth \}\] : styles\.paneFill\}/);
    expect(screen).toMatch(/readingColumn=\{reading\?\.column\}/);
    const settings = read('components/settings/AccessibilitySettings.tsx');
    expect(settings).toMatch(/\{isSplit && !readingWidthHidden && \(\s*<SettingItem\s+label=\{t\('settings\.accessibility\.reading_width\.label', 'Reading width'\)\}/);
    expect(settings).toContain("t('settings.accessibility.reading_width.centered', 'Centered')");
    expect(settings).toContain("t('settings.accessibility.reading_width.comfortable', 'About 80 characters')");
    expect(settings).toContain("const readingWidthHidden = useSettingHidden('readingWidth');");
    expect(settings).toMatch(/READING_WIDTHS\.filter\(\(width\) => width === readingWidth \|\| policyAllowsValue\('readingWidth', width, policyRules\)\)/);
  });
});
