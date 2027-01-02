export type CellBounds = { y: number; height: number };

export function rowAt(cells: Map<number, CellBounds>, y: number) {
  for (const [index, cell] of cells) {
    if (y >= cell.y && y < cell.y + cell.height) return index;
  }
  return -1;
}

export function selectionRange(initial: ReadonlySet<string>, keys: readonly string[], anchor: number, end: number) {
  const next = new Set(initial);
  for (let i = Math.min(anchor, end); i <= Math.max(anchor, end); i++) next.add(keys[i]);
  return next;
}

// Points per second. Increase speed as the fingers approach either edge.
export function edgeSpeed(y: number, height: number) {
  if (height <= 0) return 0;
  const band = Math.min(60, height / 3);
  const distance = Math.max(0, Math.min(y, height - y));
  return Math.max(0, 1 - distance / band) * (y < height / 2 ? -540 : 540);
}
