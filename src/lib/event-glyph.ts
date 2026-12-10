// The glyph a calendar row draws in front of an event's title: the cake for a
// birthday, the task box (ticked when done) for a task chip. The titles carry
// no emoji or box characters; the views draw these from the icon set.
import type { CalendarEvent } from '../api/types';
import { BIRTHDAY_CALENDAR_ID } from './birthday-calendar';
import { TASK_CHIP_ID_PREFIX } from './calendar-time-grid';

export type EventGlyphKind = 'birthday' | 'task-open' | 'task-done';

export function eventGlyphKind(event: Pick<CalendarEvent, 'id' | 'calendarIds' | 'progress'>): EventGlyphKind | null {
  if (event.id.startsWith(TASK_CHIP_ID_PREFIX)) return event.progress === 'completed' ? 'task-done' : 'task-open';
  if (event.calendarIds?.[BIRTHDAY_CALENDAR_ID]) return 'birthday';
  return null;
}
