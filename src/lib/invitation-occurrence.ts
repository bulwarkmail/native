import type { CalendarEvent } from '../api/types';
import { sameRecurrenceId } from './calendar-cancellation';
import { getInvitationDisplayRange } from './calendar-invitation';

/** Undefined if absent, null if ambiguous. Neither can answer for the series. */
export function invitationOccurrence(events: readonly CalendarEvent[], request: Partial<CalendarEvent>): CalendarEvent | null | undefined {
  if (!request.uid || !request.recurrenceId) return null;
  const matches = events.filter((e) => !e.isShared && e.uid === request.uid && sameRecurrenceId(e, request));
  return matches.length > 1 ? null : matches[0];
}

/** A reschedule can be stored at either the new start or the original date. */
export async function loadInvitationOccurrence(
  request: Partial<CalendarEvent>,
  load: (after: string, before: string) => Promise<CalendarEvent[]>,
): Promise<CalendarEvent | null> {
  if (!request.uid || !request.recurrenceId) return null;
  const moved = getInvitationDisplayRange(request);
  const original = getInvitationDisplayRange({
    start: request.recurrenceId, timeZone: request.recurrenceIdTimeZone ?? request.timeZone,
  });
  const day = 86400000;
  const tried = new Set<number>();
  for (const range of [moved, original]) {
    const at = (range?.instant ?? range?.start)?.getTime();
    if (at == null || !Number.isFinite(at) || tried.has(at)) continue;
    tried.add(at);
    const events = await load(new Date(at - day).toISOString(), new Date(at + day).toISOString());
    const match = invitationOccurrence(events, request);
    if (match !== undefined) return match;
  }
  return null;
}
