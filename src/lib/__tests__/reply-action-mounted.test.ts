import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderHook, unmountAllHooks } from '../../components/email/structured-mail/__tests__/render-native';
import { useAuthStore } from '../../stores/auth-store';
import { useReplyAction } from '../reply-action';

const WAIT = 500;

function mount(prepare: () => Promise<unknown> = () => new Promise(() => undefined), wanted = true) {
  const open = vi.fn();
  const props = { wanted, ready: false, focused: true };
  const hook = renderHook(() => useReplyAction({
    wanted: props.wanted,
    message: props.ready ? 'M1' : null,
    focused: props.focused,
    waitMs: WAIT,
    start: (message) => ({ prepared: prepare(), open: () => open(message) }),
  }));
  return { open, props, hook };
}

beforeEach(() => {
  vi.useFakeTimers();
  useAuthStore.setState({ activeAccountId: 'acct-a' });
});
afterEach(() => {
  unmountAllHooks();
  vi.useRealTimers();
});

describe('a Reply from a notification', () => {
  it('opens the composer once, when the message is here and its saved replies are in', async () => {
    const { open, props, hook } = mount(() => Promise.resolve());
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
    props.ready = true;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('M1');
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).toHaveBeenCalledTimes(1);
    expect(hook.current.opened.current).toBe(true);
  });

  it('leaves a composer opened from the list during the wait alone, and replies once the reader is back', async () => {
    const { open, props, hook } = mount();
    props.ready = true;
    hook.rerender();
    props.focused = false;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
    expect(hook.current.opened.current).toBe(false);
    props.focused = true;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('waits for the reader to be on show before it starts', async () => {
    const { open, props, hook } = mount();
    props.ready = true;
    props.focused = false;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
    props.focused = true;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens nothing once the reader is gone', async () => {
    const { open, props, hook } = mount();
    props.ready = true;
    hook.rerender();
    hook.unmount();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens nothing once the message went back to the pane, which replies instead', async () => {
    const { open, props, hook } = mount();
    props.ready = true;
    hook.rerender();
    hook.current.handBack();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
    expect(hook.current.opened.current).toBe(false);
  });

  it('opens nothing under another account', async () => {
    const { open, props, hook } = mount();
    props.ready = true;
    hook.rerender();
    useAuthStore.setState({ activeAccountId: 'acct-b' });
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens no second composer after the user replied to the message by hand during the wait', async () => {
    const { open, props, hook } = mount();
    props.ready = true;
    hook.rerender();
    hook.current.settle();
    props.focused = false;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    props.focused = true;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
    expect(hook.current.opened.current).toBe(true);
  });

  it('opens no composer when the user replied by hand before the message was in', async () => {
    const { open, props, hook } = mount(() => Promise.resolve());
    hook.current.settle();
    props.ready = true;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
  });

  it('does nothing for a message opened without Reply', async () => {
    const { open, props, hook } = mount(() => Promise.resolve(), false);
    props.ready = true;
    hook.rerender();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(open).not.toHaveBeenCalled();
  });
});
