// Tabler Icons (MIT), the set the webmail draws. The SVG markup comes from
// scripts/generate-icons.mjs (src/widgets/glyphs.ts), from the same Tabler
// data as the app's icons. Widgets render them through SvgWidget, which
// rasterises an SVG string.

import { FILLED, OUTLINE } from './glyphs';

export type IconName = keyof typeof OUTLINE;
export type FilledIconName = keyof typeof FILLED;

/** Splits `#rrggbbaa` into an SVG colour plus opacity; rgba() is passed through. */
function paint(color: string): { value: string; opacity: string } {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(color);
  if (m) return { value: `#${m[1]}`, opacity: (parseInt(m[2], 16) / 255).toFixed(3) };
  return { value: color, opacity: '1' };
}

/** Outline Tabler icon as an SVG string (24 x 24 viewBox, stroke 2 like the web UI). */
export function icon(name: IconName, color: string, strokeWidth = 2): string {
  const { value, opacity } = paint(color);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" ` +
    `stroke="${value}" stroke-opacity="${opacity}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">` +
    `${OUTLINE[name]}</svg>`
  );
}

/** Filled Tabler icon (star, tag) as an SVG string. */
export function filledIcon(name: FilledIconName, color: string): string {
  const { value, opacity } = paint(color);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" ` +
    `fill="${value}" fill-opacity="${opacity}">${FILLED[name]}</svg>`
  );
}

/**
 * A progress ring (quota, task progress, countdown). `fraction` is clamped to
 * 0..1; the arc starts at 12 o'clock like the webmail's quota ring.
 */
export function ring(fraction: number, track: string, fill: string, strokeWidth = 6): string {
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const r = 32 - strokeWidth / 2;
  const c = 2 * Math.PI * r;
  const t = paint(track);
  const p = paint(fill);
  const arc = f > 0
    ? `<circle cx="32" cy="32" r="${r}" fill="none" stroke="${p.value}" stroke-opacity="${p.opacity}" stroke-width="${strokeWidth}" ` +
      `stroke-linecap="round" stroke-dasharray="${(f * c).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 32 32)"/>`
    : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">` +
    `<circle cx="32" cy="32" r="${r}" fill="none" stroke="${t.value}" stroke-opacity="${t.opacity}" stroke-width="${strokeWidth}"/>` +
    `${arc}</svg>`
  );
}
