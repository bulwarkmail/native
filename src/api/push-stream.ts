// Live updates from the JMAP EventSource (SSE), with the lifecycle the plain
// `react-native-sse` EventSource lacks:
//
// - reconnect with back-off after a network error (the library only re-polls
//   when the XHR reaches DONE with a status; a dropped socket - iOS
//   suspension, Wi-Fi → cellular - fires `error` with status 0 and then
//   nothing ever happens again);
// - a fresh Authorization header on every (re)connect, and an immediate
//   reconnect when the OAuth token rotates (the library reuses the headers it
//   was constructed with, so after a refresh every retry sent the stale
//   bearer: 401 → error → retry every 5 s forever);
// - a 90 s ping watchdog and a periodic recycle so the accumulated
//   `responseText` cannot grow without bound;
// - fallback to polling when the stream is refused (proxy without SSE, TLS
//   client certificate that XHR cannot present, repeated failures);
// - a catch-up after every reconnect: a reopened stream does not replay the
//   events it missed, so one state check reports what changed meanwhile
//   (webmail #1553, see StateBaseline).

import { jmapClient, AuthenticationError } from './jmap-client';
import { CAPABILITIES } from './types';
import type { JMAPMethodCall, StateChange } from './types';
import { getClientCertAlias } from '../lib/client-cert';
import { accountSupports } from '../lib/account-capability';

export type StateChangeHandler = (change: StateChange) => void;

/**
 * The states a push session knows, keyed `<accountId>:<type>`. `known` is the
 * last state seen from the stream or a catch-up check; `reported` holds the
 * states already handed to onStateChange, which a later stream event for the
 * same state skips. A silent prime (the first check of a session) fills
 * `known` only: it can read a state before that state's push event arrives,
 * and the event still has to be reported. Pass one baseline to successive
 * startLiveUpdates calls to carry it over a closed stream (backgrounding).
 */
export interface StateBaseline {
  known: Record<string, string>;
  reported: Record<string, string>;
}

export function createStateBaseline(): StateBaseline {
  return { known: {}, reported: {} };
}

// What the catch-up check reads, per capability: the types the app's stores,
// the Scheduled list, Files and device sync react to.
const CATCH_UP_TYPES: ReadonlyArray<[string, readonly string[]]> = [
  [CAPABILITIES.MAIL, ['Mailbox', 'Email', 'Thread']],
  [CAPABILITIES.SUBMISSION, ['EmailSubmission']],
  [CAPABILITIES.CALENDARS, ['Calendar', 'CalendarEvent']],
  [CAPABILITIES.CONTACTS, ['AddressBook', 'ContactCard']],
  [CAPABILITIES.FILES, ['FileNode']],
];

/**
 * The current state of every type the app follows, in every account the
 * session lets it use that type with: `<type>/get` with no ids returns just
 * the state. One request, split only where the server's maxCallsInRequest
 * asks for it; a refused batch or method is left out.
 */
export async function fetchCatchUpStates(): Promise<Array<{ accountId: string; type: string; state: string }>> {
  const session = jmapClient.currentSession;
  if (!session) return [];
  const targets: Array<{ accountId: string; type: string; capability: string }> = [];
  for (const [accountId, account] of Object.entries(session.accounts ?? {})) {
    for (const [capability, types] of CATCH_UP_TYPES) {
      if (!accountSupports(account, session.capabilities, capability)) continue;
      for (const type of types) targets.push({ accountId, type, capability });
    }
  }
  const max = Math.max(1, jmapClient.getMaxCallsInRequest?.() ?? 16);
  const out: Array<{ accountId: string; type: string; state: string }> = [];
  for (let start = 0; start < targets.length; start += max) {
    const group = targets.slice(start, start + max);
    const using = [CAPABILITIES.CORE, ...new Set(group.map((t) => t.capability))];
    const calls: JMAPMethodCall[] = group.map((t, i) => [
      `${t.type}/get`,
      { accountId: t.accountId, ids: [], properties: ['id'] },
      String(start + i),
    ]);
    let responses: JMAPMethodCall[];
    try {
      responses = (await jmapClient.request(calls, using)).methodResponses ?? [];
    } catch {
      continue;
    }
    for (const [method, result, callId] of responses) {
      if (method === 'error') continue;
      const target = targets[Number(callId)];
      const state = (result as { state?: unknown })?.state;
      if (!target || typeof state !== 'string' || !state) continue;
      out.push({ accountId: target.accountId, type: target.type, state });
    }
  }
  return out;
}

