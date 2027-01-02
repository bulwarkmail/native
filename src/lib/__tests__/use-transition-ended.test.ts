import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderHook, unmountAllHooks } from '../../components/email/structured-mail/__tests__/render-native';
import { TRANSITION_FALLBACK_MS, useTransitionEnded } from '../use-transition-ended';

function mount(hasTransition: boolean) {
  let listener: ((e: { data: { closing: boolean } }) => void) | undefined;
  const navigation = { addListener: vi.fn((_name, l) => { listener = l; return () => { listener = undefined; }; }) };
  const hook = renderHook(() => useTransitionEnded(navigation as never, hasTransition));
  return { navigation, hook, emit: (closing: boolean) => { listener?.({ data: { closing } }); hook.rerender(); } };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { unmountAllHooks(); vi.useRealTimers(); });

describe('useTransitionEnded', () => {
  it('is true at once in a pane, which does not slide in', () => {
    const { navigation, hook } = mount(false);
    expect(hook.current).toBe(true);
    expect(navigation.addListener).not.toHaveBeenCalled();
  });

  it('turns true when the screen has opened, not when it closes', () => {
    const { hook, emit } = mount(true);
    expect(hook.current).toBe(false);
    emit(true);
    expect(hook.current).toBe(false);
    emit(false);
    expect(hook.current).toBe(true);
  });

  it('turns true without the event after a while', () => {
    const { hook } = mount(true);
    vi.advanceTimersByTime(TRANSITION_FALLBACK_MS);
    hook.rerender();
    expect(hook.current).toBe(true);
  });
});
