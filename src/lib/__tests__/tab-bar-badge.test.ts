import { describe, expect, it } from 'vitest';
import { tabBarBadgeMetrics } from '../tab-bar-badge';

describe('tabBarBadgeMetrics (#244)', () => {
  it('returns compact defaults at font scale 1.0 and below', () => {
    expect(tabBarBadgeMetrics(1)).toEqual({
      fontSize: 10,
      minWidth: 16,
      height: 16,
      lineHeight: 16,
      borderRadius: 8,
      paddingHorizontal: 4,
      top: 1,
      end: -8,
    });
    expect(tabBarBadgeMetrics(0.85)).toEqual(tabBarBadgeMetrics(1));
    expect(tabBarBadgeMetrics(Number.NaN)).toEqual(tabBarBadgeMetrics(1));
  });

  it('caps badge scaling at 1.25 for large font scales', () => {
    const scaled = tabBarBadgeMetrics(1.35);
    expect(scaled).toEqual({
      fontSize: 13,
      minWidth: 20,
      height: 20,
      lineHeight: 20,
      borderRadius: 10,
      paddingHorizontal: 5,
      top: 1,
      end: -8,
    });
    expect(tabBarBadgeMetrics(2.0)).toEqual(scaled);
  });

  it('uses logical end positioning instead of right for RTL', () => {
    const metrics = tabBarBadgeMetrics(1.2);
    expect(metrics.end).toBe(-8);
    expect('right' in metrics).toBe(false);
  });
});
