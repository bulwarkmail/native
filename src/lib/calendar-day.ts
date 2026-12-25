import { endOfDay, isValid, parseISO } from 'date-fns';

// Search filters hold a day as "YYYY-MM-DD", meant in the device's time zone;
// the server compares instants (webmail date filters).

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** The local calendar day of a moment, as "YYYY-MM-DD". */
export function localDay(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The first moment of a local day, or null when it isn't a date. */
export function dayStart(day: string): Date | null {
  const date = parseISO(day);
  return isValid(date) ? date : null;
}

/** The last moment of a local day, or null when it isn't a date. */
export function dayEnd(day: string): Date | null {
  const start = dayStart(day);
  return start && endOfDay(start);
}
