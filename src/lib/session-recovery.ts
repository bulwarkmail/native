/**
 * Bringing the session back up after it failed to come up: a session
 * discovery the server refused (Stalwart's maxConcurrentRequests in the burst
 * of a launch, #172), a server that could not be reached, a network that was
 * off. The account then stays on what is cached for it with no live session,
 * and nothing that needs one (push, the foreground refresh, a pull to
 * refresh) reaches the server. retrySession loads it again; this decides when.
 */
import { AppState, type AppStateStatus } from 'react-native';
import { useAuthStore } from '../stores/auth-store';
import { useNetworkStore } from '../stores/network-store';

let running: Promise<void> | null = null;

/**
 * Loads the active account's session again when it has none. Resolves once
 * that attempt ended, whatever its outcome; at once with a live session.
 * Calls that come while one runs share it.
 */
export function recoverSession(): Promise<void> {
  const { activeAccountId, session } = useAuthStore.getState();
  if (!activeAccountId || session) return Promise.resolve();
  if (!running) {
    running = useAuthStore.getState().retrySession()
      .then(() => undefined, () => undefined)
      .finally(() => { running = null; });
  }
  return running;
}

/** `load` after recoverSession: a pull to refresh that also reconnects. */
export async function refreshWithSession<T>(load: () => Promise<T>): Promise<T> {
  await recoverSession();
  return load();
}

// Waits between tries while the app is in the foreground and online but the
// session still isn't up (a server error, a login page in front of it). The
// last one repeats.
export const SESSION_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

/**
 * Tries again whenever the app comes to the foreground or the network comes
 * back, while signed in, and meanwhile on a backoff (SESSION_RETRY_DELAYS_MS)
 * as long as the app is in the foreground and online. Returns the stop
 * function.
 */
export function watchSessionRecovery(): () => void {
  let last: AppStateStatus = AppState.currentState;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const wanted = () => {
    const { isAuthenticated, activeAccountId, session, reauth } = useAuthStore.getState();
    return !stopped && isAuthenticated && !!activeAccountId && !session && !reauth
      && last === 'active' && useNetworkStore.getState().online;
  };
  const schedule = () => {
    if (timer || !wanted()) return;
    const delay = SESSION_RETRY_DELAYS_MS[Math.min(attempt, SESSION_RETRY_DELAYS_MS.length - 1)];
    timer = setTimeout(() => {
      timer = null;
      if (!wanted()) return;
      attempt += 1;
      void recoverSession().then(schedule);
    }, delay);
  };

  const appState = AppState.addEventListener('change', (next) => {
    const cameBack = next === 'active' && last !== 'active';
    last = next;
    if (next !== 'active') cancel();
    if (cameBack) void recoverSession().then(schedule);
  });
  const stopNetwork = useNetworkStore.subscribe((state, prev) => {
    if (!state.online) cancel();
    if (state.online && !prev.online) void recoverSession().then(schedule);
  });
  const stopAuth = useAuthStore.subscribe((state, prev) => {
    if (state.session) {
      attempt = 0;
      cancel();
    } else if (prev.session || state.activeAccountId !== prev.activeAccountId || prev.reauth !== state.reauth) {
      schedule();
    }
  });
  schedule();
  return () => {
    stopped = true;
    cancel();
    appState.remove();
    stopNetwork();
    stopAuth();
  };
}
