// The message body's WebView reports a sideways flick so the reader can change
// messages (EmailBodyView's swipe detector). It measures the finger in the
// page's own coordinates. On iOS a vertical scroll of the reader pane moves
// the whole WebView along with the finger, so the page sees almost no
// vertical movement and a little sideways drift reads as a flick (#185).
// The pane knows when it was dragged: a flick that overlaps a pane drag was a
// scroll.

/** The longest flick the detector reports, in ms. */
export const BODY_SWIPE_MAX_MS = 700;

export interface PaneSwipeGuard {
  /** The pane's ScrollView started a drag. */
  noteDrag(now?: number): void;
  /** Whether a flick that lasted `durationMs` and was just reported should change messages. */
  accept(durationMs: number | undefined, now?: number): boolean;
}

export function createPaneSwipeGuard(): PaneSwipeGuard {
  let lastDragAt = Number.NEGATIVE_INFINITY;
  return {
    noteDrag(now = Date.now()) {
      lastDragAt = now;
    },
    accept(durationMs, now = Date.now()) {
      const ms = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
        ? durationMs
        : BODY_SWIPE_MAX_MS;
      // The report arrives a little after the finger lifted, so this start
      // is on the early side: a drag that began with the flick is caught.
      const startedAt = now - ms;
      return lastDragAt < startedAt;
    },
  };
}
