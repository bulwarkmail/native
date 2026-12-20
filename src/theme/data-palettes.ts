// Theme-independent data palettes and names shared by runtime stores,
// background device sync, and discovery helpers (never import React theme
// hooks or a single dark/light palette object from module scope).

export const TAG_COLOR_NAMES = [
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'teal',
  'cyan',
  'indigo',
  'amber',
  'lime',
  'gray',
] as const;

export type TagColorName = (typeof TAG_COLOR_NAMES)[number];

const TAG_COLOR_NAME_SET: ReadonlySet<string> = new Set(TAG_COLOR_NAMES);

export function isTagColorName(value: string): value is TagColorName {
  return TAG_COLOR_NAME_SET.has(value);
}

// Deterministic fallback order for calendars without an explicit server colour:
// blue, green, purple, orange, red, pink, teal, indigo. Values match the
// previous dark-palette calendar constants so stored/synced Android colours
// stay stable.
export const CALENDAR_FALLBACK_COLORS = [
  '#60a5fa',
  '#4ade80',
  '#a78bfa',
  '#fbbf24',
  '#f87171',
  '#f472b6',
  '#2dd4bf',
  '#818cf8',
] as const;

export function calendarFallbackColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  return CALENDAR_FALLBACK_COLORS[Math.abs(hash) % CALENDAR_FALLBACK_COLORS.length];
}
