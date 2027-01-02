import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderHook, unmountAllHooks } from '../../components/email/structured-mail/__tests__/render-native';
import { useGrowingList } from '../use-growing-list';

let waiting: Map<number, () => void>;
function idle() {
  const due = [...waiting.values()];
  waiting.clear();
  for (const run of due) run();
}

beforeEach(() => {
  waiting = new Map();
  let next = 1;
  vi.stubGlobal('requestIdleCallback', (run: () => void) => { waiting.set(next, run); return next++; });
  vi.stubGlobal('cancelIdleCallback', (handle: number) => { waiting.delete(handle); });
});
afterEach(() => {
  unmountAllHooks();
  vi.unstubAllGlobals();
});

const folders = (n: number) => Array.from({ length: n }, (_, i) => `folder ${i}`);

describe('useGrowingList', () => {
  it('starts with the first rows and adds the rest in portions', () => {
    const list = folders(70);
    const hook = renderHook(() => useGrowingList(list, 30, 30));
    expect(hook.current).toEqual(list.slice(0, 30));
    idle();
    expect(hook.current).toHaveLength(60);
    idle();
    expect(hook.current).toBe(list);
    expect(waiting.size).toBe(0);
  });

  it('shows a changed list in full once it has grown', () => {
    let list = folders(50);
    const hook = renderHook(() => useGrowingList(list, 30, 30));
    idle();
    list = folders(50).map((name) => `${name} (1)`);
    hook.rerender();
    expect(hook.current).toBe(list);
  });
});
