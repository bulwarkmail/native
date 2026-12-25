import { describe, it, expect, vi, beforeEach } from 'vitest';

const getInitialNotificationTap = vi.fn();

vi.mock('../push-notifications', () => ({
  getInitialNotificationTap: (...args: unknown[]) => getInitialNotificationTap(...args),
}));

import {
  attachNotificationOpenPromise,
  beginNotificationOpen,
  consumeInitialNotificationTap,
  isNotificationOpenActive,
  peekInitialNotificationTap,
  resetNotificationLaunchForTests,
  waitForNotificationOpen,
} from '../notification-launch';

describe('notification-launch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNotificationLaunchForTests();
  });

  it('shares one initial tap read between peek and consume', async () => {
    const payload = { emailId: 'e1', threadId: 't1', subject: 'Hello' };
    getInitialNotificationTap.mockResolvedValueOnce(payload);

    const peeked = await peekInitialNotificationTap();
    const consumed = await consumeInitialNotificationTap();

    expect(peeked).toEqual(payload);
    expect(consumed).toEqual(payload);
    expect(getInitialNotificationTap).toHaveBeenCalledTimes(1);

    getInitialNotificationTap.mockResolvedValueOnce(null);
    expect(await consumeInitialNotificationTap()).toBeNull();
    expect(getInitialNotificationTap).toHaveBeenCalledTimes(2);
  });

  it('reads again when the tap reached the app only after the first look', async () => {
    getInitialNotificationTap.mockResolvedValueOnce(null);
    expect(await peekInitialNotificationTap()).toBeNull();
    const late = { emailId: 'e2', threadId: 't2' };
    getInitialNotificationTap.mockResolvedValueOnce(late);
    expect(await consumeInitialNotificationTap()).toEqual(late);
  });

  it('holds waiters until the attached load promise settles', async () => {
    let resolveLoad!: () => void;
    const load = new Promise<void>((res) => { resolveLoad = res; });

    beginNotificationOpen(undefined, 5000);
    expect(isNotificationOpenActive()).toBe(true);
    attachNotificationOpenPromise(load);

    let released = false;
    const waiter = waitForNotificationOpen().then(() => { released = true; });
    await Promise.resolve();
    expect(released).toBe(false);

    resolveLoad();
    await waiter;
    expect(released).toBe(true);
    expect(isNotificationOpenActive()).toBe(false);
  });

  it('releases waiters after the safety timeout', async () => {
    beginNotificationOpen(new Promise(() => undefined), 20);
    expect(isNotificationOpenActive()).toBe(true);

    await waitForNotificationOpen();
    expect(isNotificationOpenActive()).toBe(false);
  });
});
