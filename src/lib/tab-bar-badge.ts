/**
 * Sizing for the Mail tab unread badge. Scaling the box and font together
 * keeps counts such as `12` or `99+` from truncating when system font scale
 * grows, and `end` anchors the badge on the trailing side in LTR and RTL.
 */
export function tabBarBadgeMetrics(fontScale: number) {
  const scale = Math.min(Math.max(Number.isFinite(fontScale) ? fontScale : 1, 1), 1.25);
  const height = Math.round(16 * scale);
  return {
    fontSize: Math.round(10 * scale),
    minWidth: height,
    height,
    lineHeight: height,
    borderRadius: height / 2,
    paddingHorizontal: Math.round(4 * scale),
    top: 1,
    end: -8,
  };
}

/**
 * The bottom tab bar on iOS with Show Toolbar Labels off. The navigator's
 * height has room for the names, and the whole home indicator area below;
 * icons alone looked lost over that gap (#257). The bar gets lower and reaches
 * a little into that area, still clear of the indicator itself. Android's
 * inset can be the navigation buttons, so it stays as it is.
 */
export function iconOnlyTabBarStyle(os: string, bottomInset: number): { height: number; paddingBottom: number } | null {
  if (os !== 'ios' || bottomInset <= 0) return null;
  const paddingBottom = Math.max(bottomInset - 12, 0);
  return { height: 44 + paddingBottom, paddingBottom };
}
