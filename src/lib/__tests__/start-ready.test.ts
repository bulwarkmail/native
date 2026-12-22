import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #258: the tab bar was drawn with the default settings and lost its names a
// moment later, once the stored settings had been read.

const h = vi.hoisted(() => {
  const store = () => {
    const listeners = new Set<() => void>();
    const state = { hydrated: false, hydrate: () => undefined };
    return {
      getState: () => state,
      subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      load: () => { state.hydrated = true; for (const fn of [...listeners]) fn(); },
      listeners,
      state,
    };
  };
  return { settings: store(), locale: store(), policy: store() };
});

vi.mock('../../stores/settings-store', () => ({ useSettingsStore: h.settings }));
vi.mock('../../stores/locale-store', () => ({ useLocaleStore: h.locale }));
vi.mock('../../stores/policy-store', () => ({
  usePolicyStore: { persist: { hasHydrated: () => h.policy.state.hydrated, onFinishHydration: h.policy.subscribe } },
}));

import { startSettingsLoaded, whenStartSettingsLoaded } from '../start-ready';

beforeEach(() => {
  vi.useFakeTimers();
  for (const s of Object.values(h)) { s.state.hydrated = false; s.listeners.clear(); }
});
afterEach(() => vi.useRealTimers());

describe('the settings the first screen is drawn from', () => {
  it('are ready only once settings, language and policy have all been read', () => {
    const ready = vi.fn();
    whenStartSettingsLoaded(ready);
    h.settings.load();
    h.locale.load();
    expect(startSettingsLoaded()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    h.policy.load();
    expect(ready).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('do not keep the app blank when a read never finishes', () => {
    const ready = vi.fn();
    whenStartSettingsLoaded(ready);
    h.settings.load();
    vi.advanceTimersByTime(2_000);
    expect(ready).toHaveBeenCalledTimes(1);
  });
});
