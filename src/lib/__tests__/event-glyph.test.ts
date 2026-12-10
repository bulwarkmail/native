// Birthdays and task chips get their glyph from the icon set, drawn by the
// calendar views in front of the title, not as an emoji or box character
// inside the title.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateBirthdayEvents } from '../birthday-calendar';
import { eventGlyphKind } from '../event-glyph';
import type { CalendarEvent, ContactCard } from '../../api/types';

describe('eventGlyphKind', () => {
  it('marks a birthday with the cake and keeps the title plain', () => {
    const contact = {
      id: 'c1',
      name: { full: 'Nora Lindqvist' },
      anniversaries: { b: { '@type': 'Anniversary', kind: 'birth', date: '1990-03-14' } },
    } as unknown as ContactCard;
    const [event] = generateBirthdayEvents([contact], '2026-03-01T00:00:00', '2026-03-31T00:00:00');
    expect(event.title).toBe('Nora Lindqvist (36)');
    expect(eventGlyphKind(event)).toBe('birthday');
  });

  it('draws nothing for an ordinary event', () => {
    expect(eventGlyphKind({ id: 'e1', calendarIds: { cal: true } } as unknown as CalendarEvent)).toBeNull();
  });

  it('is drawn by every calendar view that shows titles', () => {
    const dir = join(__dirname, '..', '..', 'components', 'calendar');
    for (const file of ['MonthView.tsx', 'EventCard.tsx', 'EventBlock.tsx']) {
      expect(readFileSync(join(dir, file), 'utf8'), file).toContain('<EventGlyph ');
    }
    for (const file of ['WeekView.tsx', 'TimeGridScrollView.tsx']) {
      const src = readFileSync(join(dir, file), 'utf8');
      expect(src.match(/glyphEvent=\{/g)?.length, file).toBe(2);
    }
  });
});