/**
 * A stream event minus the states already reported (by a catch-up check or
 * an earlier event); null when nothing is left. Records what passes.
 */
export function filterReportedStates(baseline: StateBaseline, change: StateChange): StateChange | null {
  const changed: StateChange['changed'] = {};
  for (const [accountId, states] of Object.entries(change.changed ?? {})) {
    for (const [type, state] of Object.entries(states ?? {})) {
      if (!state) continue;
      const key = `${accountId}:${type}`;
      if (baseline.reported[key] === state) continue;
      (changed[accountId] ??= {})[type] = state;
      baseline.known[key] = state;
      baseline.reported[key] = state;
    }
  }
  return Object.keys(changed).length > 0 ? { ...change, changed } : null;
}

/**
 * One catch-up check: read the current states and return what changed since
 * the baseline as a StateChange (null when nothing did). A type with no
 * baseline yet is recorded silently, so a session's first check only primes
 * it. A key a stream event moved while the request was out is left alone:
 * that event was reported, and its state may be newer than the response.
 * When `isStale()` says the session closed meanwhile, nothing is recorded.
 */
export async function checkStateChanges(
  baseline: StateBaseline,
  isStale: () => boolean = () => false,
): Promise<StateChange | null> {
  if (jmapClient.isRateLimited?.()) return null;
  const previous = { ...baseline.known };
  const states = await fetchCatchUpStates();
  if (isStale()) return null;
  const changed: StateChange['changed'] = {};
  for (const { accountId, type, state } of states) {
    const key = `${accountId}:${type}`;
    if (baseline.known[key] !== previous[key]) continue;
    const known = baseline.known[key];
    if (known !== undefined && known !== state) {
      (changed[accountId] ??= {})[type] = state;
      baseline.reported[key] = state;
    }
    baseline.known[key] = state;
  }
  return Object.keys(changed).length > 0 ? { '@type': 'StateChange', changed } : null;
}

// Server pings every 30 s; consider the stream dead after three missed ones.
const PING_SECONDS = 30;
const PING_TIMEOUT_MS = 90_000;
// Recycle a healthy stream periodically to bound the XHR buffer.
const RECYCLE_MS = 30 * 60_000;
const RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 40_000, 60_000];
// After this many consecutive failed connects the stream is given up on and
// polling takes over for the rest of the session.
const MAX_CONSECUTIVE_FAILURES = 6;

export const POLL_INTERVAL_MS = 5_000;
export const SLOW_POLL_INTERVAL_MS = 20_000;

interface SseEvent {
  type?: string;
  data?: string;
  message?: string;
  xhrStatus?: number;
}

interface EventSourceLike {
  addEventListener: (type: string, handler: (event: SseEvent) => void) => void;
  removeEventListener: (type: string, handler: (event: SseEvent) => void) => void;
  close: () => void;
}

type EventSourceCtor = new (
  url: string,
  options: { headers: Record<string, string>; pollingInterval?: number; timeoutBeforeConnection?: number },
) => EventSourceLike;

function eventSourceImpl(): EventSourceCtor {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('react-native-sse').default as EventSourceCtor;
}

export interface LiveUpdatesOptions {
  onStateChange: StateChangeHandler;
  onError?: (error: Error) => void;
  /** Called when the stream is abandoned for polling. */
  onFallback?: (reason: string) => void;
  /** Returns false while the app is backgrounded; polling pauses. */
  isActive?: () => boolean;
  /**
   * The states reported so far. Pass the one a closed session used to catch
   * up on what changed while no stream was open; a new one primes itself.
   */
  baseline?: StateBaseline;
}

