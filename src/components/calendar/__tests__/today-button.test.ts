// The today button writes the day number over the pack's plain calendar glyph,
// whose date cell is empty in the Tabler version both apps draw.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('react-native-svg', () => ({ RNSVGPath: 'Path', RNSVGSvgAndroid: 'Svg', RNSVGSvgIOS: 'Svg' }));

function glyphOf(icon: unknown): string[] {
  const memo = icon as { type: (p: object) => { props: { children: { props: { d: string } }[] } } };
  // Filled, because an outline is drawn with its parts in one path.
  return memo.type({ fill: '#000' }).props.children.map((child) => child.props.d);
}

describe('today button', () => {
  it('draws nothing in the date cell of the calendar glyph', async () => {
    const { Calendar } = await import('../../icons');
    // Tabler before 3.52 printed a "1" there (M11 15h1, M12 15v3), under the day number.
    const glyph = glyphOf(Calendar);
    expect(glyph).toHaveLength(4);
    expect(glyph.filter((d) => /^M1[12] 15/.test(d))).toEqual([]);
  });

  it('draws the calendar glyph from the icon module under the day number', () => {
    const screen = readFileSync(join(__dirname, '..', '..', '..', 'screens', 'CalendarScreen.tsx'), 'utf8');
    const button = screen.slice(screen.indexOf("'Go to today'"), screen.indexOf('styles.todayIconText'));
    expect(button).toContain('<CalendarIcon size={24} color={c.text} />');
    expect(screen).toMatch(/Calendar as CalendarIcon,[\s\S]*?\} from '\.\.\/components\/icons'/);
  });
});
