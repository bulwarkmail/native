import { beforeEach, describe, expect, it, vi } from 'vitest';

// Validate every emitted colour string with the same rules react-native-android-widget enforces.
vi.mock('react-native-android-widget', async () => {
  const COLOR = /^(#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba\(.*\))$/i;
  const checkColors = (widget: string, style: Record<string, unknown> = {}) => {
    for (const [key, value] of Object.entries(style)) {
      if (/colou?r$/i.test(key) && !(typeof value === 'string' && COLOR.test(value))) {
        throw new Error(`${widget} ${key}: ${JSON.stringify(value)} is not a colour the widget renderer reads`);
      }
    }
  };
  type Widget = { __name__: string; convertProps: (props: { style?: Record<string, unknown> }) => unknown };
  const checked = (module: Record<string, unknown>) => {
    for (const value of Object.values(module)) {
      if (typeof value !== 'function' || !('__name__' in value)) continue;
      const widget = value as unknown as Widget;
      const convert = widget.convertProps;
      widget.convertProps = (props) => {
        checkColors(widget.__name__, props.style);
        return convert(props);
      };
    }
    return module;
  };
  const { convertCommonStyle } = await import('react-native-android-widget/lib/commonjs/widgets/utils/style.utils' as string);
  const { convertClickAction } = await import('react-native-android-widget/lib/commonjs/widgets/utils/click-action' as string);
  function SvgWidget() { return null; }
  SvgWidget.__name__ = 'SvgWidget';
  SvgWidget.convertProps = (props: { style?: object; svg: unknown }) => {
    if (typeof props.svg !== 'string') throw new Error('widgets draw inline SVG strings only');
    return { ...convertCommonStyle(props.style ?? {}), ...convertClickAction(props), svgString: props.svg };
  };
  function ImageWidget() { return null; }
  ImageWidget.__name__ = 'ImageWidget';
  ImageWidget.convertProps = (props: { style?: object; image: unknown; imageWidth: number; imageHeight: number; radius?: number }) => ({
    ...convertCommonStyle(props.style ?? {}),
    ...convertClickAction(props),
    imageWidth: props.imageWidth,
    imageHeight: props.imageHeight,
    image: { uri: props.image },
    ...(props.radius ? { radius: props.radius } : {}),
  });
  return {
    ...checked(await import('react-native-android-widget/lib/commonjs/widgets/FlexWidget' as string)),
    ...checked({ ImageWidget }),
    ...checked(await import('react-native-android-widget/lib/commonjs/widgets/ListWidget' as string)),
    ...checked(await import('react-native-android-widget/lib/commonjs/widgets/OverlapWidget' as string)),
    ...checked(await import('react-native-android-widget/lib/commonjs/widgets/TextWidget' as string)),
    ...checked({ SvgWidget }),
    getWidgetInfo: vi.fn(async () => []),
    requestWidgetUpdate: vi.fn(async () => undefined),
  };
});

import { DARK, LIGHT, withWidgetOpacity } from '../theme';
import { renderFor } from '../render';
import { PREVIEW_NOW, sampleSnapshot } from '../sample-snapshot';
import { DEVICE_LOCAL_KEYS, SYNCED_SETTING_KEYS, useSettingsStore } from '../../stores/settings-store';

const { buildWidgetTree } = (await import(
  'react-native-android-widget/lib/commonjs/api/build-widget-tree' as string
)) as { buildWidgetTree: (element: unknown) => unknown };

describe('widget background opacity (#204)', () => {
  beforeEach(() => {
    useSettingsStore.getState().reset();
  });

  it('defaults to opaque and stays device-local', () => {
    expect(useSettingsStore.getState().widgetOpacity).toBe(100);
    expect(useSettingsStore.getState().widgetOpacities).toEqual({});
    expect(DEVICE_LOCAL_KEYS.has('widgetOpacity')).toBe(true);
    expect(DEVICE_LOCAL_KEYS.has('widgetOpacities')).toBe(true);
    expect(SYNCED_SETTING_KEYS).not.toContain('widgetOpacity');
    expect(SYNCED_SETTING_KEYS).not.toContain('widgetOpacities');
  });

  it('returns the exact palette at 100% and translucent surfaces with opaque foregrounds below 100%', () => {
    expect(withWidgetOpacity(LIGHT, 100)).toBe(LIGHT);
    expect(withWidgetOpacity(DARK, 100)).toBe(DARK);

    const light65 = withWidgetOpacity(LIGHT, 65);
    expect(light65.bg).toBe('rgba(255, 255, 255, 0.65)');
    expect(light65.fg).toBe(LIGHT.fg);
    expect(light65.muted).toBe(LIGHT.muted);

    const dark0 = withWidgetOpacity(DARK, 0);
    expect(dark0.bg).toBe('rgba(10, 10, 10, 0)');
    expect(dark0.fg).toBe(DARK.fg);
    expect(dark0.dayHeader).toMatch(/^rgba\(32, 32, 32, 0\.\d+\)$/);
  });

  it('renders widgets cleanly at 100%, 65%, and 0% and honours per-widget overrides', () => {
    const base = sampleSnapshot(PREVIEW_NOW);
    for (const widgetName of ['AgendaWidget', 'InboxWidget', 'CalendarDateWidget'] as const) {
      for (const opacity of [100, 65, 0] as const) {
        const tree = renderFor(widgetName, { ...base, theme: 'dark', widgetOpacity: opacity }, { width: 320, height: 320, widgetId: 1 }, {}, PREVIEW_NOW);
        expect(() => buildWidgetTree(tree)).not.toThrow();
      }
    }

    const overridden = renderFor(
      'CalendarDateWidget',
      { ...base, theme: 'light', widgetOpacity: 40, widgetOpacities: { CalendarDateWidget: 85 } },
      { width: 100, height: 100, widgetId: 2 },
      {},
      PREVIEW_NOW,
    );
    const built = buildWidgetTree(overridden) as { props?: { backgroundColor?: string } };
    expect(built.props?.backgroundColor).toBe('#d9ffffff');
  });
});
