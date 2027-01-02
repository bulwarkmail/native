/**
 * Keeps only selected ids that are still present and selectable in the visible
 * file list. Hidden rows (filtered out by search or dotfile toggle, or gone
 * after a refresh) and shared-with-me rows are dropped so batch actions and
 * counts match what is on screen.
 */
export function pruneFileSelection(
  selection: ReadonlySet<string>,
  visible: ReadonlyArray<{ id: string; isShared?: boolean }>,
): Set<string> {
  const kept = new Set<string>();
  if (selection.size === 0) return kept;
  for (const row of visible) {
    if (!row.isShared && selection.has(row.id)) kept.add(row.id);
  }
  return kept;
}
