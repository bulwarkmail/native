import React from 'react';
import { describe, expect, it, vi } from 'vitest';

const i18nState = { isRTL: false };

vi.mock('react-native', () => ({
  I18nManager: {
    get isRTL() {
      return i18nState.isRTL;
    },
  },
}));

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  Path: 'Path',
}));

import { makeIcon } from '../icon';

function renderIcon(name: string) {
  const Icon = makeIcon(name, ['M5 12l14 0']);
  const fn = (Icon as unknown as { type: (props: Record<string, unknown>) => React.ReactElement<{ style?: unknown }> }).type;
  return fn({ size: 20, color: '#fff' });
}

describe('RTL icon mirroring (#233)', () => {
  it('mirrors directional icons only when I18nManager.isRTL is true', () => {
    for (const name of ['ArrowLeft', 'ArrowRight', 'ChevronLeft', 'ChevronRight', 'Reply', 'Forward', 'LogOut', 'ExternalLink']) {
      i18nState.isRTL = false;
      const ltr = renderIcon(name);
      expect(ltr.props.style, `${name} LTR`).toBeUndefined();

      i18nState.isRTL = true;
      const rtl = renderIcon(name);
      expect(rtl.props.style, `${name} RTL`).toEqual([{ transform: [{ scaleX: -1 }] }, undefined]);
    }
  });

  it('never mirrors non-directional icons in RTL', () => {
    i18nState.isRTL = true;
    for (const name of ['Mail', 'Search', 'ChevronDown', 'Star']) {
      const rtl = renderIcon(name);
      expect(rtl.props.style, name).toBeUndefined();
    }
  });
});
