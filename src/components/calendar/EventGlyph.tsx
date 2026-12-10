import React from 'react';
import { Cake, Square, SquareCheck } from '../icons';
import { eventGlyphKind } from '../../lib/event-glyph';
import type { CalendarEvent } from '../../api/types';

const GLYPHS = { birthday: Cake, 'task-open': Square, 'task-done': SquareCheck } as const;

/**
 * The cake or task box in front of an event title, drawn inline in the
 * title's <Text> and followed by a space; nothing for other events.
 */
export function EventGlyph({ event, size, color }: {
  event: Pick<CalendarEvent, 'id' | 'calendarIds' | 'progress'>;
  size: number;
  color: string;
}) {
  const kind = eventGlyphKind(event);
  if (!kind) return null;
  const Icon = GLYPHS[kind];
  return (
    <>
      <Icon size={size} color={color} />
      {' '}
    </>
  );
}
