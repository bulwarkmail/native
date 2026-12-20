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
