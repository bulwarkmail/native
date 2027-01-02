import React from 'react';
import { I18nManager, Platform, processColor, type ColorValue, type StyleProp, type ViewStyle } from 'react-native';
import { RNSVGPath, RNSVGSvgAndroid, RNSVGSvgIOS } from 'react-native-svg';

export interface IconProps {
  size?: number;
  color?: string;
  /** Tabler draws at 2 on a 24 grid, like the webmail. */
  strokeWidth?: number;
  /** Fills the outline, for a starred star or a coloured tag. */
  fill?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export type AppIcon = React.ComponentType<IconProps>;

const RTL_MIRROR_ICONS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ChevronLeft',
  'ChevronRight',
  'Reply',
  'ReplyAll',
  'Forward',
  'MailForward',
  'LogOut',
  'ExternalLink',
]);

// The native views below the library's <Svg> and <Path>. Those two work out
// every property again for each icon and put a group in between, so one icon
// cost as much as four texts, and menus and folder lists are mostly icons.
const NativeSvg = (Platform.OS === 'ios' ? RNSVGSvgIOS : RNSVGSvgAndroid) as typeof RNSVGSvgAndroid;
/** How the native side numbers a round cap and a round join. */
const ROUND = 1;
const DRAWN_PROPS = ['fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin'];

type Brush = React.ComponentProps<typeof RNSVGPath>['fill'];
// Null draws nothing; the types only know undefined, which draws black.
const NO_BRUSH = null as unknown as Brush;
const brushes = new Map<string, Brush>();
function brushOf(color: string): Brush {
  let brush = brushes.get(color);
  if (brush === undefined) {
    brush = color === 'none' || color === 'transparent'
      ? NO_BRUSH
      : { type: 0, payload: processColor(color) as unknown as ColorValue };
    brushes.set(color, brush);
  }
  return brush;
}

const boxes = new Map<number, ViewStyle>();
function boxOf(size: number): ViewStyle {
  let box = boxes.get(size);
  if (!box) {
    box = { backgroundColor: 'transparent', borderWidth: 0, width: size, height: size, flex: 0 };
    boxes.set(size, box);
  }
  return box;
}

/** An icon component for one Tabler outline glyph (its path data). */
export function makeIcon(name: string, paths: readonly string[]): AppIcon {
  if (!paths?.length) throw new Error(`Icon ${name} has no glyph`);
  const mirrorsInRtl = RTL_MIRROR_ICONS.has(name);
  // An outline looks the same drawn as one path. Filled, overlapping parts
  // would cut holes into each other.
  const outline = [paths.join('')];
  function Icon({ size = 24, color = '#000', strokeWidth = 2, fill = 'none', style, testID }: IconProps) {
    const mirror = mirrorsInRtl && I18nManager.isRTL;
    const box = boxOf(size);
    const fillBrush = brushOf(fill);
    const strokeBrush = brushOf(color);
    return (
      <NativeSvg
        bbWidth={size}
        bbHeight={size}
        minX={0}
        minY={0}
        vbWidth={24}
        vbHeight={24}
        align="xMidYMid"
        meetOrSlice={0}
        focusable={false}
        style={mirror ? [box, { transform: [{ scaleX: -1 }] }, style] : style ? [box, style] : box}
        testID={testID}
      >
        {(fillBrush ? paths : outline).map((d, i) => (
          <RNSVGPath
            key={i}
            d={d}
            fill={fillBrush}
            stroke={strokeBrush}
            strokeWidth={strokeWidth}
            strokeLinecap={ROUND}
            strokeLinejoin={ROUND}
            propList={DRAWN_PROPS}
          />
        ))}
      </NativeSvg>
    );
  }
  Icon.displayName = name;
  return React.memo(Icon);
}
