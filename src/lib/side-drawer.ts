export const SIDE_DRAWER_MAX_WIDTH = 288;
const SIDE_DRAWER_MAX_FRACTION = 0.85;

export const SIDE_DRAWER_OPEN_MS = 300;
export const SIDE_DRAWER_CLOSE_MS = 200;
export const SIDE_DRAWER_CURVE = [0.2, 0, 0, 1] as const;

const CLAIM_DISTANCE = 10;
const CLAIM_SLOPE = 1.5;
const CLOSE_FRACTION = 1 / 3;
const FLICK_VELOCITY = 0.5;
const KEEP_OPEN_VELOCITY = 0.2;
const PULL_CLAIM_DISTANCE = 8;
const PULL_FAIL_DY = 10;

export const SIDE_DRAWER_EDGE_WIDTH = 24;

export function sideDrawerWidth(windowWidth: number, startInset: number): number {
  return Math.round(Math.min(SIDE_DRAWER_MAX_WIDTH + startInset, windowWidth * SIDE_DRAWER_MAX_FRACTION));
}

export function sideDrawerHiddenOffset(width: number, rtl: boolean): number {
  return rtl ? width : -width;
}

function towardsEdge(d: number, rtl: boolean): number {
  return rtl ? d : -d;
}

export function sideDrawerDragProgress(dx: number, width: number, rtl: boolean): number {
  return Math.min(1, Math.max(0, 1 - towardsEdge(dx, rtl) / width));
}

export function sideDrawerClaimsDrag(dx: number, dy: number, rtl: boolean): boolean {
  return towardsEdge(dx, rtl) > CLAIM_DISTANCE && Math.abs(dx) > CLAIM_SLOPE * Math.abs(dy);
}

export function sideDrawerReleaseCloses(dx: number, vx: number, width: number, rtl: boolean): boolean {
  const velocity = towardsEdge(vx, rtl);
  if (velocity > FLICK_VELOCITY) return true;
  return towardsEdge(dx, rtl) > width * CLOSE_FRACTION && velocity > -KEEP_OPEN_VELOCITY;
}

export function sideDrawerRowHitSlop(rtl: boolean) {
  return rtl ? { right: -SIDE_DRAWER_EDGE_WIDTH } : { left: -SIDE_DRAWER_EDGE_WIDTH };
}

export function sideDrawerEdgeHitSlop(rtl: boolean) {
  return rtl ? { right: 0, width: SIDE_DRAWER_EDGE_WIDTH } : { left: 0, width: SIDE_DRAWER_EDGE_WIDTH };
}

export function sideDrawerPullOffsets(rtl: boolean) {
  const sign = rtl ? -1 : 1;
  return {
    activeOffsetX: sign * PULL_CLAIM_DISTANCE,
    failOffsetX: -sign * PULL_CLAIM_DISTANCE,
    failOffsetY: [-PULL_FAIL_DY, PULL_FAIL_DY] as [number, number],
  };
}

export function sideDrawerPullProgress(dx: number, width: number, rtl: boolean): number {
  return Math.min(1, Math.max(0, -towardsEdge(dx, rtl) / width));
}

export function sideDrawerReleaseOpens(dx: number, vx: number, width: number, rtl: boolean): boolean {
  const velocity = -towardsEdge(vx, rtl);
  if (velocity > FLICK_VELOCITY) return true;
  return -towardsEdge(dx, rtl) > width * CLOSE_FRACTION && velocity > -KEEP_OPEN_VELOCITY;
}
