import { beforeEach, describe, expect, it } from 'vitest';
import { computeFitZoom } from '../mail-reading';
import { DEVICE_LOCAL_KEYS, SYNCED_SETTING_KEYS, useSettingsStore } from '../../stores/settings-store';

describe('persistent message zoom (#217)', () => {
  beforeEach(() => {
    useSettingsStore.getState().reset();
  });

  it('defaults to 100 and stays device-local', () => {
    expect(useSettingsStore.getState().messageZoom).toBe(100);
    expect(DEVICE_LOCAL_KEYS.has('messageZoom')).toBe(true);
    expect(SYNCED_SETTING_KEYS).not.toContain('messageZoom');
  });

  it('keeps fluid emails filling the viewport width across zoom levels', () => {
    const avail = 360;
    for (const z of [0.75, 1, 1.25, 1.5]) {
      const virtualW = avail / z;
      const res = computeFitZoom(avail, virtualW, z);
      expect(res.layoutW).toBeCloseTo(virtualW, 4);
      expect(res.layoutW * res.fit).toBeCloseTo(avail, 4);
    }
  });

  it('fits fixed-width emails at 75% and honours zoom-in at 125% and 150%', () => {
    const avail = 360;
    const fixed = 600;
    const fit100 = computeFitZoom(avail, fixed, 1);
    expect(fit100.layoutW).toBe(600);
    expect(fit100.fit).toBeCloseTo(0.6, 4);

    const fit75 = computeFitZoom(avail, fixed, 0.75);
    expect(fit75.layoutW).toBe(600);
    expect(fit75.fit).toBeCloseTo(0.6, 4);

    const fit125 = computeFitZoom(avail, fixed, 1.25);
    expect(fit125.layoutW).toBe(600);
    expect(fit125.fit).toBeCloseTo(0.75, 4);

    const fit150 = computeFitZoom(avail, fixed, 1.5);
    expect(fit150.layoutW).toBe(600);
    expect(fit150.fit).toBeCloseTo(0.9, 4);
  });
});
