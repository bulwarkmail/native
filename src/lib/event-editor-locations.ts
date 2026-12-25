import type { CalendarEvent, EventLocation, VirtualLocation } from '../api/types';

// The event editor has one field for the place and one for the meeting link.
// They show the first entry of the event's maps; the entries after it, and
// what the first one holds besides its name or address (coordinates, a
// description, the link's name), have no field and stay as they are.

type Entries<T> = Record<string, T>;

function first<T>(map: Entries<T> | null | undefined): [string, T] | undefined {
  return Object.entries(map ?? {})[0];
}

/** The place the editor shows for `event`. */
export function detectLocation(event: CalendarEvent | null | undefined): string {
  return first(event?.locations)?.[1]?.name || '';
}

/** The meeting link the editor shows for `event`. */
export function detectVideoUrl(event: CalendarEvent | null | undefined): string {
  return first(event?.virtualLocations)?.[1]?.uri || '';
}

/**
 * `map` with `change` made to its first entry, or with `added` when it has
 * none; without a `change` the first entry goes. Null when nothing is left:
 * a field sent as `undefined` would keep the server's value.
 */
function withFirst<T>(map: Entries<T> | null | undefined, change: Partial<T> | null, added: Entries<T>): Entries<T> | null {
  const entries = Object.entries(map ?? {});
  if (!change) {
    const rest = entries.slice(1);
    return rest.length > 0 ? Object.fromEntries(rest) : null;
  }
  if (entries.length === 0) return added;
  const [[key, value], ...rest] = entries;
  return Object.fromEntries([[key, { ...value, ...change }], ...rest]);
}

type LocationFields = Pick<CalendarEvent, 'locations' | 'virtualLocations'>;

/**
 * The location fields to save for the texts in the editor. A field whose text
 * is still the event's is left out, so the server keeps what it has.
 */
export function locationFieldsToSave(
  event: CalendarEvent | null | undefined,
  location: string,
  videoUrl: string,
): LocationFields {
  const fields: LocationFields = {};
  const name = location.trim();
  if (name !== detectLocation(event).trim()) {
    fields.locations = withFirst<EventLocation>(event?.locations, name ? { name } : null, {
      'loc-1': { '@type': 'Location', name },
    });
  }
  const uri = videoUrl.trim();
  if (uri !== detectVideoUrl(event).trim()) {
    fields.virtualLocations = withFirst<VirtualLocation>(event?.virtualLocations, uri ? { uri } : null, {
      'vloc-1': { '@type': 'VirtualLocation', name: 'Video call', uri },
    });
  }
  return fields;
}
