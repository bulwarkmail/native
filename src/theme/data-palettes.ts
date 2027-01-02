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

// The hue of each tag colour in degrees, and gray for what hardly has one.
const TAG_COLOR_HUES: ReadonlyArray<readonly [TagColorName, number]> = [
  ['red', 0], ['orange', 25], ['amber', 38], ['yellow', 46], ['lime', 84], ['green', 142], ['teal', 173],
  ['cyan', 189], ['blue', 217], ['indigo', 239], ['purple', 271], ['pink', 330], ['red', 360],
];
const MIN_CHROMA = 40;

/** The tag colour closest to a `#rrggbb` one: the webmail takes any colour for a tag, the app has these. */
export function nearestTagColor(hex: string): TagColorName {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  if (chroma < MIN_CHROMA) return 'gray';
  const sector = max === r ? (g - b) / chroma + 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
  const hue = (sector * 60) % 360;
  const distance = ([, at]: readonly [TagColorName, number]) => Math.abs(at - hue);
  const [name] = TAG_COLOR_HUES.reduce((best, next) => (distance(next) < distance(best) ? next : best));
  // A light red is a pink to the eye.
  return name === 'red' && min > 140 ? 'pink' : name;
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
