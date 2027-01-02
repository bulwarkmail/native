import type { CalendarEvent } from '../api/types';

/** What the editor's Show as, Visibility and Status fields hold. */
export interface EventStatusChoice {
  status: 'confirmed' | 'tentative' | 'cancelled';
  freeBusyStatus: 'busy' | 'free';
  privacy: 'public' | 'private' | 'secret';
}

/**
 * The status, "show as" and visibility an editor save writes: all of them for
 * a new event, else those the user changed. Where an event has none, writing
 * the default is a change to the meeting: Stalwart mails every guest about
 * `confirmed` and `public` (measured on 1.0.3, 1.3.2 and 1.4.0). Port of the
 * webmail's savedStatusFields.
 */
export function savedStatusFields(event: CalendarEvent | null | undefined, choice: EventStatusChoice): Partial<EventStatusChoice> {
  if (!event) return { ...choice };
  const fields: Partial<EventStatusChoice> = {};
  if (choice.status !== (event.status ?? 'confirmed')) fields.status = choice.status;
  if (choice.freeBusyStatus !== (event.freeBusyStatus ?? 'busy')) fields.freeBusyStatus = choice.freeBusyStatus;
  if (choice.privacy !== (event.privacy ?? 'public')) fields.privacy = choice.privacy;
  return fields;
}
