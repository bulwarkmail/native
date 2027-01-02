import type React from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false },
  processColor: (color: string) => `native ${color}`,
}));
vi.mock('react-native-svg', () => ({ RNSVGPath: 'Path', RNSVGSvgAndroid: 'Svg', RNSVGSvgIOS: 'Svg' }));

import { makeIcon, type IconProps } from '../icon';

type PathProps = { d: string; fill: { payload: string } | null; stroke: { payload: string } | null };

function pathsOf(props: IconProps): PathProps[] {
  const Icon = makeIcon('Tag', ['M7 7a1 1 0 1 0 2 0', 'M3 6v5l9 9']) as unknown as {
    type: (p: IconProps) => React.ReactElement<{ children: React.ReactElement<PathProps>[] }>;
  };
  return Icon.type(props).props.children.map((child) => child.props);
}

describe('drawing an icon', () => {
  it('draws an outline as one path, with nothing filled', () => {
    for (const fill of [undefined, 'none', 'transparent']) {
      const paths = pathsOf({ color: '#fff', fill });
      expect(paths.map((p) => p.d)).toEqual(['M7 7a1 1 0 1 0 2 0M3 6v5l9 9']);
      expect(paths[0].fill).toBeNull();
      expect(paths[0].stroke?.payload).toBe('native #fff');
    }
  });

  it('keeps the parts of a filled icon apart, so none cuts a hole into another', () => {
    const paths = pathsOf({ color: '#fff', fill: '#f00' });
    expect(paths.map((p) => p.d)).toEqual(['M7 7a1 1 0 1 0 2 0', 'M3 6v5l9 9']);
    expect(paths.every((p) => p.fill?.payload === 'native #f00')).toBe(true);
  });
});
