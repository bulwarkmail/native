import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReaderActionBar } from '../ReaderActionBar';

const prefs = vi.hoisted(() => ({ showToolbarLabels: true, shortHeight: false }));
vi.mock('react-native', () => ({
  View: 'View',
  StyleSheet: { create: (styles: unknown) => styles, absoluteFillObject: {} },
}));
vi.mock('../../lib/use-layout', () => ({ useLayout: () => prefs }));
vi.mock('../../stores/settings-store', () => ({
  useSettingsStore: (select: (settings: typeof prefs) => boolean) => select(prefs),
}));

afterEach(() => {
  vi.restoreAllMocks();
  prefs.showToolbarLabels = true;
  prefs.shortHeight = false;
});

function renderBar(available: number, required: number, measured: { row?: number; natural?: number } = {}) {
  const updateWidth = vi.fn();
  const updateRequired = vi.fn();
  const view = (width?: number) => ({
    current: width === undefined ? null
      : { measure: (done: (x: number, y: number, width: number, height: number) => void) => done(0, 0, width, 40) },
  });
  vi.spyOn(React, 'useRef').mockReturnValueOnce(view(measured.row)).mockReturnValueOnce(view(measured.natural));
  vi.spyOn(React, 'useLayoutEffect').mockImplementationOnce((effect) => { effect(); });
  vi.spyOn(React, 'useState')
    .mockReturnValueOnce([available, updateWidth])
    .mockReturnValueOnce([required, updateRequired]);
  const bar = ReaderActionBar({ children: 'actions', style: {} });
  const row = bar.props.children;
  const [visible, probe] = row.props.children;
  return { mode: visible.props.value, identity: visible.key, row, probe, updateWidth, updateRequired };
}

describe('reader action captions', () => {
  it('decides independently for each bar, including exact fits and changes of text size', () => {
    expect(renderBar(350, 0).mode).toBe('icons');
    expect(renderBar(350, 420).mode).toBe('overflow');
    expect(renderBar(400, 390).mode).toBe('labels');
    expect(renderBar(420, 420).mode).toBe('labels');
    expect(renderBar(420, 421).mode).toBe('overflow');
  });

  it('lays the buttons out afresh when late buttons make the captions stop fitting, so none covers the back arrow', () => {
    const fitting = renderBar(324, 323);
    const overflowing = renderBar(324, 387);
    expect(fitting.identity).toBeTruthy();
    expect(overflowing.identity).not.toBe(fitting.identity);
    expect(renderBar(324, 322).identity).toBe(fitting.identity);
  });

  it('keeps measuring while icons are visible without adding touch or screen reader targets', () => {
    const { row, probe, updateWidth, updateRequired } = renderBar(300, 450);
    expect(probe.props).toMatchObject({
      pointerEvents: 'none', accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants',
    });
    const natural = probe.props.children;
    expect(natural.props.children.props.value).toBe('measure');
    row.props.onLayout({ nativeEvent: { layout: { width: 540 } } });
    natural.props.onLayout({ nativeEvent: { layout: { width: 410 } } });
    expect(updateWidth).toHaveBeenCalledWith(540);
    expect(updateRequired).toHaveBeenCalledWith(410);
  });

  it('takes the widths before the first frame, so a message does not open with icons that turn into captions', () => {
    const { updateWidth, updateRequired } = renderBar(0, 0, { row: 400, natural: 390 });
    expect(updateWidth).toHaveBeenCalledWith(400);
    expect(updateRequired).toHaveBeenCalledWith(390);
  });

  it('respects the global preference and short windows even with a stale overflow measurement', () => {
    prefs.showToolbarLabels = false;
    expect(renderBar(300, 450)).toMatchObject({ mode: 'icons', probe: false });
    prefs.showToolbarLabels = true;
    prefs.shortHeight = true;
    expect(renderBar(300, 450)).toMatchObject({ mode: 'icons', probe: false });
  });
});
