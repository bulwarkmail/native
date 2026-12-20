// The message body's WebView reports a sideways flick so the reader can change
// messages (EmailBodyView's swipe detector). It measures the finger in the
// page's own coordinates. On iOS a vertical scroll of the reader pane moves
// the whole WebView along with the finger, so the page sees almost no
// vertical movement and a little sideways drift reads as a flick (#185).
// The pane knows when it was dragged: a flick that overlaps a pane drag was a
// scroll.

/** The longest flick the detector reports, in ms. */
export const BODY_SWIPE_MAX_MS = 700;
/** Extra buffer after a pane drag/scroll to absorb WebView-to-JS bridge delay. */
export const DRAG_COOLDOWN_MS = 150;

export interface PaneSwipeGuard {
  /** The pane's ScrollView started a drag. */
  noteDrag(now?: number): void;
  /** The pane's ScrollView changed vertical scroll offset. */
  noteScroll(now?: number): void;
  /** The pane's ScrollView finished a drag. */
  noteDragEnd(now?: number): void;
  /** Whether a flick that lasted `durationMs` and was just reported should change messages. */
  accept(durationMs: number | undefined, now?: number): boolean;
}

export function createPaneSwipeGuard(): PaneSwipeGuard {
  let lastDragAt = Number.NEGATIVE_INFINITY;
  let dragging = false;
  return {
    noteDrag(now = Date.now()) {
      dragging = true;
      lastDragAt = now;
    },
    noteScroll(now = Date.now()) {
      lastDragAt = now;
    },
    noteDragEnd(now = Date.now()) {
      dragging = false;
      lastDragAt = now;
    },
    accept(durationMs, now = Date.now()) {
      if (dragging) return false;
      const ms = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
        ? durationMs
        : BODY_SWIPE_MAX_MS;
      // The report arrives a little after the finger lifted, so this start
      // is on the early side: a drag that began with the flick or ended just
      // before it is caught.
      const startedAt = now - ms;
      return lastDragAt < startedAt - DRAG_COOLDOWN_MS;
    },
  };
}
