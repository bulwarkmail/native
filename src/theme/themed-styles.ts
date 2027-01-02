import type { ThemePalette } from './tokens';

/**
 * Makes a style sheet once per palette and shares it. A component drawn once
 * per row would otherwise build the whole sheet again for every row.
 * `useColors()` returns the same object for the same palette.
 */
export function themedStyles<T>(make: (c: ThemePalette) => T): (c: ThemePalette) => T {
  const sheets = new WeakMap<ThemePalette, T>();
  return (c) => {
    let sheet = sheets.get(c);
    if (!sheet) {
      sheet = make(c);
      sheets.set(c, sheet);
    }
    return sheet;
  };
}
