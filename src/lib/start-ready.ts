import React from 'react';
import { useLocaleStore } from '../stores/locale-store';
import { usePolicyStore } from '../stores/policy-store';
import { useSettingsStore } from '../stores/settings-store';

// What the first screen is drawn from: the user's settings (theme, text size,
// tab names, hidden tabs), language and the organisation's cached policy
// (tabs it turns off). They are read from AsyncStorage, so a screen drawn
// before that shows the defaults and jumps a moment later (#258).

// A store that never finishes must not keep the app blank.
const GIVE_UP_MS = 2_000;

/** Starts the reads that don't start by themselves. */
export function loadStartSettings(): void {
  void useSettingsStore.getState().hydrate();
  void useLocaleStore.getState().hydrate();
}

export function startSettingsLoaded(): boolean {
  return useSettingsStore.getState().hydrated
    && useLocaleStore.getState().hydrated
    && usePolicyStore.persist.hasHydrated();
}

/** Calls `ready` once, when all of it is loaded or after two seconds. Returns the cancel. */
export function whenStartSettingsLoaded(ready: () => void): () => void {
  let done = false;
  const offs: Array<() => void> = [];
  const stop = () => {
    done = true;
    clearTimeout(timer);
    for (const off of offs) off();
  };
  const finish = () => {
    if (done) return;
    stop();
    ready();
  };
  const check = () => { if (startSettingsLoaded()) finish(); };
  const timer = setTimeout(finish, GIVE_UP_MS);
  offs.push(
    useSettingsStore.subscribe(check),
    useLocaleStore.subscribe(check),
    usePolicyStore.persist.onFinishHydration(check),
  );
  check();
  return stop;
}

export function useStartSettingsLoaded(): boolean {
  const [loaded, setLoaded] = React.useState(startSettingsLoaded);
  React.useEffect(() => (loaded ? undefined : whenStartSettingsLoaded(() => setLoaded(true))), [loaded]);
  return loaded;
}