export interface LiveUpdatesHandle {
  /** Tear everything down (stream, timers, polling). */
  close: () => void;
  /** Drop the current stream and connect again (foreground resume). */
  reconnect: () => void;
  /** 'sse' | 'polling' | 'closed' */
  readonly mode: 'sse' | 'polling' | 'closed';
  /**
   * True while the event stream is open and its pings keep arriving (the
   * watchdog drops it after three missed ones): the server is reachable.
   */
  readonly healthy: boolean;
}

function buildEventSourceUrl(template: string): string {
  return template
    .replace('{types}', '*')
    .replace('{closeafter}', 'no')
    .replace('{ping}', String(PING_SECONDS));
}

/**
 * Polling fallback: `Mailbox/get` + `Email/get` with empty id lists return
 * the current state tokens; a change in either is reported as a StateChange
 * for the primary account. One request in flight at a time, paused while
 * backgrounded.
 */
export function startPolling(
  onStateChange: StateChangeHandler,
  interval = POLL_INTERVAL_MS,
  isActive: () => boolean = () => true,
  /** The last known state per type, so the first poll reports what changed since. */
  knownStates: (accountId: string) => Record<string, string | undefined> = () => ({}),
): () => void {
  let accountId: string;
  try {
    accountId = jmapClient.accountId;
  } catch {
    return () => undefined;
  }
  const stateCache: Record<string, string> = {};
  for (const [type, state] of Object.entries(knownStates(accountId))) {
    if (state) stateCache[type] = state;
  }
  let inFlight = false;
  let stopped = false;

  const tick = async () => {
    if (stopped || inFlight || !isActive()) return;
    if ('isConnected' in jmapClient && !jmapClient.isConnected) return;
    inFlight = true;
    try {
      // Only the states are read. An explicit property list keeps Stalwart
      // 1.0's unfinished JMAP Metadata out of the Mailbox/get (see api/email).
      const res = await jmapClient.request(
        [
          ['Mailbox/get', { accountId, ids: [], properties: ['id'] }, 'm'],
          ['Email/get', { accountId, ids: [] }, 'e'],
        ],
        [CAPABILITIES.CORE, CAPABILITIES.MAIL],
      );

      const changed: Record<string, string> = {};
      for (const [method, result] of res.methodResponses) {
        if (method === 'error') continue;
        const type = method.replace('/get', '');
        const newState = (result as { state?: string }).state;
        if (newState && stateCache[type] && stateCache[type] !== newState) {
          changed[type] = newState;
        }
        if (newState) stateCache[type] = newState;
      }

      if (Object.keys(changed).length > 0) {
        onStateChange({ '@type': 'StateChange', changed: { [accountId]: changed } });
      }
    } catch {
      // Silently retry on next interval
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => { void tick(); }, interval);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/**
 * Start live updates: SSE when the session advertises an eventSourceUrl and
 * no client certificate is in play, polling otherwise. Resolves to a handle
 * that can be closed or told to reconnect.
 */
export async function startLiveUpdates(opts: LiveUpdatesOptions): Promise<LiveUpdatesHandle> {
  const isActive = opts.isActive ?? (() => true);
  const safeOnStateChange: StateChangeHandler = (change) => {
    try {
      opts.onStateChange(change);
    } catch (err) {
      opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  let mode: 'sse' | 'polling' | 'closed' = 'closed';
  let stopPolling: (() => void) | null = null;
  let es: EventSourceLike | null = null;
  let esHandlers: Array<[string, (event: SseEvent) => void]> = [];
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let recycleTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;
  let closed = false;
  let streamOpen = false;
  let unsubscribeTokenRefresh: (() => void) | null = null;
  const baseline = opts.baseline ?? createStateBaseline();
  let checkInFlight = false;
  let checkAgain = false;

  // After every successful (re)connect: the stream does not replay what it
  // missed. A reconnect while a check is out queues one more check, since
  // the running one may have read its states before what the stream missed
  // happened; any further ones join that. One still out when the session
  // closes is dropped, so it can't block or skew the next one.
  const catchUp = async () => {
    if (closed) return;
    if (checkInFlight) {
      checkAgain = true;
      return;
    }
    checkInFlight = true;
    try {
      do {
        checkAgain = false;
        try {
          const change = await checkStateChanges(baseline, () => closed);
          if (change && !closed) safeOnStateChange(change);
        } catch {
          // the next reconnect checks again
        }
      } while (checkAgain && !closed);
    } finally {
      checkInFlight = false;
      checkAgain = false;
    }
  };

  const session = jmapClient.currentSession;
  const template = session?.eventSourceUrl;
  const { login } = jmapClient;
  /** The stream's header, null while the client holds another login. */
  const authHeader = (): string | null => {
    try {
      return jmapClient.authHeaderFor(login);
    } catch {
      return null;
    }
  };
  let connects = 0;
  const certAlias = template ? await getClientCertAlias(template).catch(() => null) : null;

  const clearTimers = () => {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (recycleTimer) { clearTimeout(recycleTimer); recycleTimer = null; }
  };

  const dropStream = () => {
    streamOpen = false;
    if (es) {
      for (const [type, handler] of esHandlers) {
        try { es.removeEventListener(type, handler); } catch { /* ignore */ }
      }
      esHandlers = [];
      try { es.close(); } catch { /* ignore */ }
      es = null;
    }
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (recycleTimer) { clearTimeout(recycleTimer); recycleTimer = null; }
  };

  const fallbackToPolling = (reason: string) => {
    if (closed) return;
    dropStream();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (mode !== 'polling') {
      mode = 'polling';
      opts.onFallback?.(reason);
      // From the states the stream knew: what changed while it was failing
      // is reported by the first poll, and only once.
      stopPolling = startPolling(
        (change) => {
          const fresh = filterReportedStates(baseline, change);
          if (fresh) safeOnStateChange(fresh);
        },
        SLOW_POLL_INTERVAL_MS,
        isActive,
        (accountId) => ({
          Mailbox: baseline.known[`${accountId}:Mailbox`],
          Email: baseline.known[`${accountId}:Email`],
        }),
      );
    }
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      fallbackToPolling('stream failed repeatedly');
      return;
    }
    const delay = RECONNECT_DELAYS_MS[Math.min(consecutiveFailures, RECONNECT_DELAYS_MS.length - 1)];
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
  };

  const armWatchdog = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      // No ping for 90 s: the socket is dead even though the XHR never said so.
      dropStream();
      consecutiveFailures += 1;
      scheduleReconnect();
    }, PING_TIMEOUT_MS);
  };

  const connect = async () => {
    if (closed || !template) return;
    if (!isActive()) return; // resumed later by reconnect()
    const own = ++connects;
    dropStream();
    // An account change under way: one that goes through closes this handle,
    // one that doesn't leaves the stream to come back.
    if (authHeader() === null) {
      scheduleReconnect();
      return;
    }
    try {
      await jmapClient.ensureFreshToken();
    } catch {
      // the 401 path below handles a stale token
    }
    // Closed, or connected again (onTokenRefresh), meanwhile.
    if (closed || own !== connects) return;
    const authorization = authHeader();
    if (authorization === null) {
      scheduleReconnect();
      return;
    }
    const url = buildEventSourceUrl(template);
    let source: EventSourceLike;
    try {
      const Impl = eventSourceImpl();
      // pollingInterval 0 disables the library's own re-poll on DONE; every
      // reconnect goes through scheduleReconnect so headers stay fresh.
      source = new Impl(url, {
        headers: { Authorization: authorization },
        pollingInterval: 0,
        timeoutBeforeConnection: 0,
      });
    } catch (err) {
      opts.onError?.(err instanceof Error ? err : new Error(String(err)));
      consecutiveFailures += 1;
      scheduleReconnect();
      return;
    }
    es = source;
    mode = 'sse';

    const on = (type: string, handler: (event: SseEvent) => void) => {
      source.addEventListener(type, handler);
      esHandlers.push([type, handler]);
    };

    on('open', () => {
      if (closed || es !== source) return;
      consecutiveFailures = 0;
      streamOpen = true;
      armWatchdog();
      void catchUp();
      if (recycleTimer) clearTimeout(recycleTimer);
      recycleTimer = setTimeout(() => {
        if (closed || es !== source) return;
        dropStream();
        void connect();
      }, RECYCLE_MS);
    });
    on('ping', () => {
      if (closed || es !== source) return;
      armWatchdog();
    });
    on('state', (event) => {
      if (closed || es !== source) return;
      armWatchdog();
      try {
        const data: StateChange = JSON.parse(typeof event === 'string' ? event : event.data ?? '');
        // A catch-up check and the stream can report one state in either order.
        const fresh = filterReportedStates(baseline, data);
        if (fresh) safeOnStateChange(fresh);
      } catch {
        // Ignore malformed events
      }
    });
    on('close', () => {
      if (closed || es !== source) return;
      dropStream();
      scheduleReconnect();
    });
    on('error', (event) => {
      if (closed || es !== source) return;
      dropStream();
      const status = event?.xhrStatus ?? 0;
      if (status === 401) {
        // Stale bearer: refresh and come straight back with the new header.
        void jmapClient.forceRefreshToken(login).then(
          (refreshed) => {
            if (closed) return;
            if (refreshed) {
              consecutiveFailures = 0;
              void connect();
            } else {
              consecutiveFailures += 1;
              opts.onError?.(new AuthenticationError('Live updates rejected: session expired'));
              scheduleReconnect();
            }
          },
          () => {
            consecutiveFailures += 1;
            scheduleReconnect();
          },
        );
        return;
      }
      if (status >= 400) {
        // The endpoint answered but refused the stream (proxy without SSE,
        // rate limit, server error): don't hammer it.
        consecutiveFailures += 2;
        opts.onError?.(new Error(`Live updates stream refused: ${status}`));
        scheduleReconnect();
        return;
      }
      // status 0: socket dropped / no network. Back off and retry.
      consecutiveFailures += 1;
      scheduleReconnect();
    });
  };

  if (!template || certAlias) {
    mode = 'polling';
    opts.onFallback?.(certAlias ? 'client certificate in use' : 'server has no eventSourceUrl');
    stopPolling = startPolling(safeOnStateChange, POLL_INTERVAL_MS, isActive);
  } else {
    unsubscribeTokenRefresh = jmapClient.onTokenRefresh(() => {
      if (closed || mode !== 'sse' || authHeader() === null) return;
      // New bearer: the open stream still carries the old one for its
      // lifetime, which is fine, but every reconnect from now on must use
      // the new header - recycle now so a pending stale retry can't loop.
      dropStream();
      consecutiveFailures = 0;
      void connect();
    });
    await connect();
  }

  return {
    get mode() {
      return mode;
    },
    get healthy() {
      return mode === 'sse' && streamOpen;
    },
    close: () => {
      closed = true;
      mode = 'closed';
      clearTimers();
      dropStream();
      unsubscribeTokenRefresh?.();
      unsubscribeTokenRefresh = null;
      stopPolling?.();
      stopPolling = null;
    },
    reconnect: () => {
      if (closed) return;
      if (mode === 'polling') {
        // No stream to go back to: polling keeps running on its own.
        if (!template || certAlias) return;
        // The stream was given up on after failed connects (a spell
        // offline): try it again, and catch up once it opens.
        stopPolling?.();
        stopPolling = null;
        mode = 'closed';
      }
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      consecutiveFailures = 0;
      dropStream();
      void connect();
    },
  };
}
