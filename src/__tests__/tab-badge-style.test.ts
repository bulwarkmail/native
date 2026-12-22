import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { iconOnlyTabBarStyle, tabBarBadgeMetrics } from '../lib/tab-bar-badge';

describe('Mail tab badge offset (#242)', () => {
  it('keeps the Mail unread badge clear of the top tab bar border', () => {
    const app = fs.readFileSync(path.resolve(__dirname, '..', '..', 'App.tsx'), 'utf8');
    const block = app.match(/tabBarBadgeStyle:\s*\{[\s\S]*?\}/);
    expect(block).not.toBeNull();
    expect(block![0]).not.toMatch(/top:\s*-/);
    expect(block![0]).toMatch(/\.\.\.tabBarBadgeMetrics\(fontScale\)/);
    const metrics = tabBarBadgeMetrics(1);
    expect(metrics.top).toBe(1);
    expect(metrics.paddingHorizontal).toBe(4);
    expect(metrics.end).toBe(-8);
  });
});

describe('icon-only tab bar (#257)', () => {
  it('is lower on iOS and stays clear of the home indicator; Android and phones without one keep theirs', () => {
    const style = iconOnlyTabBarStyle('ios', 34)!;
    expect(style.height).toBeLessThan(49 + 34);
    // The indicator takes the lowest 13 pt.
    expect(style.paddingBottom).toBeGreaterThan(13);
    expect(iconOnlyTabBarStyle('ios', 0)).toBeNull();
    expect(iconOnlyTabBarStyle('android', 48)).toBeNull();
  });
});
