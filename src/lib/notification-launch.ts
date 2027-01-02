import type { NotificationTapPayload } from './push-notifications';

export const NOTIFICATION_OPEN_MAX_WAIT_MS = 2500;

let initialTapPromise: Promise<NotificationTapPayload | null> | null = null;

interface OpenGate {
  id: number;
  promise: Promise<void>;
  release: () => void;
  timer: ReturnType<typeof setTimeout>;
}

let gateSeq = 0;
let activeGate: OpenGate | null = null;

async function readInitialTap(): Promise<NotificationTapPayload | null> {
  try {
    const mod = await import('./push-notifications');
    return typeof mod.getInitialNotificationTap === 'function'
      ? await mod.getInitialNotificationTap()
      : null;
  } catch {
    return null;
  }
}

export function peekInitialNotificationTap(): Promise<NotificationTapPayload | null> {
  if (!initialTapPromise) {
    initialTapPromise = readInitialTap();
  }
  return initialTapPromise;
}

export async function consumeInitialNotificationTap(): Promise<NotificationTapPayload | null> {
  const pending = initialTapPromise;
  initialTapPromise = null;
  return (await pending) ?? readInitialTap();
}

export function beginNotificationOpen(
  until?: Promise<unknown>,
  maxWaitMs = NOTIFICATION_OPEN_MAX_WAIT_MS,
): () => void {
  const prev = activeGate;
  const id = ++gateSeq;
  let settled = false;
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (activeGate?.id === id) activeGate = null;
    resolve();
  };
  const timer = setTimeout(finish, maxWaitMs);
  activeGate = { id, promise, release: finish, timer };
  if (prev) prev.release();
  if (until) void until.then(finish, finish);
  return finish;
}

export function attachNotificationOpenPromise(until: Promise<unknown>): void {
  const gate = activeGate;
  if (!gate) return;
  const release = gate.release;
  void until.then(release, release);
}

export function isNotificationOpenActive(): boolean {
  return activeGate !== null;
}

export function waitForNotificationOpen(): Promise<void> {
  return activeGate ? activeGate.promise : Promise.resolve();
}

export function resetNotificationLaunchForTests(): void {
  initialTapPromise = null;
  if (activeGate) activeGate.release();
  activeGate = null;
}
